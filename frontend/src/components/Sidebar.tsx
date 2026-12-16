import { useRef } from 'react'
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
} from '../hooks/useAppLayout'
import { IconButton } from './IconButton'

export type SidebarPanel = 'recent' | 'projects'

type SidebarProps = {
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
  panel: SidebarPanel
  onPanelChange: (panel: SidebarPanel) => void
  onOpenSettings: () => void
  width: number
  onWidthChange: (width: number) => void
  children: ReactNode
}

const PANELS: Array<{ id: SidebarPanel; label: string }> = [
  { id: 'recent', label: 'Recent' },
  { id: 'projects', label: 'Projects' },
]

export function Sidebar({
  collapsed,
  onCollapsedChange,
  panel,
  onPanelChange,
  onOpenSettings,
  width,
  onWidthChange,
  children,
}: SidebarProps) {
  const dragOffsetRef = useRef(0)

  function handleResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    dragOffsetRef.current = width - event.clientX
    event.currentTarget.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  function handleResizePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    onWidthChange(event.clientX + dragOffsetRef.current)
  }

  function handleResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowLeft') {
      onWidthChange(width - 16)
      event.preventDefault()
    } else if (event.key === 'ArrowRight') {
      onWidthChange(width + 16)
      event.preventDefault()
    }
  }

  return (
    <>
      <button
        className="sidebar-return"
        type="button"
        aria-expanded={!collapsed}
        aria-label="Show sidebar"
        tabIndex={collapsed ? 0 : -1}
        onClick={() => onCollapsedChange(false)}
      >
        Show sidebar
      </button>
      <aside className="sidebar" aria-hidden={collapsed} inert={collapsed}>
        <div className="brand-row">
          <div className="brand">
            <div className="brand-title">Excalibur</div>
            <div className="brand-sub">Excalidraw + Mermaid</div>
          </div>
          <div className="brand-actions">
            <IconButton icon="settings" label="Settings" className="sidebar-hide" onClick={onOpenSettings} />
            <IconButton
              icon="panel-left"
              label="Hide sidebar"
              className="sidebar-hide"
              aria-expanded={!collapsed}
              onClick={() => onCollapsedChange(true)}
            />
          </div>
        </div>

        <div className="sidebar-panels">
          <div className="panel-tabs" role="tablist" aria-label="Files">
            {PANELS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={panel === item.id}
                className={`panel-tab${panel === item.id ? ' active' : ''}`}
                onClick={() => onPanelChange(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="panel-body" role="tabpanel">
            {children}
          </div>
        </div>
        <div
          className="sidebar-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={width}
          tabIndex={collapsed ? -1 : 0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onKeyDown={handleResizeKeyDown}
          onDoubleClick={() => onWidthChange(SIDEBAR_DEFAULT_WIDTH)}
        />
      </aside>
    </>
  )
}
