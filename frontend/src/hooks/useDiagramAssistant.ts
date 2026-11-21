import { useCallback, useEffect, useRef, useState } from 'react'
import { createProviderSession } from '../lib/assistant/providers'
import {
  EMPTY_THREAD,
  KEY_CHANGED_NOTICE,
  freshSessionNotice,
  outcomeNotice,
  unexpectedError,
  type InterruptCause,
  type Thread,
  type ThreadEntry,
} from '../lib/assistant/thread'
import { runAssistantTurn } from '../lib/assistant/turn'
import {
  AssistantError,
  type AssistantTarget,
  type AssistantTargetSession,
  type AssistantTargetTurn,
  type EditorOwner,
  type ProviderSession,
} from '../lib/assistant/types'
import type { Settings } from '../lib/settings'
import { api, errorMessage } from '../lib/tauri'
import type { DiagramKind, OpenDocument } from '../types'

/** How the assistant reaches each kind of editor; null while that editor is not ready to be worked on. */
export type AssistantTargets = Record<DiagramKind, AssistantTarget | null>

type UseDiagramAssistantOptions = {
  targets: AssistantTargets
  documents: OpenDocument[]
  activeDocument: OpenDocument | null
  getActiveDocument: () => OpenDocument | null
  getDocument: (id: string | null) => OpenDocument | null
  workspace: DiagramKind
  getWorkspace: () => DiagramKind
  settings: Settings
  isSettingsOpen: boolean
  /** The remembered open/closed state of the panel (`useAppLayout`). */
  isOpen: boolean
}

export type DiagramAssistantApi = ReturnType<typeof useDiagramAssistant>

/** What a conversation keeps besides its thread: the sessions, and the turn in flight. */
type Conversation = {
  /** The kind of document the sessions were made for. */
  kind: DiagramKind | null
  diagram: AssistantTargetSession | null
  provider: ProviderSession | null
  /** What the provider session was created with; a different model needs a new one. */
  identity: { model: string; apiKey: string } | null
  /** Turns sent through this provider session, so a replacement is only mentioned when it loses something. */
  exchanges: number
  controller: AbortController | null
  interrupted: InterruptCause | null
}

type NewEntry = ThreadEntry extends infer Entry ? (Entry extends ThreadEntry ? Omit<Entry, 'id'> : never) : never

const sameOwner = (a: EditorOwner, b: EditorOwner) => a.documentId === b.documentId && a.load === b.load

async function readApiKey() {
  return (await api.getApiKey())?.trim() || null
}

/**
 * The diagram assistant beside the editor, for every kind of document. Each
 * document tab has its own conversation, held in memory only: its thread, its
 * diagram session (for Excalidraw, which keeps the model's node ids stable)
 * and its provider session (whose history is in the API's own format).
 * Closing a tab drops it. What differs between kinds of document lives in the
 * `targets`, chosen by the tab's kind.
 *
 * A turn only ever touches the editor while it still holds the document the
 * turn started on, open for editing and on screen; leaving it stops the turn.
 * All of a turn's changes become one undo step, and reach the document the way
 * the user's own edits do, so dirty state and autosave follow.
 */
