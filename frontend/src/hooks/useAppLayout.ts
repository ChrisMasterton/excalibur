import { useCallback, useEffect, useState } from 'react'
import type { SidebarPanel } from '../components/Sidebar'
import { readPreference, writePreference } from '../lib/preferences'

const SIDEBAR_PANEL_KEY = 'excalibur.sidebar.panel'
const SIDEBAR_WIDTH_KEY = 'excalibur.sidebar.width'
const MERMAID_EDITOR_COLLAPSED_KEY = 'excalibur.mermaid.editorCollapsed'
const ASSISTANT_OPEN_KEY = 'excalibur.assistant.open'

export const SIDEBAR_DEFAULT_WIDTH = 280
export const SIDEBAR_MIN_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 520

function clampSidebarWidth(width: number) {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)))
}

function readStoredFlag(key: string, fallback: boolean) {
  const raw = readPreference(key)
  return raw === null ? fallback : raw === 'true'
}

/** Which workspace is on screen plus the shell's remembered chrome state. */
export function useAppLayout() {
  const [focused, setFocused] = useState(false)
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false)
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel>(() =>
    readPreference(SIDEBAR_PANEL_KEY) === 'projects' ? 'projects' : 'recent',
  )
  const [sidebarWidth, setSidebarWidthRaw] = useState(() => {
    const stored = Number(readPreference(SIDEBAR_WIDTH_KEY))
    return Number.isFinite(stored) && stored > 0 ? clampSidebarWidth(stored) : SIDEBAR_DEFAULT_WIDTH
  })
  const [isMermaidEditorCollapsed, setIsMermaidEditorCollapsed] = useState(() =>
    readStoredFlag(MERMAID_EDITOR_COLLAPSED_KEY, false),
  )
  const [isAssistantOpen, setIsAssistantOpen] = useState(() => readStoredFlag(ASSISTANT_OPEN_KEY, false))
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  useEffect(() => {
    writePreference(SIDEBAR_PANEL_KEY, sidebarPanel)
  }, [sidebarPanel])

  useEffect(() => {
    writePreference(SIDEBAR_WIDTH_KEY, String(sidebarWidth))
  }, [sidebarWidth])

  const setSidebarWidth = useCallback((width: number) => {
    setSidebarWidthRaw(clampSidebarWidth(width))
  }, [])

  useEffect(() => {
    writePreference(MERMAID_EDITOR_COLLAPSED_KEY, String(isMermaidEditorCollapsed))
  }, [isMermaidEditorCollapsed])

  useEffect(() => {
    writePreference(ASSISTANT_OPEN_KEY, String(isAssistantOpen))
  }, [isAssistantOpen])

  const toggleMermaidEditor = useCallback(() => setIsMermaidEditorCollapsed((current) => !current), [])
  const toggleAssistant = useCallback(() => setIsAssistantOpen((current) => !current), [])
  const closeAssistant = useCallback(() => setIsAssistantOpen(false), [])
  const openSettings = useCallback(() => setIsSettingsOpen(true), [])
  const closeSettings = useCallback(() => setIsSettingsOpen(false), [])

  return {
    focused,
    setFocused,
    isSidebarCollapsed,
    setIsSidebarCollapsed,
    sidebarPanel,
    setSidebarPanel,
    sidebarWidth,
    setSidebarWidth,
    isMermaidEditorCollapsed,
    toggleMermaidEditor,
    isAssistantOpen,
    toggleAssistant,
    closeAssistant,
    isSettingsOpen,
    openSettings,
    closeSettings,
  }
}
