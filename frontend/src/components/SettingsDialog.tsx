import { useModal } from '../hooks/useModal'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_SETTINGS, MODEL_ID_MAX_LENGTH, SETTINGS_LIMITS, type Settings } from '../lib/settings'
import { api, errorMessage } from '../lib/tauri'
import { IconButton } from './IconButton'

type SettingsDialogProps = {
  error: string
  disabled: boolean
  onRetry?: () => void
  open: boolean
  settings: Settings
  onChange: (next: Settings) => void
  onClose: () => void
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="settings-field">
      <span className="settings-field-text">
        <span className="settings-field-label">{label}</span>
        {hint ? <span className="settings-field-hint">{hint}</span> : null}
      </span>
      <span className="settings-field-control">{children}</span>
    </label>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h3>{title}</h3>
      {children}
    </section>
  )
}

/** Offered in the model field; any other OpenRouter model id works as well. */
const MODEL_SUGGESTIONS = [DEFAULT_SETTINGS.assistantModel, 'anthropic/claude-sonnet-5.5']

/**
 * Commits on blur or Enter rather than per keystroke: every commit saves and
 * briefly disables the dialog, and an empty value would snap straight back to
 * the default mid-edit. Keyed by the saved value so a reset shows through.
 */
function ModelInput({
  label,
  value,
  fallback,
  suggestions,
  onCommit,
}: {
  label: string
  value: string
  /** What an emptied field means. */
  fallback: string
  suggestions: readonly string[]
  onCommit: (next: string) => void
}) {
  const listId = useId()
  const commit = (input: HTMLInputElement) => {
    const next = input.value.trim() || fallback
    input.value = next
    if (next !== value) onCommit(next)
  }
  return (
    <>
      <input
        key={value}
        type="text"
        aria-label={label}
        defaultValue={value}
        list={listId}
        maxLength={MODEL_ID_MAX_LENGTH}
        spellCheck={false}
        autoComplete="off"
        onBlur={(event) => commit(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit(event.currentTarget)
        }}
      />
      <datalist id={listId}>
        {suggestions.map((suggestion) => (
          <option key={suggestion} value={suggestion} />
        ))}
      </datalist>
    </>
  )
}

/**
 * Write-only view of the keychain entry: the stored key is never read back
 * into the UI, only whether one exists, and the input is cleared once it is saved.
 */
function ApiKeyField() {
  const label = 'OpenRouter API key'
  const [stored, setStored] = useState<boolean | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    api.getApiKey().then(
      (key) => { if (live) setStored(Boolean(key)) },
      (cause) => { if (live) setError(errorMessage(cause, 'Unable to read the system keychain.')) },
    )
    return () => { live = false }
  }, [])

  const run = async (action: () => Promise<void>, nextStored: boolean, fallback: string) => {
    setBusy(true)
    setError('')
    try {
      await action()
      setStored(nextStored)
      setDraft('')
    } catch (cause) {
      setError(errorMessage(cause, fallback))
    } finally {
      setBusy(false)
    }
  }
  const save = () => {
    if (draft.trim() && !busy) void run(() => api.setApiKey(draft), true, 'Unable to save the API key.')
  }
  const remove = () => void run(() => api.deleteApiKey(), false, 'Unable to remove the API key.')

  const status = error
    ? <span role="alert" className="settings-field-error">{error}</span>
    : <span role="status">{stored === null ? 'Checking…' : stored ? 'Saved in the system keychain' : 'Not set'}</span>

  return (
    <Field label={label} hint={status}>
      <input
        type="password"
        aria-label={label}
        placeholder={stored ? 'Replace key' : 'sk-or-v1-…'}
        value={draft}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') save()
        }}
      />
      <button type="button" className="settings-inline-button" disabled={busy || !draft.trim()} onClick={save}>
        Save
      </button>
      <button type="button" className="settings-inline-button" disabled={busy || !stored} onClick={remove}>
        Remove
      </button>
    </Field>
  )
}

