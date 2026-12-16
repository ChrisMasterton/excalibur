import type { NewDocumentInput } from '../hooks/useOpenDocuments'
import { parseExcalidrawContents } from './documents'

const legacy = 'excalibur.recoveryDocuments'
const prefix = legacy + '.'
function keys() {
  return Object.keys(localStorage).filter(key => key.startsWith(prefix))
}

function validate(entry: NewDocumentInput) {
  if ([entry?.path, entry?.name, entry?.title, entry?.displayName, entry?.revision].some(
    value => value != null && typeof value !== 'string'
  )) throw new Error('Invalid recovery metadata')
  if (entry?.kind === 'excalidraw' && entry.excalidraw?.scene && !entry.mermaid) {
    parseExcalidrawContents(entry.excalidraw.scene.contents)
    if (entry.excalidraw.persistedScene) parseExcalidrawContents(entry.excalidraw.persistedScene.contents)
  } else if (entry?.kind !== 'mermaid' || entry.excalidraw || typeof entry.mermaid?.history?.text !== 'string'
    || !Array.isArray(entry.mermaid.history.past) || !Array.isArray(entry.mermaid.history.future)) {
    throw new Error('Unable to read document recovery. Stored data has been retained.')
  }
}

/** Coalesce changes by session. A failed record remains queued for retry.
 * Closing, leaving and explicitly retrying flush pending records immediately. */
export class Recovery {
  private tracking = false
  private pending = new Map<string, () => NewDocumentInput | null>()
  private timer?: number

  private report: (message: string) => void
  constructor(report: (message: string) => void) { this.report = report }

  private owned = new Set<string>()
  private unreadable = ''
  private migrating = false

  read = (): NewDocumentInput[] => {
    const records = new Map<string, NewDocumentInput>()
    const failed = () => {
      this.unreadable = 'Some recovery records could not be read. Stored data has been retained.'
      this.report(this.unreadable)
    }
    try {
      const raw = localStorage.getItem(legacy)
      if (raw) {
        const old: NewDocumentInput[] = JSON.parse(raw)
        old.forEach(validate)
        old.forEach((entry, i) => records.set('legacy-' + i, { ...entry, recoveryId: 'legacy-' + i }))
        this.migrating = true
      }
    } catch { failed() }
    try {
      for (const key of keys()) {
        try {
          const entry = JSON.parse(localStorage.getItem(key)!)
          validate(entry)
          const recoveryId = key.slice(prefix.length)
          records.set(recoveryId, { ...entry, recoveryId })
        } catch { failed() }
      }
    } catch { failed() }
    return Array.from(records.values())
  }

  start() { this.tracking = true }

  schedule(id: string, snapshot: () => NewDocumentInput | null) {
    if (!this.tracking) return
    this.owned.add(prefix + id)
    this.pending.set(id, snapshot)
    this.timer ??= window.setTimeout(this.flush, 50)
  }

  flush = () => {
    if (!this.tracking) return
    clearTimeout(this.timer)
    this.timer = undefined
    for (const [id, snapshot] of this.pending) {
      try {
        const entry = snapshot()
        if (entry) localStorage.setItem(prefix + id, JSON.stringify(entry))
        else {
          localStorage.removeItem(prefix + id)
          this.owned.delete(prefix + id)
        }
        this.pending.delete(id)
      } catch {
        // Continue so one large drawing cannot block smaller records or removals.
      }
    }
    try {
      if (!this.pending.size && this.migrating) {
        localStorage.removeItem(legacy)
        this.migrating = false
      }
      this.report(this.pending.size
        ? 'Recovery could not be updated. Save your open documents to files before closing the app.'
        : this.unreadable)
    } catch {
      this.report('Recovery could not be updated. Save your open documents to files before closing the app.')
    }
  }

  discard() {
    try {
      if (!this.tracking) return true
      for (const key of this.owned) localStorage.removeItem(key)
      if (this.migrating) localStorage.removeItem(legacy)
      this.owned.clear()
      this.tracking = false
      this.pending.clear()
      clearTimeout(this.timer)
      this.timer = undefined
      return true
    } catch {
      this.report('Unable to discard stored recovery. Close the affected tabs or retry exiting.')
      return false
    }
  }
}
