import type { ReactNode } from 'react'
import { IconButton } from './IconButton'

type DockedPanelProps = {
  /** Accessible name of the panel landmark. */
  label: string
  title: ReactNode
  subtitle?: ReactNode
  /** Header buttons that sit before the close button. */
  actions?: ReactNode
  closeLabel: string
  onClose: () => void
  /** Sizes the panel; the frame, header and close button are shared. */
  className?: string
  children: ReactNode
}

/**
 * The frame every panel docked beside the canvas shares (references, the
 * assistant): a titled header with its own close button over a body the panel
 * lays out itself.
 */
export function DockedPanel({ label, title, subtitle, actions, closeLabel, onClose, className, children }: DockedPanelProps) {
  return (
    <aside className={`docked-panel${className ? ` ${className}` : ''}`} aria-label={label}>
      <header className="docked-panel-head">
        <div className="docked-panel-titles">
          <span className="docked-panel-title">{title}</span>
          {subtitle ? <span className="docked-panel-subtitle">{subtitle}</span> : null}
        </div>
        {actions}
        <IconButton icon="x" label={closeLabel} size="sm" onClick={onClose} />
      </header>
      {children}
    </aside>
  )
}