export function useDiagramAssistant({
  targets,
  documents,
  activeDocument,
  getActiveDocument,
  getDocument,
  workspace,
  getWorkspace,
  settings,
  isSettingsOpen,
  isOpen,
}: UseDiagramAssistantOptions) {
  const [threads, setThreads] = useState<Record<string, Thread>>({})
  /** Whether a key is stored, as last read from the keychain; null until the first read. */
  const [keyPresent, setKeyPresent] = useState<boolean | null>(null)
  const conversationsRef = useRef(new Map<string, Conversation>())
  const entryIdRef = useRef(0)
  const settingsRef = useRef(settings)

  useEffect(() => {
    settingsRef.current = settings
  }, [settings])

  const available =
    Boolean(activeDocument && targets[activeDocument.kind]) &&
    workspace === activeDocument?.kind &&
    activeDocument.mode === 'edit'
  const visible = available && isOpen

  /** Changes one document's thread; a document that has been closed meanwhile is left alone. */
  const patchThread = useCallback(
    (documentId: string, update: (thread: Thread) => Thread) => {
      if (!getDocument(documentId)) {
        return
      }
      setThreads((current) => ({ ...current, [documentId]: update(current[documentId] ?? EMPTY_THREAD) }))
    },
    [getDocument],
  )

  const appendEntry = useCallback(
    (documentId: string, entry: NewEntry) => {
      entryIdRef.current += 1
      const id = entryIdRef.current
      patchThread(documentId, (thread) => {
        const last = thread.entries[thread.entries.length - 1]
        // Consecutive steps read as one list of changes.
        if (entry.kind === 'actions' && last?.kind === 'actions') {
          return { ...thread, entries: [...thread.entries.slice(0, -1), { ...last, summaries: [...last.summaries, ...entry.summaries] }] }
        }
        return { ...thread, entries: [...thread.entries, { ...entry, id } as ThreadEntry] }
      })
    },
    [patchThread],
  )

  const conversationFor = useCallback((documentId: string) => {
    let conversation = conversationsRef.current.get(documentId)
    if (!conversation) {
      conversation = { kind: null, diagram: null, provider: null, identity: null, exchanges: 0, controller: null, interrupted: null }
      conversationsRef.current.set(documentId, conversation)
    }
    return conversation
  }, [])

  // Closing a tab drops its conversation, and stops its turn if one is running.
  useEffect(() => {
    const open = new Set(documents.map((document) => document.id))
    for (const [id, conversation] of conversationsRef.current) {
      if (!open.has(id)) {
        conversation.controller?.abort()
        conversationsRef.current.delete(id)
      }
    }
    setThreads((current) => {
      const closed = Object.keys(current).filter((id) => !open.has(id))
      if (!closed.length) {
        return current
      }
      const next = { ...current }
      closed.forEach((id) => delete next[id])
      return next
    })
  }, [documents])

  // A turn never keeps running against an editor that has gone elsewhere.
  useEffect(() => {
    for (const [id, conversation] of conversationsRef.current) {
      if (!conversation.controller) {
        continue
      }
      const isActive = activeDocument?.id === id && workspace === activeDocument.kind
      if (isActive && activeDocument.mode === 'edit') {
        continue
      }
      conversation.interrupted = isActive ? 'viewing' : 'switched'
      conversation.controller.abort()
    }
  }, [activeDocument, workspace])

  useEffect(() => () => {
    for (const conversation of conversationsRef.current.values()) {
      conversation.controller?.abort()
    }
  }, [])

  // The key is looked up when the panel opens and when Settings closes (the
  // user may just have added it); a send looks again.
  useEffect(() => {
    if (!visible || isSettingsOpen) {
      return
    }
    let cancelled = false
    readApiKey()
      .then((key) => {
        if (!cancelled) setKeyPresent(Boolean(key))
      })
      .catch((error) => console.warn('[excalibur] could not read the assistant API key', error))
    return () => {
      cancelled = true
    }
  }, [isSettingsOpen, visible])

  const runTurn = useCallback(
    async (documentId: string, text: string, options: { echo: boolean }) => {
      const kind = getDocument(documentId)?.kind
      const target = kind ? targets[kind] : null
      const conversation = conversationFor(documentId)
      if (!kind || !target || conversation.controller) {
        return
      }
      const controller = new AbortController()
      conversation.controller = controller
      conversation.interrupted = null
      patchThread(documentId, (thread) => ({ ...thread, running: true }))

      const model = settingsRef.current.assistantModel
      let turn: AssistantTargetTurn | null = null
      /** Whether the editor may still show this turn's work: it holds the document, open for editing, on screen. */
      let canEdit = () => false
      try {
        let apiKey: string | null
        try {
          apiKey = await readApiKey()
        } catch (error) {
          throw new AssistantError('auth', errorMessage(error, 'Could not read the API key from the system keychain.'))
        }
        setKeyPresent(Boolean(apiKey))
        // Nothing is sent without a key; the panel says so and the text stays in the box.
        if (!apiKey || controller.signal.aborted) {
          return
        }

        const engine = await target.load()
        const identity = conversation.identity
        const newSession = () => createProviderSession({ apiKey, model, system: engine.system, tools: engine.tools })
        if (!conversation.provider || !identity || identity.model !== model || conversation.kind !== kind) {
          // One model's history, reasoning items included, is never sent to
          // another, so the diagram ids start over too. A tab whose document
          // became another kind starts over without a word: its history
          // describes a different editor.
          if (conversation.provider && conversation.kind === kind) {
            appendEntry(documentId, { kind: 'notice', text: freshSessionNotice(model) })
          }
          conversation.kind = kind
          conversation.diagram = engine.createSession()
          conversation.provider = await newSession()
          conversation.identity = { model, apiKey }
          conversation.exchanges = 0
        } else if (identity.apiKey !== apiKey) {
          // A session holds the key it was made with, so a key fixed after a 401 needs a new one.
          if (conversation.exchanges) {
            appendEntry(documentId, { kind: 'notice', text: KEY_CHANGED_NOTICE })
          }
          conversation.provider = await newSession()
          conversation.identity = { ...identity, apiKey }
          conversation.exchanges = 0
        }

        if (options.echo) {
          appendEntry(documentId, { kind: 'user', text })
          patchThread(documentId, (thread) => ({ ...thread, draft: '' }))
        }

        const diagram = conversation.diagram!
        await diagram.ready()
        const startedOn = target.getOwner()
        const holds = () => startedOn.documentId === documentId && sameOwner(target.getOwner(), startedOn)
        canEdit = () => holds() && getDocument(documentId)?.mode === 'edit' && getWorkspace() === kind
        // Checked after the awaits above: the user may have moved on while the session was set up.
        turn = canEdit() ? diagram.beginTurn({ holds, mayChange: () => !controller.signal.aborted && canEdit() }) : null
        const outcome = turn
          ? await runAssistantTurn({
              session: conversation.provider!,
              host: turn,
              userText: text,
              signal: controller.signal,
              onEvent: (event) =>
                appendEntry(
                  documentId,
                  event.type === 'text' ? { kind: 'assistant', text: event.text } : { kind: 'actions', summaries: event.summaries },
                ),
            })
          : controller.signal.aborted
            ? 'cancelled'
            : 'interrupted'
        conversation.exchanges += 1
        const notice = outcomeNotice(outcome, { interrupted: conversation.interrupted, changed: turn?.changed() ?? false, kind })
        if (notice) {
          appendEntry(documentId, { kind: 'notice', text: notice })
        }
      } catch (error) {
        if (!(error instanceof AssistantError)) {
          console.error('[excalibur] assistant turn failed', error)
        }
        appendEntry(documentId, {
          kind: 'error',
          text: error instanceof AssistantError ? error.message : unexpectedError(kind),
          retryText: text,
          auth: error instanceof AssistantError && error.kind === 'auth',
        })
      } finally {
        // However the turn ended, what it changed is one undo step.
        turn?.finish({ reveal: canEdit() && getActiveDocument()?.id === documentId })
        conversation.controller = null
        patchThread(documentId, (thread) => ({ ...thread, running: false }))
      }
    },
    [appendEntry, conversationFor, getActiveDocument, getDocument, getWorkspace, patchThread, targets],
  )

  const activeId = activeDocument?.id ?? null
  const thread = (activeId && threads[activeId]) || EMPTY_THREAD

  const send = useCallback(() => {
    const text = thread.draft.trim()
    if (activeId && text && !thread.running) {
      void runTurn(activeId, text, { echo: true })
    }
  }, [activeId, runTurn, thread.draft, thread.running])

  /** Sends the failed request again. The failure line goes; the user's message is already in the thread. */
  const retry = useCallback(() => {
    const last = thread.entries[thread.entries.length - 1]
    if (!activeId || thread.running || last?.kind !== 'error') {
      return
    }
    patchThread(activeId, (current) => ({ ...current, entries: current.entries.filter((entry) => entry.id !== last.id) }))
    void runTurn(activeId, last.retryText, { echo: false })
  }, [activeId, patchThread, runTurn, thread.entries, thread.running])

  const stop = useCallback(() => {
    if (activeId) {
      conversationsRef.current.get(activeId)?.controller?.abort()
    }
  }, [activeId])

  /** Clears the thread; the next send starts fresh sessions. Whatever is typed stays. */
  const newChat = useCallback(() => {
    if (!activeId || conversationsRef.current.get(activeId)?.controller) {
      return
    }
    conversationsRef.current.delete(activeId)
    patchThread(activeId, (current) => ({ ...EMPTY_THREAD, draft: current.draft }))
  }, [activeId, patchThread])

  const setDraft = useCallback(
    (draft: string) => {
      if (activeId) {
        patchThread(activeId, (current) => ({ ...current, draft }))
      }
    },
    [activeId, patchThread],
  )

  return {
    /** Whether the assistant can work on the active tab: a document being edited, its editor ready. */
    available,
    /** The kind of document the panel is talking about. */
    kind: activeDocument?.kind ?? 'excalidraw',
    visible,
    /** Changes when the tab changes, so the panel can tell one conversation from the next. */
    documentId: activeId,
    entries: thread.entries,
    draft: thread.draft,
    isRunning: thread.running,
    model: settings.assistantModel,
    keyMissing: keyPresent === false,
    setDraft,
    send,
    retry,
    stop,
    newChat,
  }
}
