import { IconButton } from './IconButton'

type AssistantToggleProps = {
  /** Whether the assistant panel is open (one preference shared by every workspace). */
  open: boolean
  disabled?: boolean
  onToggle: () => void
}

/** The toolbar switch that shows and hides the assistant panel, the same in every workspace. */
export function AssistantToggle({ open, disabled, onToggle }: AssistantToggleProps) {
  return (
    <IconButton
      icon="assistant"
      label="Assistant"
      title={open ? 'Assistant — hide the panel' : 'Assistant — show the panel'}
      showLabel
      active={open}
      // A toggle says it is off too, not only when it is on.
      aria-pressed={open}
      disabled={disabled}
      onClick={onToggle}
    />
  )
}