/** Modal editor for the global settings; every change applies and saves immediately. */
export function SettingsDialog({ open, settings, error, disabled, onRetry, onChange, onClose }: SettingsDialogProps) {
  const titleId = useId()
  const panelRef = useModal(open, onClose)

  if (!open) {
    return null
  }

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    onChange({ ...settings, [key]: value })
  }

  return createPortal(
      <dialog ref={panelRef} className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="settings-header">
          <div>
            <h2 id={titleId}>Settings</h2>
            <p>Applies to this window and future launches.</p>
          </div>
          <IconButton icon="x" label="Close settings" onClick={onClose} />
        </header>

        {error && <p role="alert">{error} {onRetry && <button onClick={onRetry}>Retry loading settings</button>}</p>}
        <div className="settings-body">
          <fieldset disabled={disabled} className="settings-fields">
            <Section title="Mermaid preview">
              <Field label="Zoom speed" hint="Wheel, pinch, and the +/− buttons">
                <input
                  type="range"
                  aria-label="Zoom speed"
                  min={SETTINGS_LIMITS.previewZoomSpeed.min}
                  max={SETTINGS_LIMITS.previewZoomSpeed.max}
                  step={SETTINGS_LIMITS.previewZoomSpeed.step}
                  value={settings.previewZoomSpeed}
                  onChange={(event) => update('previewZoomSpeed', Number(event.target.value))}
                />
                <output className="settings-value">{settings.previewZoomSpeed.toFixed(2)}×</output>
              </Field>
              <Field label="Scroll wheel" hint="The other action is available with Ctrl / Cmd held">
                <select
                  aria-label="Scroll wheel action"
                  value={settings.previewWheelAction}
                  onChange={(event) => update('previewWheelAction', event.target.value as Settings['previewWheelAction'])}
                >
                  <option value="pan">Pans the diagram</option>
                  <option value="zoom">Zooms the diagram</option>
                </select>
              </Field>
              <Field label="Fit can enlarge" hint="Let Fit to window scale small diagrams above 100%">
                <input
                  type="checkbox"
                  aria-label="Fit can enlarge small diagrams"
                  checked={settings.previewFitUpscale}
                  onChange={(event) => update('previewFitUpscale', event.target.checked)}
                />
              </Field>
            </Section>

            <Section title="Mermaid editor">
              <Field label="Font size">
                <input
                  type="number"
                  aria-label="Editor font size"
                  min={SETTINGS_LIMITS.mermaidEditorFontSize.min}
                  max={SETTINGS_LIMITS.mermaidEditorFontSize.max}
                  value={settings.mermaidEditorFontSize}
                  onChange={(event) => update('mermaidEditorFontSize', Number(event.target.value))}
                />
                <span className="settings-value">px</span>
              </Field>
            </Section>

            <Section title="AI Assistant">
              <p className="settings-section-note">
                Requests go directly from this app to OpenRouter and include your diagram’s labels.
              </p>
              <Field label="Model" hint={`Any OpenRouter model id; leave empty for ${DEFAULT_SETTINGS.assistantModel}`}>
                <ModelInput
                  label="Assistant model"
                  value={settings.assistantModel}
                  fallback={DEFAULT_SETTINGS.assistantModel}
                  suggestions={MODEL_SUGGESTIONS}
                  onCommit={(next) => update('assistantModel', next)}
                />
              </Field>
              <ApiKeyField />
            </Section>

            <Section title="Files">
              <Field label="Recent files to keep">
                <input
                  type="number"
                  aria-label="Recent files to keep"
                  min={SETTINGS_LIMITS.recentsLimit.min}
                  max={SETTINGS_LIMITS.recentsLimit.max}
                  value={settings.recentsLimit}
                  onChange={(event) => update('recentsLimit', Number(event.target.value))}
                />
              </Field>
              <Field label="Project folder depth" hint="How many levels of subfolders a project scans">
                <input
                  type="number"
                  aria-label="Project folder depth"
                  min={SETTINGS_LIMITS.projectScanDepth.min}
                  max={SETTINGS_LIMITS.projectScanDepth.max}
                  value={settings.projectScanDepth}
                  onChange={(event) => update('projectScanDepth', Number(event.target.value))}
                />
              </Field>
            </Section>
          </fieldset>
        </div>

        <footer className="settings-footer">
          <button type="button" className="settings-reset" disabled={disabled} onClick={() => onChange({ ...DEFAULT_SETTINGS })}>
            Reset to defaults
          </button>
          <button type="button" className="settings-done" onClick={onClose}>
            Done
          </button>
        </footer>
      </dialog>,
    document.body,
  )
}
