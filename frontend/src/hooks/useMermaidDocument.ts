import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import mermaid from 'mermaid'
import type { ZoomPanHandle } from '../components/ZoomPanViewport'
import type { MermaidEditorAccess } from '../lib/assistant/targets/mermaid'
import { INITIAL_MERMAID_TEXT, mermaidHistoryReducer, type MermaidHistoryAction } from '../lib/mermaidHistory'
import { applySymbolHighlight, clearSymbolHighlight } from '../lib/mermaidHighlight'
import { extractMermaidSymbols, initializeMermaid, renderableMermaidSource, type MermaidExtraction } from '../lib/mermaidSymbols'
import { pickMermaidSymbol, type PickedSymbol } from '../lib/symbolPick'
import type { SymbolLocator } from '../lib/symbols'
import {
  DIAGRAM_PAPER_BACKGROUND,
  EMPTY_DIAGRAM,
  pinSvgToNaturalSize,
  renderDiagramToPngBytes,
  type PinnedDiagram,
} from '../lib/mermaidSvg'
import { parseMermaidDiagramType } from '../lib/mermaidDiagramType'
import { parseMermaidTitle, titleToFileStem } from '../lib/mermaidTitle'
import { baseName, dirName, fileStem } from '../lib/paths'
import { api, errorMessage } from '../lib/tauri'
import type { DiagramKind, OpenDocument } from '../types'
import type { DocumentPatch, MermaidDocumentCache, QueueDocumentSave } from './useOpenDocuments'

/** Which nodes of which tab a symbol lookup wants marked. */
export type MermaidHighlightRequest = {
  documentId: string
  locators: SymbolLocator[]
  display: string
  /** Bumped so asking for the same symbol twice still re-runs the pass. */
  token: number
  /** Pan/zoom to the marks. False for a highlight that merely follows the active symbol. */
  focus: boolean
}

/** Everything the Excalidraw side needs to turn the live Mermaid source into a drawing. */
export type MermaidConversionRequest = {
  text: string
  /** Name the converted drawing should suggest when it is saved. */
  name: string
  /** Folder the conversion should be saved into (the source's folder). */
  saveDirectory: string | null
}

type UseMermaidDocumentOptions = {
  patchDocument: (id: string | null, patch: DocumentPatch) => void
  queueDocumentSave: QueueDocumentSave
  readCache: (id: string) => MermaidDocumentCache | null
  writeCache: (id: string, cache: MermaidDocumentCache) => void
  refreshRecents: () => void
  refreshProjectFiles: () => void
  showSaveFeedback: (kind: DiagramKind) => void
}

export type MermaidDocumentApi = ReturnType<typeof useMermaidDocument>

type MermaidRenderState = { documentId: string | null; source: string } & (
  | { status: 'empty' | 'rendering' }
  | { status: 'ready'; diagram: PinnedDiagram }
  | { status: 'error'; message: string }
)

/**
 * The one live Mermaid editor: its text and undo history, the rendered preview,
 * whether it differs from disk, and the Mermaid toolbar's actions.
 */
