import { useCallback, useEffect, useRef, useState } from 'react'
import { CaptureUpdateAction, serializeAsJSON, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw'
import type { AppState, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { ExcalidrawChangeHandler } from '../components/ExcalidrawWorkspace'
import {
  EXCALIDRAW_AUTOSAVE_KEY,
  EXCALIDRAW_RECOVERY_KEY,
  clearStoredExcalidrawAutosave,
  readStoredExcalidrawAutosave,
  writeStoredExcalidrawAutosave,
} from '../lib/autosave'
import { EMPTY_EXCALIDRAW_CONTENTS, parseExcalidrawContents } from '../lib/documents'
import { baseName, fileStem } from '../lib/paths'
import { pickExcalidrawSymbol, type PickedSymbol } from '../lib/symbolPick'
import { api, errorMessage } from '../lib/tauri'
import { ensureExcalidrawFontsLoaded, refitBoundText } from '../lib/textRefit'
import type {
  DiagramKind,
  ExcalidrawAutosave,
  ExcalidrawSceneSnapshot,
  ExcalidrawViewport,
  OpenDocument,
} from '../types'
import type { DocumentPatch, ExcalidrawDocumentCache, QueueDocumentSave } from './useOpenDocuments'

type ApplyExcalidrawContentsRequest = {
  /** Tab the canvas will be holding once these contents are applied. */
  documentId: string
  contents: string
  path: string | null
  /** Display name (already a file stem). */
  name?: string | null
  message: string
  /** Contents on disk; null for a document that has never been saved. */
  persistedScene: ExcalidrawSceneSnapshot | null
  /** Zoom the canvas to the loaded content once it is visible. */
  fitToContent?: boolean
  /** Scroll/zoom to put back, so a tab returns to where it was left. */
  viewport?: ExcalidrawViewport | null
}

type ExcalidrawChangeArgs = Parameters<ExcalidrawChangeHandler>

type UseExcalidrawDocumentOptions = {
  getActiveDocument: () => OpenDocument | null
  /** True while the canvas is the visible workspace (it is hidden, never unmounted). */
  isVisible: boolean
  /** Changes the canvas's available width, so it has to re-measure. */
  isSidebarCollapsed: boolean
  setWorkspace: (kind: DiagramKind) => void
  patchDocument: (id: string | null, patch: DocumentPatch) => void
  queueDocumentSave: QueueDocumentSave
  readCache: (id: string) => ExcalidrawDocumentCache | null
  writeCache: (id: string, cache: ExcalidrawDocumentCache) => void
  refreshRecents: () => void
  refreshProjectFiles: () => void
  showSaveFeedback: (kind: DiagramKind) => void
}

export type ExcalidrawDocumentApi = ReturnType<typeof useExcalidrawDocument>

/**
 * Runs `action` once the canvas reports real dimensions. It learns its size from
 * a ResizeObserver only after it becomes visible, so anything that depends on
 * the viewport has to wait a beat. Returns a cancel function.
 */
function whenCanvasSized(api: ExcalidrawImperativeAPI, action: () => void) {
  let attempts = 0
  let timer = window.setTimeout(function run() {
    const { width, height } = api.getAppState()
    if ((width > 0 && height > 0) || attempts >= 20) {
      action()
      return
    }
    attempts += 1
    timer = window.setTimeout(run, 30)
  }, 30)
  return () => window.clearTimeout(timer)
}

/** Puts a stashed scroll/zoom back on the canvas without touching undo history. */
function applyViewport(api: ExcalidrawImperativeAPI, viewport: ExcalidrawViewport) {
  api.updateScene({
    appState: {
      scrollX: viewport.scrollX,
      scrollY: viewport.scrollY,
      zoom: { value: viewport.zoom as AppState['zoom']['value'] },
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  })
}

/**
 * The one live Excalidraw canvas: what it holds, whether that differs from disk,
 * the autosave/recovery slots, and every action the Excalidraw toolbar can trigger.
 *
 * Tab-level concerns (which document the canvas should hold next) live in
 * `useDocumentTabs`; this hook only tracks the tab it is currently mirroring.
 */
export function useExcalidrawDocument({
  getActiveDocument,
  isVisible,
  isSidebarCollapsed,
  setWorkspace,
  patchDocument,
  queueDocumentSave,
  readCache,
  writeCache,
  refreshRecents,
  refreshProjectFiles,
  showSaveFeedback,
}: UseExcalidrawDocumentOptions) {
  const [excalidrawApi, setExcalidrawApi] = useState<ExcalidrawImperativeAPI | null>(null)
  /**
   * The canvas API as of the last commit. Loading a tab reads it from here, not
   * from its closure: the start-up restore runs with callbacks created before
   * the API arrived and finishes, after its backend calls, once it is there.
   */
  const excalidrawApiRef = useRef<ExcalidrawImperativeAPI | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [message, setMessage] = useState('')
  const [dirty, setDirty] = useState(false)
  const [isRefittingText, setIsRefittingText] = useState(false)
  const [recoverableAutosave, setRecoverableAutosave] = useState<ExcalidrawAutosave | null>(() =>
    readStoredExcalidrawAutosave(EXCALIDRAW_RECOVERY_KEY),
  )
  /** Elements a symbol lookup asked us to select; `token` re-triggers a repeat request. */
  const [highlight, setHighlight] = useState<{
    elementIds: string[]
    token: number
    /** Pan/zoom to the match. False for a highlight that merely follows the active symbol. */
    focus: boolean
  } | null>(null)
  const highlightTokenRef = useRef(0)
  /** The last request the canvas actually scrolled to, so re-renders do not re-pan. */
  const focusedTokenRef = useRef(0)

  const pendingFitToContentRef = useRef(false)
  /** A restored viewport waiting for the canvas to be visible and sized. */
  const pendingViewportRef = useRef<ExcalidrawViewport | null>(null)
  const isVisibleRef = useRef(isVisible)
  const pendingContentsRef = useRef<ApplyExcalidrawContentsRequest | null>(null)
  const pathRef = useRef<string | null>(null)
  const nameRef = useRef('')
  const saveDirectoryRef = useRef<string | null>(null)
  const sceneSnapshotRef = useRef<ExcalidrawSceneSnapshot | null>(null)
  const persistedRef = useRef<ExcalidrawSceneSnapshot | null>(null)
  const applyingSceneRef = useRef(false)
  const autosaveSnapshotRef = useRef<ExcalidrawAutosave | null>(
    readStoredExcalidrawAutosave(EXCALIDRAW_AUTOSAVE_KEY),
  )
  /** Which tab the canvas is currently holding. */
  const liveIdRef = useRef<string | null>(null)
  /** Bumped whenever a scene is loaded, so a tab that left and came back reads as a different scene. */
  const loadCountRef = useRef(0)

  useEffect(() => {
    isVisibleRef.current = isVisible
  }, [isVisible])

  // The canvas is hidden (not unmounted) while Mermaid is active, so let it re-measure when it comes back.
  useEffect(() => {
    if (!excalidrawApi || !isVisible) {
      return
    }
    excalidrawApi.refresh()
    if (pendingFitToContentRef.current) {
      pendingFitToContentRef.current = false
      return whenCanvasSized(excalidrawApi, () =>
        excalidrawApi.scrollToContent(undefined, { fitToContent: true }),
      )
    }
    // A tab loaded while the canvas was hidden gets its viewport back now.
    const viewport = pendingViewportRef.current
    if (viewport) {
      pendingViewportRef.current = null
      return whenCanvasSized(excalidrawApi, () => applyViewport(excalidrawApi, viewport))
    }
  }, [excalidrawApi, isSidebarCollapsed, isVisible])

  const setDocument = useCallback(
    (nextPath: string | null, nextName: string) => {
      pathRef.current = nextPath
      nameRef.current = nextName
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

  const setRecoverableAutosaveSlot = useCallback((autosave: ExcalidrawAutosave | null) => {
    setRecoverableAutosave(autosave)
    if (autosave) {
      writeStoredExcalidrawAutosave(EXCALIDRAW_RECOVERY_KEY, autosave)
      return
    }
    clearStoredExcalidrawAutosave(EXCALIDRAW_RECOVERY_KEY)
  }, [])

  const setCurrentAutosave = useCallback((autosave: ExcalidrawAutosave | null) => {
    autosaveSnapshotRef.current = autosave
    try {
      if (autosave) writeStoredExcalidrawAutosave(EXCALIDRAW_AUTOSAVE_KEY, autosave)
      else clearStoredExcalidrawAutosave(EXCALIDRAW_AUTOSAVE_KEY)
    } catch {
      // The document store reports recovery-storage failures without interrupting editing.
    }
  }, [])

  const updateDirtyState = useCallback(
    (snapshot: ExcalidrawSceneSnapshot | null) => {
      const persisted = persistedRef.current
      if (!persisted) {
        markDirty(snapshot?.hasContent ?? false)
        return
      }
      markDirty((snapshot?.contents ?? '') !== persisted.contents)
    },
    [markDirty],
  )

  const applyContents = useCallback(
    (request: ApplyExcalidrawContentsRequest) => {
      const {
        documentId,
        contents,
        path: nextPath,
        name: nextName,
        message: nextMessage,
        persistedScene,
        fitToContent,
        viewport,
      } = request

      const canvas = excalidrawApiRef.current
      if (!canvas) {
        pendingContentsRef.current = request
        setWorkspace('excalidraw')
        return
      }

      try {
        const raw = parseExcalidrawContents(contents)

        const sanitizedElements = (raw.elements ?? []).map((el) => {
          const element = { ...(el as Record<string, unknown>) }
          if (!Array.isArray(element.groupIds)) {
            element.groupIds = []
          }
          if (!Array.isArray(element.boundElements)) {
            element.boundElements = element.boundElements ?? null
          }
          return element
        })

        const normalizedName = nextName ?? ''
        const snapshot = {
          contents,
          hasContent: sanitizedElements.some((element) => element.isDeleted !== true),
        }

        sceneSnapshotRef.current = snapshot
        // From here on the canvas belongs to this tab, so live state mirrors into it.
        liveIdRef.current = documentId
        loadCountRef.current += 1
        setDocument(nextPath, normalizedName)

        // Scroll/zoom ride along with the scene so the tab reappears where it was.
        const nextAppState: Record<string, unknown> = { ...(raw.appState ?? {}) }
        if (viewport) {
          nextAppState.scrollX = viewport.scrollX
          nextAppState.scrollY = viewport.scrollY
          nextAppState.zoom = { value: viewport.zoom }
        }
        applyingSceneRef.current = true
        // Loading a tab is scene initialisation, not an edit: `NEVER` makes it the
        // undo baseline. Left uncaptured, the next edit's undo step would also
        // remove everything the file held. The one canvas is shared by every tab,
        // so the previous tab's undo steps must not be replayed onto this one either.
        canvas.updateScene({
          elements: sanitizedElements as never[],
          appState: nextAppState as never,
          captureUpdate: CaptureUpdateAction.NEVER,
        })
        canvas.history.clear()
        const files = raw.files ? Object.values(raw.files) : []
        if (files.length) {
          canvas.addFiles(files)
        }

        if (snapshot.hasContent) {
          setCurrentAutosave({ contents, path: nextPath, name: normalizedName, updatedAt: Date.now() })
        } else {
          setCurrentAutosave(null)
        }
        persistedRef.current = persistedScene
        updateDirtyState(snapshot)
        setMessage(nextMessage)
        // A restored tab's viewport replaces any fit queued by an earlier load.
        pendingFitToContentRef.current = Boolean(fitToContent)
        // A hidden canvas measures 0x0; re-apply once this tab is on screen.
        pendingViewportRef.current = !fitToContent && viewport && !isVisibleRef.current ? viewport : null
        setWorkspace('excalidraw')
      } catch (error) {
        console.error('[excalibur] applyExcalidrawContents: FAILED', error)
        setMessage('Failed to parse .excalidraw file.')
      } finally {
        applyingSceneRef.current = false
      }
    },
    [setCurrentAutosave, setDocument, setWorkspace, updateDirtyState],
  )

  const flushPendingContents = useCallback(() => {
    if (!excalidrawApiRef.current || !pendingContentsRef.current) {
      return false
    }
    const pendingContents = pendingContentsRef.current
    pendingContentsRef.current = null
    applyContents(pendingContents)
    return true
  }, [applyContents])

  // A load requested before the canvas existed is applied in the commit that brings it.
  useEffect(() => {
    excalidrawApiRef.current = excalidrawApi
    flushPendingContents()
  }, [excalidrawApi, flushPendingContents])

  const handleChange = useCallback(
    (...[elements, appState, files]: ExcalidrawChangeArgs) => {
      if (applyingSceneRef.current || !liveIdRef.current) return
      // A delayed callback from a previous update must not replace the current scene.
      if (excalidrawApi && elements !== excalidrawApi.getSceneElementsIncludingDeleted()) return
      const hasContent = elements.some(element => !element.isDeleted)
      const snapshot = {
        contents: serializeAsJSON(elements, appState, files, 'local'),
        hasContent,
      }
      sceneSnapshotRef.current = snapshot

      if (!hasContent) {
        setCurrentAutosave(null)
      } else {
        setCurrentAutosave({
          contents: snapshot.contents,
          path: pathRef.current,
          name: nameRef.current.trim(),
          updatedAt: Date.now(),
        })
      }
      updateDirtyState(snapshot)
      writeCache(liveIdRef.current, {
        scene: snapshot, persistedScene: persistedRef.current, saveDirectory: saveDirectoryRef.current,
        viewport: { scrollX: appState.scrollX, scrollY: appState.scrollY, zoom: appState.zoom.value },
      })
    },
    [excalidrawApi, setCurrentAutosave, updateDirtyState, writeCache],
  )

  /** The viewport the canvas is showing right now, straight from the live app state. */
  const readViewport = useCallback((): ExcalidrawViewport | null => {
    if (!excalidrawApi) {
      return null
    }
    const { scrollX, scrollY, zoom } = excalidrawApi.getAppState()
    return { scrollX, scrollY, zoom: zoom.value }
  }, [excalidrawApi])

  /** Copies whatever the canvas holds back into its tab, before another tab takes over. */
  const captureIntoCache = useCallback(() => {
    const liveId = liveIdRef.current
    if (liveId) {
      writeCache(liveId, {
        scene: sceneSnapshotRef.current,
        persistedScene: persistedRef.current,
        saveDirectory: saveDirectoryRef.current,
        // Read from the canvas, not the scene: `serializeAsJSON` strips scroll and zoom.
        viewport: readViewport() ?? readCache(liveId)?.viewport ?? null,
      })
    }
  }, [readCache, readViewport, writeCache])

  const loadDocument = useCallback(
    (document: OpenDocument, nextMessage: string) => {
      if (liveIdRef.current === document.id) {
        setMessage(nextMessage)
        return
      }
      const cache = readCache(document.id)
      saveDirectoryRef.current = cache?.saveDirectory ?? null
      applyContents({
        documentId: document.id,
        contents: cache?.scene?.contents ?? EMPTY_EXCALIDRAW_CONTENTS,
        path: document.path,
        name: document.name,
        message: nextMessage,
        persistedScene: cache?.persistedScene ?? null,
        viewport: cache?.viewport ?? null,
        // First look at a drawing fits its content (like Mermaid); afterwards the tab's own viewport wins.
        fitToContent: !cache?.viewport && (cache?.scene?.hasContent ?? false),
      })
    },
    [applyContents, readCache],
  )

  /**
   * Which tab's scene the canvas holds, and which load of it. Work that spans
   * awaits (an assistant turn) compares this before touching the canvas.
   */
  const getCanvasOwner = useCallback(
    () => ({ documentId: liveIdRef.current, load: loadCountRef.current }),
    [],
  )

  /** Forgets that the canvas holds this tab, so it is reloaded from its cache next time. */
  const releaseDocument = useCallback((id: string) => {
    if (liveIdRef.current === id) {
      liveIdRef.current = null
    }
  }, [])

  /** Clears the canvas's live state because its tab is being closed. */
  const detachDocument = useCallback(
    (document: OpenDocument) => {
      if (document.id !== liveIdRef.current) {
        return
      }
      // Losing unsaved canvas work is the one place a backup still earns its keep.
      if (document.dirty && autosaveSnapshotRef.current) {
        setRecoverableAutosaveSlot(autosaveSnapshotRef.current)
      }
      liveIdRef.current = null
      sceneSnapshotRef.current = null
      persistedRef.current = null
      saveDirectoryRef.current = null
      setCurrentAutosave(null)
    },
    [setCurrentAutosave, setRecoverableAutosaveSlot],
  )

  /** Follows a live document whose file was renamed or moved underneath it. */
  const relocateDocument = useCallback(
    (id: string, nextPath: string) => {
      patchDocument(id, { path: nextPath, name: fileStem(nextPath) })
      if (id !== liveIdRef.current) {
        return
      }
      setDocument(nextPath, fileStem(nextPath))
      if (autosaveSnapshotRef.current) {
        setCurrentAutosave({ ...autosaveSnapshotRef.current, path: nextPath, name: fileStem(nextPath), updatedAt: Date.now() })
      }
    },
    [patchDocument, setCurrentAutosave, setDocument],
  )

  /**
   * Selects the given elements, and zooms to them when `focus` is asked for.
   * Applied once the canvas is visible and sized, so it survives being called
   * while Mermaid is on screen. A highlight that merely follows the active
   * symbol onto this tab leaves the tab's own viewport alone.
   */
  const highlightElements = useCallback((elementIds: string[], focus = true) => {
    highlightTokenRef.current += 1
    setHighlight(elementIds.length ? { elementIds, token: highlightTokenRef.current, focus } : null)
  }, [])

  const clearHighlight = useCallback(() => {
    setHighlight(null)
    excalidrawApi?.updateScene({
      appState: { selectedElementIds: {} },
      captureUpdate: CaptureUpdateAction.NEVER,
    })
  }, [excalidrawApi])

  useEffect(() => {
    if (!excalidrawApi || !isVisible || !highlight) {
      return
    }
    const wanted = new Set(highlight.elementIds)
    const targets = excalidrawApi.getSceneElements().filter((element) => wanted.has(element.id))
    if (!targets.length) {
      return
    }
    // Selection is UI-only: `CaptureUpdateAction.NEVER` keeps it out of undo history,
    // and `serializeAsJSON` drops `selectedElementIds`, so nothing here can dirty the tab.
    excalidrawApi.updateScene({
      appState: { selectedElementIds: Object.fromEntries(targets.map((element) => [element.id, true])) },
      captureUpdate: CaptureUpdateAction.NEVER,
    })
    // Only an explicitly chosen match moves the canvas, and only once per request.
    if (!highlight.focus || focusedTokenRef.current === highlight.token) {
      return
    }
    focusedTokenRef.current = highlight.token
    return whenCanvasSized(excalidrawApi, () =>
      excalidrawApi.scrollToContent(targets, { fitToContent: true, animate: true }),
    )
  }, [excalidrawApi, highlight, isVisible])

  /**
   * Which symbol sits under a screen point on the canvas. Text elements and the
   * bound labels of containers are what carry names, so those are what is hit
   * tested; the smallest box wins, which is the label rather than its group.
   * Rotation is ignored - a plain bounding box is precise enough for a click.
   */
  const resolveSymbolAt = useCallback(
    (clientX: number, clientY: number): PickedSymbol | null => {
      if (!excalidrawApi) {
        return null
      }
      const appState = excalidrawApi.getAppState()
      const point = viewportCoordsToSceneCoords({ clientX, clientY }, appState)
      const elements = excalidrawApi.getSceneElements()
      const byId = new Map(elements.map((element) => [element.id, element]))
      const hits = elements
        .filter(
          (element) =>
            point.x >= element.x &&
            point.x <= element.x + element.width &&
            point.y >= element.y &&
            point.y <= element.y + element.height,
        )
        .sort((a, b) => a.width * a.height - b.width * b.height)

      for (const element of hits) {
        const picked = pickExcalidrawSymbol(element)
        if (picked) {
          return picked
        }
        const boundLabelId = element.boundElements?.find((bound) => bound.type === 'text')?.id
        const label = boundLabelId ? byId.get(boundLabelId) : undefined
        const fromLabel = label ? pickExcalidrawSymbol(label) : null
        if (fromLabel) {
          return fromLabel
        }
      }
      return null
    },
    [excalidrawApi],
  )

  /** Fit the canvas to its contents the next time it becomes visible. */
  const requestFitToContent = useCallback(() => {
    pendingFitToContentRef.current = true
    pendingViewportRef.current = null
  }, [])

  const clearPendingContents = useCallback(() => {
    pendingContentsRef.current = null
  }, [])

  const clearRecoverableAutosave = useCallback(() => {
    setRecoverableAutosaveSlot(null)
  }, [setRecoverableAutosaveSlot])

  const handleSave = useCallback(async () => {
    const documentId = liveIdRef.current
    if (!excalidrawApi || !documentId) {
      return
    }
    const hasContent = excalidrawApi.getSceneElements().some((element) => !element.isDeleted)
    const serialized = serializeAsJSON(
      excalidrawApi.getSceneElements(),
      excalidrawApi.getAppState(),
      excalidrawApi.getFiles(),
      'local',
    )
    return queueDocumentSave(documentId, async (document) => {
      try {
        const response = await api.saveExcalidrawFile({
          path: document.path,
          name: document.name.trim() || undefined,
          directory: readCache(documentId)?.saveDirectory ?? null,
          contents: serialized,
        })
        const snapshot = { contents: serialized, hasContent }
        // Only advance the saved baseline. The live scene may already contain newer edits.
        captureIntoCache()
        const cache = readCache(documentId)
        if (cache) {
          writeCache(documentId, { ...cache, persistedScene: snapshot, saveDirectory: null })
          const stillDirty = cache.scene?.contents !== serialized
          patchDocument(documentId, { dirty: stillDirty })
          relocateDocument(documentId, response.path)
          if (liveIdRef.current === documentId) {
            saveDirectoryRef.current = null
            persistedRef.current = snapshot
            updateDirtyState(sceneSnapshotRef.current)
            setMessage(`Saved ${baseName(response.path)}.${stillDirty ? ' Newer changes remain unsaved.' : ''}`)
            if (!stillDirty) showSaveFeedback('excalidraw')
          }
        }
        refreshRecents()
        refreshProjectFiles()
      } catch (error) {
        if (liveIdRef.current === documentId && errorMessage(error, '') !== 'Save cancelled') {
          console.error('[excalibur] save_excalidraw_file failed', error)
          setMessage(errorMessage(error, 'Unable to save drawing.'))
        }
      }
    })
  }, [
    excalidrawApi,
    captureIntoCache,
    patchDocument,
    queueDocumentSave,
    readCache,
    refreshProjectFiles,
    refreshRecents,
    relocateDocument,
    showSaveFeedback,
    updateDirtyState,
    writeCache,
  ])

  const handleExportPng = useCallback(() => {
    if (!excalidrawApi) {
      return
    }
    setMessage('')
    excalidrawApi.updateScene({
      appState: { openDialog: { name: 'imageExport' } },
      captureUpdate: CaptureUpdateAction.NEVER,
    })
  }, [excalidrawApi])

  const handleFitToWindow = useCallback(() => {
    if (!excalidrawApi) {
      return
    }
    if (!excalidrawApi.getSceneElements().some((element) => !element.isDeleted)) {
      setMessage('Nothing on the canvas to fit yet.')
      return
    }
    excalidrawApi.scrollToContent(undefined, { fitToContent: true, animate: true })
  }, [excalidrawApi])

  const handleRefitText = useCallback(async () => {
    const document = getActiveDocument()
    if (!excalidrawApi || !document || document.kind !== 'excalidraw' || document.mode !== 'edit') {
      return
    }
    setIsRefittingText(true)
    try {
      const elements = excalidrawApi.getSceneElementsIncludingDeleted()
      await ensureExcalidrawFontsLoaded(elements)
      if (getActiveDocument() !== document || elements !== excalidrawApi.getSceneElementsIncludingDeleted()) {
        setMessage('Text refit cancelled because the document changed.')
        return
      }
      const result = refitBoundText(elements)
      if (result.changed === 0) {
        setMessage('Text already fits its containers.')
        return
      }
      excalidrawApi.updateScene({
        elements: result.elements as never[],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      })
      setMessage(`Refit ${result.changed} text ${result.changed === 1 ? 'label' : 'labels'}.`)
    } catch (error) {
      console.error('[excalibur] refit text failed', error)
      setMessage('Unable to refit text.')
    } finally {
      setIsRefittingText(false)
    }
  }, [excalidrawApi, getActiveDocument])

  const handleRename = useCallback(
    async (nextName: string) => {
      const documentId = liveIdRef.current
      if (!documentId) return
      const currentPath = pathRef.current
      if (!currentPath) {
        setDocument(null, nextName)
        if (autosaveSnapshotRef.current) {
          setCurrentAutosave({ ...autosaveSnapshotRef.current, name: nextName, updatedAt: Date.now() })
        }
        return
      }
      try {
        const nextPath = await api.renameFile(currentPath, nextName)
        relocateDocument(documentId, nextPath)
        if (liveIdRef.current === documentId) setMessage(`Renamed to ${baseName(nextPath)}.`)
        refreshRecents()
        refreshProjectFiles()
      } catch (error) {
        if (liveIdRef.current === documentId) setMessage(errorMessage(error, 'Unable to rename file.'))
        throw error
      }
    },
    [refreshProjectFiles, refreshRecents, relocateDocument, setCurrentAutosave, setDocument],
  )

  return {
    api: excalidrawApi,
    setApi: setExcalidrawApi,
    path,
    name,
    message,
    dirty,
    isRefittingText,
    recoverableAutosave,
    setMessage,
    captureIntoCache,
    getCanvasOwner,
    loadDocument,
    releaseDocument,
    detachDocument,
    relocateDocument,
    clearRecoverableAutosave,
    highlightElements,
    clearHighlight,
    hasHighlight: highlight !== null,
    resolveSymbolAt,
    requestFitToContent,
    clearPendingContents,
    handleChange,
    handleSave,
    handleExportPng,
    handleFitToWindow,
    handleRefitText,
    handleRename,
  }
}
