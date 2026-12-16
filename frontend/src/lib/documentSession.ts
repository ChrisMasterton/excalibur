import type { ExcalidrawDocumentCache, MermaidDocumentCache, NewDocumentInput } from '../hooks/useOpenDocuments'
import type { ExcalidrawSceneSnapshot, OpenDocument } from '../types'
import { prepareDrawing } from './documents'
import { dirName } from './paths'
import { api, errorMessage } from './tauri'

// Compare the editable payload. Envelope fields (source URL, version, formatting)
// describe the producer, not an edit. Array order still matters for stacking.
// Reject common drags and resizes before parsing embedded images. Equal sums
// never imply equality. Undo changes version numbers even when it restores
// every editable property, so only include geometry in this shortcut.
const geometry = new WeakMap<ExcalidrawSceneSnapshot, number>()
type Bounds = { x?: unknown; y?: unknown; width?: unknown; height?: unknown; isDeleted?: unknown }
export function trackSceneGeometry(scene: ExcalidrawSceneSnapshot, elements: readonly Bounds[]) {
  let sum = 0
  for (const el of elements) {
    if (!el.isDeleted) sum += 1 + Number(el.x ?? 0) + Number(el.y ?? 0) + Number(el.width ?? 0) + Number(el.height ?? 0)
  }
  if (Number.isFinite(sum)) geometry.set(scene, sum)
}

const normalized = new WeakMap<ExcalidrawSceneSnapshot, string>()
function sceneKey(scene: ExcalidrawSceneSnapshot) {
  const cached = normalized.get(scene)
  if (cached !== undefined) return cached
  const { elements: all, appState, files } = prepareDrawing(scene.contents)
  // The live editor drops tombstones and supplies fractional order keys.
  // Array order already captures the stacking order.
  const elements = all.filter(element => !element.isDeleted)
  trackSceneGeometry(scene, elements)
  for (const element of elements) {
    delete element.index
    delete element.version
    delete element.versionNonce
    delete element.updated
  }
  const key = JSON.stringify({ elements, appState, files }, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value)
  normalized.set(scene, key)
  return key
}

// Once an imported baseline matches a live serialization, subsequent editor
// updates can use the editor's stable byte format directly, including undo.
const liveBaseline = new WeakMap<ExcalidrawSceneSnapshot, string>()
export function drawingDirty({ scene, persistedScene }: ExcalidrawDocumentCache) {
  if (!persistedScene) return Boolean(scene?.hasContent)
  if (!scene) return true
  if (scene.contents === persistedScene.contents) return false
  if (liveBaseline.get(persistedScene) === scene.contents) return false
  const baseline = sceneKey(persistedScene)
  if (geometry.has(scene) && geometry.has(persistedScene) && geometry.get(scene) !== geometry.get(persistedScene)) return true
  if (sceneKey(scene) !== baseline) return true
  liveBaseline.set(persistedScene, scene.contents)
  return false
}

export type SaveDocument = (id: string, copy: boolean, onSaved: (doc: OpenDocument, active: boolean) => void) => Promise<void>
export type QueueFileAction = (id: string, action: (document: OpenDocument) => Promise<void>) => Promise<void>

/** One lifetime per tab. Editor adapters may publish content, never the disk baseline. */
export class DocumentSession {
  readonly recoveryId: string
  drawing?: ExcalidrawDocumentCache
  mermaid?: MermaidDocumentCache
  revision?: string
  private tail = Promise.resolve()

  constructor(input: NewDocumentInput) {
    this.recoveryId = input.recoveryId ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
    this.drawing = input.excalidraw
    this.mermaid = input.mermaid
    this.revision = input.revision
  }

  updateDrawing({ scene, viewport }: Pick<ExcalidrawDocumentCache, 'scene' | 'viewport'>) {
    if (!this.drawing) return false
    const changed = this.drawing.scene?.contents !== scene?.contents
    this.drawing = { ...this.drawing, scene, viewport }
    return changed
  }

  get dirty() {
    if (this.drawing) return drawingDirty(this.drawing)
    return Boolean(this.mermaid && this.mermaid.history.text !== this.mermaid.persistedText)
  }

  enqueue(action: () => Promise<void>) {
    const next = this.tail.then(action)
    this.tail = next.catch(() => {})
    return next
  }

  recovery(document: OpenDocument): NewDocumentInput {
    const { kind, path, name, displayName, title, diagramType, mode } = document
    const m = this.mermaid
    return {
      kind, path, name, displayName, title, diagramType, mode, dirty: true,
      revision: this.revision, recoveryId: this.recoveryId, excalidraw: this.drawing,
      mermaid: m && { ...m, history: { text: m.history.text, past: [], future: [] } },
    }
  }

  // Snapshot now, resolve path and revision only when earlier writes finish.
  prepareSave(copy: boolean) {
    const scene = this.drawing?.scene
    const contents = scene?.contents ?? this.mermaid?.history.text
    return async (document: OpenDocument) => {
      if (contents === undefined) throw new Error('Document is not ready to save.')
      const save = document.kind === 'excalidraw' ? api.saveExcalidrawFile : api.saveMermaidFile
      if (document.path && !copy && this.revision === undefined) {
        // Old recovery records have the original bytes, but predate native hashes.
        const baseline = this.drawing?.persistedScene?.contents ?? this.mermaid?.persistedText
        const load = document.kind === 'excalidraw' ? api.loadExcalidrawPath : api.loadMermaidPath
        const disk = baseline === undefined ? null : await load(document.path, false).catch(() => null)
        if (!disk || disk.contents !== baseline || disk.revision === undefined) throw new Error('Document conflict')
        this.revision = disk.revision
      }
      const result = await save({
        path: copy ? null : document.path,
        expected_revision: this.revision,
        save_copy: copy,
        name: copy ? document.name + ' copy' : document.name.trim() || undefined,
        contents,
        directory: copy && document.path ? dirName(document.path) : this.drawing?.saveDirectory,
      })
      this.revision = result.revision
      if (this.drawing && scene) {
        this.drawing = { ...this.drawing, persistedScene: scene, saveDirectory: null }
      }
      if (this.mermaid) this.mermaid = { ...this.mermaid, persistedText: contents }
      return result.path
    }
  }
}

export function saveFailure(error: unknown) {
  const message = errorMessage(error, 'Unable to save document.')
  if (message === 'Save cancelled') return null
  if (message === 'Document conflict') return {
    conflict: true, saveError: 'The disk version has changed or could not be verified. Save a copy to keep both versions.',
  }
  return { saveError: message, conflict: false }
}
