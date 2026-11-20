import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import { commitTurn, pushTurnStep, revealTurn, viewportCenter } from '../lib/assistant/canvas'
import { createProviderSession } from '../lib/assistant/providers'
import {
  EMPTY_THREAD,
  KEY_CHANGED_NOTICE,
  UNEXPECTED_ERROR,
  freshSessionNotice,
  outcomeNotice,
  type InterruptCause,
  type Thread,
  type ThreadEntry,
} from '../lib/assistant/thread'
import { runAssistantTurn } from '../lib/assistant/turn'
import { AssistantError, type AssistantTurnHost, type DiagramSession, type ProviderSession } from '../lib/assistant/types'
import type { Settings } from '../lib/settings'
import { api, errorMessage } from '../lib/tauri'
import type { DiagramKind, OpenDocument } from '../types'

type CanvasOwner = { documentId: string | null; load: number }

type UseDiagramAssistantOptions = {
  excalidrawApi: ExcalidrawImperativeAPI | null
  getCanvasOwner: () => CanvasOwner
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
  diagram: DiagramSession | null
  provider: ProviderSession | null
  /** What the provider session was created with; a different model needs a new one. */
  identity: { model: string; apiKey: string } | null
  /** Turns sent through this provider session, so a replacement is only mentioned when it loses something. */
  exchanges: number
  controller: AbortController | null
  interrupted: InterruptCause | null
}

type NewEntry = ThreadEntry extends infer Entry ? (Entry extends ThreadEntry ? Omit<Entry, 'id'> : never) : never

/** The engine (and dagre with it) loads on first use, like the provider adapter. */
const loadEngine = () => import('../lib/assistant/diagram')

async function readApiKey() {
  return (await api.getApiKey())?.trim() || null
}

/**
 * The diagram assistant beside the Excalidraw canvas. Each document tab has
 * its own conversation, held in memory only: its thread, its diagram session
 * (which keeps the model's node ids stable) and its provider session (whose
 * history is in the API's own format). Closing a tab drops it.
 *
 * A turn only ever touches the canvas while it still holds the scene the turn
 * started on, open for editing and on screen; leaving it stops the turn. All
 * of a turn's changes become one undo step, and reach the document through
 * Excalidraw's `onChange` like any drawing, so dirty state and autosave follow.
 */
export function useDiagramAssistant({
  excalidrawApi,
  getCanvasOwner,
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
    Boolean(excalidrawApi) &&
    workspace === 'excalidraw' &&
    activeDocument?.kind === 'excalidraw' &&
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
      conversation = { diagram: null, provider: null, identity: null, exchanges: 0, controller: null, interrupted: null }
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

  // A turn never keeps running against a canvas that has gone elsewhere.
  useEffect(() => {
    for (const [id, conversation] of conversationsRef.current) {
      if (!conversation.controller) {
        continue
      }
      const isActive = activeDocument?.id === id && workspace === 'excalidraw'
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

  /** Whether the canvas still holds exactly the scene `owner` describes. */
  const canvasHolds = useCallback(
    (owner: CanvasOwner) => {
      const now = getCanvasOwner()
      return now.documentId === owner.documentId && now.load === owner.load
    },
    [getCanvasOwner],
  )

  /** …and whether that scene may still be edited: open for editing, with the Excalidraw workspace showing. */
  const canEdit = useCallback(
    (owner: CanvasOwner) =>
      canvasHolds(owner) && getDocument(owner.documentId)?.mode === 'edit' && getWorkspace() === 'excalidraw',
    [canvasHolds, getDocument, getWorkspace],
  )

  const runTurn = useCallback(
    async (documentId: string, text: string, options: { echo: boolean }) => {
      const canvas = excalidrawApi
      const conversation = conversationFor(documentId)
      if (!canvas || conversation.controller) {
        return
      }
      const controller = new AbortController()
      conversation.controller = controller
      conversation.interrupted = null
      patchThread(documentId, (thread) => ({ ...thread, running: true }))

      const model = settingsRef.current.assistantModel
      let before: ExcalidrawElement[] | null = null
      let owner: CanvasOwner | null = null
      let wasEmpty = false
      let changed = false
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

        const engine = await loadEngine()
        const identity = conversation.identity
        const newSession = () =>
          createProviderSession({ apiKey, model, system: engine.DIAGRAM_SYSTEM_PROMPT, tools: engine.DIAGRAM_TOOLS })
        if (!conversation.provider || !identity || identity.model !== model) {
          // One model's history, reasoning items included, is never sent to
          // another, so the diagram ids start over too.
          if (conversation.provider) {
            appendEntry(documentId, { kind: 'notice', text: freshSessionNotice(model) })
          }
          conversation.diagram = engine.createDiagramSession()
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
        const startedOn = getCanvasOwner()
        owner = startedOn
        if (startedOn.documentId === documentId) {
          before = [...canvas.getSceneElementsIncludingDeleted()]
          wasEmpty = !before.some((element) => !element.isDeleted)
        }
        const turn = diagram.beginTurn()
        const host: AssistantTurnHost = {
          describeDiagram: () => diagram.describe(canvas.getSceneElementsIncludingDeleted()),
          applyToolCalls: (calls) => {
            if (startedOn.documentId !== documentId || !canEdit(startedOn)) {
              return null
            }
            const result = turn.apply(canvas.getSceneElementsIncludingDeleted(), calls, {
              viewportCenter: viewportCenter(canvas.getAppState()),
            })
            if (result.changed) {
              pushTurnStep(canvas, result.elements)
              changed = true
            }
            return { results: result.results, summaries: result.summaries }
          },
        }
        // Checked after the awaits above: the user may have moved on while the session was set up.
        const outcome =
          startedOn.documentId === documentId && canEdit(startedOn)
            ? await runAssistantTurn({
                session: conversation.provider!,
                host,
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
        const notice = outcomeNotice(outcome, { interrupted: conversation.interrupted, changed })
        if (notice) {
          appendEntry(documentId, { kind: 'notice', text: notice })
        }
      } catch (error) {
        if (!(error instanceof AssistantError)) {
          console.error('[excalibur] assistant turn failed', error)
        }
        appendEntry(documentId, {
          kind: 'error',
          text: error instanceof AssistantError ? error.message : UNEXPECTED_ERROR,
          retryText: text,
          auth: error instanceof AssistantError && error.kind === 'auth',
        })
      } finally {
        // However the turn ended, what it drew is one undo step, as long as the scene is still here.
        if (changed && owner && before && canvasHolds(owner)) {
          commitTurn(canvas, before)
          if (canEdit(owner) && getActiveDocument()?.id === documentId) {
            revealTurn(canvas, before, wasEmpty)
          }
        }
        conversation.controller = null
        patchThread(documentId, (thread) => ({ ...thread, running: false }))
      }
    },
    [appendEntry, canEdit, canvasHolds, conversationFor, excalidrawApi, getActiveDocument, getCanvasOwner, patchThread],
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
    /** The toolbar button exists only where the assistant can work: an Excalidraw document being edited. */
    available,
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