export function useMermaidDocument({
  patchDocument,
  queueDocumentSave,
  readCache,
  writeCache,
  refreshRecents,
  refreshProjectFiles,
  showSaveFeedback,
}: UseMermaidDocumentOptions) {
  const [path, setPath] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [message, setMessage] = useState('')
  const [dirty, setDirty] = useState(false)
  const [history, dispatch] = useReducer(mermaidHistoryReducer, {
    text: INITIAL_MERMAID_TEXT,
    past: [],
    future: [],
  })
  const text = history.text
  const title = useMemo(() => parseMermaidTitle(text), [text])
  const diagramType = useMemo(() => parseMermaidDiagramType(text), [text])
  const [documentId, setDocumentId] = useState<string | null>(null)
  const [renderState, setRenderState] = useState<MermaidRenderState>({
    documentId: null, source: INITIAL_MERMAID_TEXT, status: 'empty',
  })
  const renderSerialRef = useRef(0)
  const [isConverting, setIsConverting] = useState(false)
  // A source/tab change invalidates the old result immediately, before its effect runs.
  const renderIsCurrent = renderState.documentId === documentId && renderState.source === text
  const diagram = renderIsCurrent && renderState.status === 'ready' ? renderState.diagram : EMPTY_DIAGRAM
  const error = renderIsCurrent && renderState.status === 'error' ? renderState.message : ''
  const isRendering = Boolean(documentId && renderableMermaidSource(text)) &&
    (!renderIsCurrent || renderState.status === 'rendering')
  const previewRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<ZoomPanHandle | null>(null)
  /** A "Find in project" hit waiting for its document's SVG to be on screen. */
  const [highlight, setHighlight] = useState<MermaidHighlightRequest | null>(null)

  const pathRef = useRef<string | null>(null)
  const persistedTextRef = useRef(INITIAL_MERMAID_TEXT)
  /** Kept by `commitHistory`, so it is current before React renders the change. */
  const historyRef = useRef(history)
  /** Bumped by every change to the history, so a writer can tell whether anyone else changed it since. */
  const revisionRef = useRef(0)
  /** Which tab the editor is currently holding. */
  const liveIdRef = useRef<string | null>(null)
  /** Bumped whenever the editor takes on or lets go of a tab, so a tab reloaded into it reads as a different load. */
  const loadCountRef = useRef(0)

  /** Every change to the text and its undo history goes through here. */
  const commitHistory = useCallback((action: MermaidHistoryAction) => {
    historyRef.current = mermaidHistoryReducer(historyRef.current, action)
    revisionRef.current += 1
    dispatch(action)
  }, [])

  useEffect(() => {
    const id = liveIdRef.current
    if (id) writeCache(id, { history, persistedText: persistedTextRef.current, viewport: viewportRef.current?.getTransform() ?? null })
  }, [history, writeCache])

  const setDocument = useCallback(
    (nextPath: string | null, nextName: string) => {
      pathRef.current = nextPath
      setPath(nextPath)
      setName(nextName)
      patchDocument(liveIdRef.current, { path: nextPath, name: nextName })
    },
    [patchDocument],
  )

  const markDirty = useCallback(
    (isDirty: boolean) => {
      setDirty(isDirty)
      patchDocument(liveIdRef.current, { dirty: isDirty })
    },
    [patchDocument],
  )

  const updateDirtyState = useCallback(
    (nextText: string) => {
      markDirty(nextText !== persistedTextRef.current)
    },
    [markDirty],
  )

  // Keep the Mermaid tab labelled with the title from its frontmatter and
  // its icon matched to the diagram type in the source.
  useEffect(() => {
    patchDocument(liveIdRef.current, { title, diagramType })
  }, [diagramType, patchDocument, title])

  useEffect(() => {
    // Shared with the symbol index so the preview and the parser agree on config.
    initializeMermaid()
  }, [])

  useEffect(() => {
    let isActive = true
    const request = { documentId, source: text }
    const render = async () => {
      const cleanedText = renderableMermaidSource(text)
      if (!documentId || !cleanedText) {
        setRenderState({ ...request, status: 'empty' })
        return
      }
      setRenderState({ ...request, status: 'rendering' })
      try {
        renderSerialRef.current += 1
        const { svg } = await mermaid.render(`m-${Date.now()}-${renderSerialRef.current}`, cleanedText)
        if (isActive) {
          setRenderState({ ...request, status: 'ready', diagram: pinSvgToNaturalSize(svg) })
        }
      } catch {
        if (isActive) {
          setRenderState({ ...request, status: 'error', message: 'Unable to render diagram. Check syntax.' })
        }
      }
    }
    void render()
    return () => {
      isActive = false
    }
  }, [documentId, text])

  /** Copies whatever the editor holds back into its tab, before another tab takes over. */
  const captureIntoCache = useCallback(() => {
    const liveId = liveIdRef.current
    if (liveId) {
      writeCache(liveId, {
        history: historyRef.current,
        persistedText: persistedTextRef.current,
        // The viewport is one component shared by every tab, so each tab keeps its own copy.
        viewport: viewportRef.current?.getTransform() ?? null,
      })
    }
  }, [writeCache])

  const loadDocument = useCallback(
    (document: OpenDocument, nextMessage: string) => {
      if (liveIdRef.current === document.id) {
        setMessage(nextMessage)
        return
      }
      const cache = readCache(document.id) ?? {
        history: { text: INITIAL_MERMAID_TEXT, past: [], future: [] },
        persistedText: INITIAL_MERMAID_TEXT,
        viewport: null,
      }
      liveIdRef.current = document.id
      loadCountRef.current += 1
      setDocumentId(document.id)
      // A tab that has never been looked at goes back to auto-fitting, so one tab's
      // manual zoom cannot leak into the next. The re-fit lands with its own SVG.
      if (cache.viewport) {
        viewportRef.current?.setTransform(cache.viewport)
      } else {
        viewportRef.current?.fit()
      }
      setHighlight(null)
      commitHistory({ type: 'restore', state: cache.history })
      persistedTextRef.current = cache.persistedText
      setDocument(document.path, document.name)
      markDirty(cache.history.text !== cache.persistedText)
      setMessage(nextMessage)
    },
    [commitHistory, markDirty, readCache, setDocument],
  )

  /** Forgets that the editor holds this tab, so it is reloaded from its cache next time. */
  const releaseDocument = useCallback((id: string) => {
    if (liveIdRef.current === id) {
      liveIdRef.current = null
      loadCountRef.current += 1
      setDocumentId(null)
    }
  }, [])

  /** Follows a live document whose file was renamed or moved underneath it. */
  const relocateDocument = useCallback(
    (id: string, nextPath: string) => {
      patchDocument(id, { path: nextPath, name: fileStem(nextPath) })
      if (id !== liveIdRef.current) {
        return
      }
      setDocument(nextPath, fileStem(nextPath))
    },
    [patchDocument, setDocument],
  )

  const handleTextChange = useCallback(
    (nextText: string) => {
      commitHistory({ type: 'set', text: nextText })
      updateDirtyState(nextText)
    },
    [commitHistory, updateDirtyState],
  )

  /** The assistant's way into the editor; see `MermaidEditorAccess`. */
  const assistantEditor = useMemo<MermaidEditorAccess>(
    () => ({
      getOwner: () => ({ documentId: liveIdRef.current, load: loadCountRef.current }),
      getText: () => historyRef.current.text,
      writeText: (nextText, join) => {
        commitHistory(join !== null && join === revisionRef.current ? { type: 'amend', text: nextText } : { type: 'set', text: nextText })
        updateDirtyState(nextText)
        return revisionRef.current
      },
    }),
    [commitHistory, updateDirtyState],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      const isModifier = event.metaKey || event.ctrlKey
      if (isModifier && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) {
          const nextText = historyRef.current.future[0]
          if (nextText !== undefined) {
            updateDirtyState(nextText)
          }
          commitHistory({ type: 'redo' })
        } else {
          const nextText = historyRef.current.past[historyRef.current.past.length - 1]
          if (nextText !== undefined) {
            updateDirtyState(nextText)
          }
          commitHistory({ type: 'undo' })
        }
        return
      }
      if (isModifier && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        const nextText = historyRef.current.future[0]
        if (nextText !== undefined) {
          updateDirtyState(nextText)
        }
        commitHistory({ type: 'redo' })
        return
      }
      if (event.key === 'Tab' && !isModifier) {
        event.preventDefault()
        const target = event.currentTarget
        const { selectionStart, selectionEnd, value } = target
        const nextText = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`
        handleTextChange(nextText)
        requestAnimationFrame(() => {
          target.selectionStart = target.selectionEnd = selectionStart + 2
        })
      }
    },
    [commitHistory, handleTextChange, updateDirtyState],
  )

  const handleSave = useCallback(async () => {
    const documentId = liveIdRef.current
    if (!documentId) return
    return queueDocumentSave(documentId, async (document) => {
      try {
        const response = await api.saveMermaidFile({
          path: document.path,
          name: document.name.trim() || undefined,
          contents: text,
        })
        // Completion belongs to the tab and source captured before the native call.
        captureIntoCache()
        const cache = readCache(documentId)
        if (cache) {
          writeCache(documentId, { ...cache, persistedText: text })
          const stillDirty = cache.history.text !== text
          patchDocument(documentId, { dirty: stillDirty })
          relocateDocument(documentId, response.path)
          if (liveIdRef.current === documentId) {
            persistedTextRef.current = text
            updateDirtyState(historyRef.current.text)
            setMessage(`Saved ${baseName(response.path)}.${stillDirty ? ' Newer changes remain unsaved.' : ''}`)
            if (!stillDirty) showSaveFeedback('mermaid')
          }
        }
        refreshRecents()
        refreshProjectFiles()
      } catch (error_) {
        if (liveIdRef.current === documentId && errorMessage(error_, '') !== 'Save cancelled') {
          setMessage(errorMessage(error_, 'Unable to save Mermaid file.'))
        }
      }
    })
  }, [captureIntoCache, patchDocument, queueDocumentSave, readCache, refreshProjectFiles, refreshRecents, relocateDocument, showSaveFeedback, text, updateDirtyState, writeCache])

  const handleRename = useCallback(
    async (nextName: string) => {
      const documentId = liveIdRef.current
      if (!documentId) return
      const currentPath = pathRef.current
      if (!currentPath) {
        setDocument(null, nextName)
        return
      }
      try {
        const nextPath = await api.renameFile(currentPath, nextName)
        relocateDocument(documentId, nextPath)
        if (liveIdRef.current === documentId) setMessage(`Renamed to ${baseName(nextPath)}.`)
        refreshRecents()
        refreshProjectFiles()
      } catch (error_) {
        if (liveIdRef.current === documentId) setMessage(errorMessage(error_, 'Unable to rename file.'))
        throw error_
      }
    },
    [refreshProjectFiles, refreshRecents, relocateDocument, setDocument],
  )

  const highlightTokenRef = useRef(0)
  /** The last request the preview actually panned to, so a re-render does not re-pan. */
  const focusedTokenRef = useRef(0)

  const highlightSymbol = useCallback(
    (documentId: string, locators: SymbolLocator[], display: string, focus = true) => {
      highlightTokenRef.current += 1
      setHighlight({ documentId, locators, display, token: highlightTokenRef.current, focus })
    },
    [],
  )

  const clearHighlight = useCallback(() => setHighlight(null), [])

  /** Parsed symbols for the source as it stands, kept so clicking is not a re-parse each time. */
  const extractionRef = useRef<{ text: string; extraction: MermaidExtraction | null } | null>(null)

  /**
   * Which symbol a click in the preview landed on. Works in both modes: reading
   * the diagram is what the preview is for, whether or not the source is open.
   */
  const resolveSymbolAt = useCallback(async (target: Element): Promise<PickedSymbol | null> => {
    const container = previewRef.current
    if (!container || !container.contains(target)) {
      return null
    }
    const source = renderableMermaidSource(historyRef.current.text)
    if (!source) {
      return null
    }
    if (extractionRef.current?.text !== source) {
      extractionRef.current = { text: source, extraction: await extractMermaidSymbols(source) }
    }
    const symbols = extractionRef.current.extraction?.symbols
    return symbols?.length ? pickMermaidSymbol(target, symbols) : null
  }, [])

  // Re-runs whenever the preview is re-rendered, so the marks survive a re-parse:
  // editing a highlighted diagram re-marks the fresh SVG, or silently drops the
  // marks when the symbol no longer resolves.
  useEffect(() => {
    const container = previewRef.current
    if (!container) {
      return
    }
    clearSymbolHighlight(container)
    if (!highlight || highlight.documentId !== liveIdRef.current || !diagram.markup) {
      return
    }
    const targets = applySymbolHighlight(container, highlight.locators, highlight.display)
    // Only an explicitly chosen match moves the preview, and only once per request.
    if (targets.length && highlight.focus && focusedTokenRef.current !== highlight.token) {
      focusedTokenRef.current = highlight.token
      viewportRef.current?.focusElement(targets)
    }
  }, [diagram, highlight])

  const handleExportPng = useCallback(async () => {
    if (!renderIsCurrent || renderState.status !== 'ready' || renderState.documentId !== liveIdRef.current) {
      setMessage(error ? 'Fix Mermaid syntax before exporting.' : isRendering ? 'Wait for the current diagram to finish rendering.' : 'Nothing to export yet.')
      return
    }
    const current = renderState.diagram
    const exportingDocumentId = renderState.documentId
    try {
      const contents = await renderDiagramToPngBytes(current, DIAGRAM_PAPER_BACKGROUND)
      const suggestedName = name.trim() || (title ? titleToFileStem(title) : '') || 'diagram'
      const response = await api.savePngFile({ name: suggestedName, contents })
      if (liveIdRef.current === exportingDocumentId) setMessage(`Exported ${baseName(response.path)}.`)
    } catch (error_) {
      if (liveIdRef.current === exportingDocumentId && errorMessage(error_, '') !== 'Save cancelled') {
        console.error('[excalibur] save_png_file failed', error_)
        setMessage(errorMessage(error_, 'Unable to export PNG.'))
      }
    }
  }, [error, isRendering, name, renderIsCurrent, renderState, title])

  /**
   * Checks the source can be converted and works out how the resulting drawing
   * should be named and where it should be saved. Reports why not, and returns
   * null, when there is nothing to convert.
   */
  const prepareConversion = useCallback((): MermaidConversionRequest | null => {
    const cleanedText = renderableMermaidSource(text)
    if (!cleanedText) {
      setMessage('Nothing to convert yet.')
      return null
    }
    if (error) {
      setMessage('Fix Mermaid syntax before converting.')
      return null
    }
    return {
      text: cleanedText,
      name: name.trim() || (title ? titleToFileStem(title) : '') || 'diagram',
      saveDirectory: path ? dirName(path) : null,
    }
  }, [error, name, path, text, title])

  return {
    path,
    name,
    message,
    dirty,
    text,
    title,
    diagramType,
    diagram,
    error,
    isRendering,
    isConverting,
    previewRef,
    viewportRef,
    highlightSymbol,
    clearHighlight,
    hasHighlight: highlight !== null,
    resolveSymbolAt,
    setMessage,
    setConverting: setIsConverting,
    captureIntoCache,
    assistantEditor,
    loadDocument,
    releaseDocument,
    relocateDocument,
    prepareConversion,
    handleTextChange,
    handleKeyDown,
    handleSave,
    handleRename,
    handleExportPng,
  }
}
