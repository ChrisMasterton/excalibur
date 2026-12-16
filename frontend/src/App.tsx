import { useCallback, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import './App.css'
import { AgentPromptDialog } from './components/AgentPromptDialog'
import { AssistantPanel } from './components/AssistantPanel'
import { IconButton } from './components/IconButton'
import { useContextMenu } from './hooks/useContextMenu'
import { DocumentTabs } from './components/DocumentTabs'
import { ExcalidrawWorkspace } from './components/ExcalidrawWorkspace'
import { MermaidWorkspace } from './components/MermaidWorkspace'
import { ProjectsPanel } from './components/ProjectsPanel'
import { RecentList } from './components/RecentList'
import { ReferencesPanel } from './components/ReferencesPanel'
import { SettingsDialog } from './components/SettingsDialog'
import { Sidebar } from './components/Sidebar'
import { SymbolBoard } from './components/SymbolBoard'
import { useAgentPrompt } from './hooks/useAgentPrompt'
import { useAppLayout } from './hooks/useAppLayout'
import { useDiagramAssistant, type AssistantTargets } from './hooks/useDiagramAssistant'
import { useDocumentActions } from './hooks/useDocumentActions'
import { useDocumentTabs } from './hooks/useDocumentTabs'
import { useExcalidrawDocument } from './hooks/useExcalidrawDocument'
import { useImageImport } from './hooks/useImageImport'
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts'
import { useMermaidDocument } from './hooks/useMermaidDocument'
import { useNativeEvents } from './hooks/useNativeEvents'
import { useOpenDocuments } from './hooks/useOpenDocuments'
import { useProjectActions } from './hooks/useProjectActions'
import { useSaveFeedback } from './hooks/useSaveFeedback'
import { useSettings } from './hooks/useSettings'
import { useSidebarData } from './hooks/useSidebarData'
import { useSymbolBoard } from './hooks/useSymbolBoard'
import { useSymbolIndex } from './hooks/useSymbolIndex'
import { useSymbolReferences } from './hooks/useSymbolReferences'
import { createExcalidrawTarget } from './lib/assistant/targets/excalidraw'
import { createMermaidTarget } from './lib/assistant/targets/mermaid'
import { baseName, fileStem } from './lib/paths'
import { api, errorMessage } from './lib/tauri'
import type { ProjectFile } from './types'

function App() {
  const [nativeError, setNativeError] = useState('')
  const layout = useAppLayout()
  const sidebar = useSidebarData()
  const symbolIndex = useSymbolIndex({
    projects: sidebar.projects,
    refreshToken: sidebar.projectsRefreshToken,
  })
  const agentPrompt = useAgentPrompt()
  const { settings, handleSettingsChange, error: settingsError, ready: settingsReady, saving: settingsSaving, reload: reloadSettings } = useSettings()
  const { savedId, showSaveFeedback } = useSaveFeedback()

  const store = useOpenDocuments()
  const {
    recoveryError, retryPersistence, startRecoveryTracking, documents, activeId, activeDocument,
    openPaths, getActiveDocument, getDocuments, getDocument, queueFileAction, findByPath,
    patchDocument, readExcalidrawCache, writeExcalidrawCache, readMermaidCache, writeMermaidCache,
  } = store

  const workspace = activeDocument?.kind ?? 'excalidraw'
  const getWorkspace = useCallback(() => getActiveDocument()?.kind ?? 'excalidraw', [getActiveDocument])
  const fileMenu = useContextMenu()
  const collapsed = layout.isSidebarCollapsed || layout.focused
  const excalidraw = useExcalidrawDocument({
    getRevision: store.getRevision,
    getActiveDocument,
    isVisible: workspace === 'excalidraw',
    isSidebarCollapsed: collapsed,
    readCache: readExcalidrawCache,
    writeCache: writeExcalidrawCache,
  })

  const mermaid = useMermaidDocument({
    patchDocument,
    activeDocument,
    readCache: readMermaidCache,
    writeCache: writeMermaidCache,
  })

  const imageImport = useImageImport({
    excalidrawApi: excalidraw.api,
    getActiveDocument,
    setMessage: excalidraw.setMessage,
  })

  const { setMessage: setExcalidrawMessage } = excalidraw
  const { setMessage: setMermaidMessage } = mermaid
  const { clearHighlight: clearExcalidrawHighlight } = excalidraw
  const { clearHighlight: clearMermaidHighlight } = mermaid

  /** Drops the symbol marks in both workspaces, whichever one is holding them. */
  const clearHighlight = useCallback(() => {
    clearExcalidrawHighlight()
    clearMermaidHighlight()
  }, [clearExcalidrawHighlight, clearMermaidHighlight])

  /** Status message for whichever workspace the user is looking at. */
  const notify = useCallback(
    (message: string) => {
      if (getWorkspace() === 'excalidraw') {
        setExcalidrawMessage(message)
      } else {
        setMermaidMessage(message)
      }
    },
    [getWorkspace, setExcalidrawMessage, setMermaidMessage],
  )

  const tabs = useDocumentTabs({
    excalidraw,
    mermaid,
    notify,
    refreshRecents: sidebar.refreshRecents,
    ...store,
  })

  const actions = useDocumentActions({
    excalidraw,
    mermaid,
    tabs,
    refreshRecents: sidebar.refreshRecents,
    setDocumentMode: tabs.setDocumentMode,
    findByPath,
    readExcalidrawCache,
    writeExcalidrawCache,
  })

  const references = useSymbolReferences({
    excalidraw,
    mermaid,
    symbolIndex,
    activeDocument,
    openSymbolDocument: actions.openSymbolDocument,
    highlightSymbolHit: actions.highlightSymbolHit,
    revealSymbol: actions.revealSymbol,
    clearHighlight,
  })

  const board = useSymbolBoard({
    symbol: references.symbol,
    documents: references.documents,
    activePath: references.activePath,
    select: references.select,
    // Escape peels the board first, then the panel's own layers (highlight, panel).
    onEscape: references.handleEscape,
    snapshotLiveDocuments: tabs.snapshotLiveDocuments,
    findByPath,
    readExcalidrawCache,
    readMermaidCache,
  })

  const { api: excalidrawApi, getCanvasOwner } = excalidraw
  const { assistantEditor: mermaidEditor } = mermaid
  const assistantTargets = useMemo<AssistantTargets>(
    () => ({
      excalidraw: excalidrawApi ? createExcalidrawTarget(excalidrawApi, getCanvasOwner) : null,
      mermaid: createMermaidTarget(mermaidEditor),
    }),
    [excalidrawApi, getCanvasOwner, mermaidEditor],
  )

  const assistant = useDiagramAssistant({
    targets: assistantTargets,
    documents,
    activeDocument,
    getActiveDocument,
    getDocument,
    workspace,
    getWorkspace,
    settings,
    isSettingsOpen: layout.isSettingsOpen,
    isOpen: layout.isAssistantOpen,
  })

  const projectActions = useProjectActions({
    queueFileAction,
    tabs,
    notify,
    setSidebarPanel: layout.setSidebarPanel,
    refreshRecents: sidebar.refreshRecents,
    refreshProjects: sidebar.refreshProjects,
    refreshProjectFiles: sidebar.refreshProjectFiles,
    getDocuments,
    patchDocument,
    findByPath,
  })

  useNativeEvents({
    onError: setNativeError,
    onExitFailure: startRecoveryTracking,
    hasUnsavedDocuments: tabs.hasUnsavedDocuments,
    confirmExit: tabs.confirmExit,
    openFileFromEvent: tabs.openFileFromEvent,
    importNativeImagePath: imageImport.importNativeImagePath,
    isClientPointInCanvasFrame: imageImport.isClientPointInCanvasFrame,
    refreshProjects: sidebar.refreshProjects,
    setSidebarPanel: layout.setSidebarPanel,
  })

  const toggleAssistant = () => {
    if (layout.focused) layout.setFocused(false)
    if (!layout.focused || !layout.isAssistantOpen) layout.toggleAssistant()
  }
  const saveActive = (copy = false) => {
    const doc = getActiveDocument()
    if (!doc) return
    if (doc.kind === 'excalidraw' && !excalidraw.captureForSave(doc.id)) {
      setNativeError('The canvas is loading. Try saving again when it is ready.')
      return
    }
    void store.saveDocument(doc.id, copy, (doc, active) => {
      sidebar.refreshRecents()
      sidebar.refreshProjectFiles()
      if (active && doc.path) {
        if (!doc.dirty) showSaveFeedback(doc.id)
        notify(`Saved ${baseName(doc.path)}.${doc.dirty ? ' Newer changes remain unsaved.' : ''}`)
      }
    })
  }
  const renameActive = async (name: string) => {
    if (!activeDocument) return
    await queueFileAction(activeDocument.id, async doc => {
      if (!doc.path) return patchDocument(doc.id, { name })
      try {
        const path = await api.renameFile(doc.path, name)
        patchDocument(doc.id, { path, name: fileStem(path) })
        if (getActiveDocument()?.id === doc.id) notify(`Renamed to ${baseName(path)}.`)
        sidebar.refreshRecents()
        sidebar.refreshProjectFiles()
      } catch (error) {
        setNativeError(errorMessage(error, 'Unable to rename file.'))
        throw error
      }
    })
  }
  useKeyboardShortcuts({
    workspace,
    activateDocument: tabs.activateDocument,
    closeActiveDocument: tabs.closeActiveDocument,
    getCycleTargetId: tabs.getCycleTargetId,
    getDocumentIdAt: tabs.getDocumentIdAt,
    openSettings: layout.openSettings,
    onClearHighlight: layout.focused ? () => layout.setFocused(false) : board.handleEscape,
    onToggleMode: tabs.toggleActiveMode,
    onSave: saveActive,
    onOpenExcalidraw: actions.handleOpenExcalidraw,
    onOpenMermaid: actions.handleOpenMermaid,
  })

  const activePath = activeDocument?.path ?? null

  return (
    <div
      className={`app-shell ${collapsed ? 'sidebar-collapsed' : ''} ${layout.focused ? 'is-focused' : ''}`}
      style={{ '--sidebar-width': `${layout.sidebarWidth}px` } as CSSProperties}
    >
      <div className="alerts">
        {(nativeError || recoveryError || sidebar.error) && (
          <div className="app-alert" role="alert">
            {[nativeError, recoveryError, sidebar.error].filter(Boolean).join(' ')}
            {recoveryError && <button onClick={() => { tabs.snapshotLiveDocuments(); retryPersistence() }}>Retry storage</button>}
            {sidebar.error && <button onClick={() => { void sidebar.refreshRecents(); void sidebar.refreshProjects() }}>Retry loading files</button>}
            {nativeError && <button onClick={() => setNativeError('')}>Dismiss</button>}
          </div>
        )}
        {activeDocument?.saveError && (
          <div className="app-alert" role="alert">
            <span>{activeDocument.saveError}</span>
            {activeDocument.conflict && <button onClick={() => saveActive(true)}>Save a copy</button>}
            <button onClick={() => patchDocument(activeDocument.id, { saveError: undefined })}>Dismiss</button>
          </div>
        )}
      </div>
      <Sidebar
        collapsed={collapsed}
        onCollapsedChange={layout.setIsSidebarCollapsed}
        panel={layout.sidebarPanel}
        onPanelChange={layout.setSidebarPanel}
        onOpenSettings={layout.openSettings}
        width={layout.sidebarWidth}
        onWidthChange={layout.setSidebarWidth}
      >
        {layout.sidebarPanel === 'recent' ? (
          <RecentList
            recents={sidebar.recents}
            projects={sidebar.projects}
            openPaths={openPaths}
            activePath={activePath}
            onOpen={(item) => tabs.openDiagram(item.kind, item.path)}
            onMoveToProject={(item, project) => void projectActions.moveFileToProject(item.path, project)}
            onMoveToNewProject={(item) => void projectActions.moveFileToNewProject(item.path)}
            onRemove={(item) => void sidebar.removeRecent(item)}
          />
        ) : (
          <ProjectsPanel
            projects={sidebar.projects}
            refreshToken={sidebar.projectsRefreshToken}
            openPaths={openPaths}
            activePath={activePath}
            symbolIndex={symbolIndex}
            onOpenSymbol={references.revealSearchHit}
            onRescan={sidebar.refreshProjectFiles}
            onAddProject={() => void projectActions.handleAddProject()}
            onRemoveProject={(project) => void sidebar.removeProject(project)}
            onRenameProject={projectActions.handleRenameProject}
            onRenameFileDisplayName={(project, file, name) =>
              projectActions.handleRenameProjectFileDisplayName(project, file.path, name)
            }
            onOpenFile={(file: ProjectFile) => tabs.openDiagram(file.kind, file.path)}
            onOpenAllFiles={(project) => void projectActions.handleOpenAllProjectFiles(project)}
            onCloseAllTabs={projectActions.handleCloseAllProjectTabs}
            onAgentPrompt={agentPrompt.open}
            onMoveFile={(file, project) => void projectActions.moveFileToProject(file.path, project)}
            onMoveFileToNewProject={(file) => void projectActions.moveFileToNewProject(file.path)}
            onError={notify}
          />
        )}
      </Sidebar>

      <main className="workspace">
        <div className="document-bar">
          <IconButton label="New" showLabel primary size="sm" icon="plus" aria-haspopup="menu"
            onClick={event => fileMenu.open(event, [
              { label: 'New Excalidraw drawing', icon: 'pen', onSelect: actions.handleNewExcalidraw },
              { label: 'New Mermaid diagram', icon: 'branch', onSelect: () => tabs.activateDocument(tabs.createDocument('mermaid').id) },
              { separator: true },
              { label: 'Open Excalidraw file', icon: 'folder-open', onSelect: actions.handleOpenExcalidraw },
              { label: 'Open Mermaid file', icon: 'folder-open', onSelect: actions.handleOpenMermaid },
            ])} />
          {fileMenu.element}
          <DocumentTabs
            documents={documents}
            activeId={activeId}
            onActivate={tabs.activateDocument}
            onClose={(id) => tabs.closeDocumentIds([id])}
            onCloseOthers={tabs.closeOtherDocuments}
            onCloseAll={tabs.closeAllDocuments}
          />
          <IconButton icon="fit" size="sm" label={layout.focused ? 'Exit focus mode' : 'Focus mode'}
            active={layout.focused} onClick={() => layout.setFocused(!layout.focused)} />
        </div>
        <div className="workspace-body">
          <ExcalidrawWorkspace
            hidden={workspace !== 'excalidraw'}
            title={activeDocument?.name ?? ''}
            path={activeDocument?.path ?? null}
            dirty={!!activeDocument?.dirty}
            message={excalidraw.message}
            hasRecovery={Boolean(excalidraw.recoverableAutosave)}
            mode={tabs.activeMode}
            saveFeedback={!!savedId && savedId === activeId}
            isRefitting={excalidraw.isRefittingText}
            apiReady={Boolean(excalidraw.api)}
            assistantOpen={!layout.focused && layout.isAssistantOpen}
            canvasFrameRef={imageImport.canvasFrameRef}
            onRename={renameActive}
            onToggleMode={tabs.toggleActiveMode}
            onToggleAssistant={toggleAssistant}
            onCanvasClick={references.handleExcalidrawClick}
            onNew={actions.handleNewExcalidraw}
            onOpen={() => void actions.handleOpenExcalidraw()}
            onSave={() => void saveActive()}
            onExportPng={excalidraw.handleExportPng}
            onFitToWindow={excalidraw.handleFitToWindow}
            onRefitText={() => void excalidraw.handleRefitText()}
            onRecover={actions.handleRecoverExcalidraw}
            onDragOver={imageImport.handleDragOver}
            onDrop={(event) => void imageImport.handleDrop(event)}
            onApi={excalidraw.setApi}
            onChange={excalidraw.handleChange}
          />
          <MermaidWorkspace
            hidden={workspace !== 'mermaid'}
            title={activeDocument?.name ?? ''}
            path={activeDocument?.path ?? null}
            dirty={!!activeDocument?.dirty}
            message={mermaid.message}
            subtitle={mermaid.title}
            settings={settings}
            saveFeedback={!!savedId && savedId === activeId}
            isConverting={mermaid.isConverting}
            mode={tabs.activeMode}
            editorCollapsed={tabs.activeMode === 'view' || layout.isMermaidEditorCollapsed}
            diagramType={mermaid.diagramType}
            text={mermaid.text}
            diagram={mermaid.diagram}
            error={mermaid.error}
            isRendering={mermaid.isRendering}
            assistantOpen={!layout.focused && layout.isAssistantOpen}
            previewRef={mermaid.previewRef}
            viewportRef={mermaid.viewportRef}
            onRename={renameActive}
            onToggleMode={tabs.toggleActiveMode}
            onToggleAssistant={toggleAssistant}
            onNodeClick={references.handleMermaidClick}
            onOpen={() => void actions.handleOpenMermaid()}
            onSave={() => void saveActive()}
            onExportPng={() => void mermaid.handleExportPng()}
            onPreviewPointerDown={references.handlePreviewPointerDown}
            onConvert={() => void actions.handleConvertMermaidToExcalidraw()}
            onToggleEditor={layout.toggleMermaidEditor}
            onTextChange={mermaid.handleTextChange}
            onKeyDown={mermaid.handleKeyDown}
          />
          {assistant.visible ? (
            <AssistantPanel
              documentId={assistant.documentId}
              kind={assistant.kind}
              entries={assistant.entries}
              draft={assistant.draft}
              isRunning={assistant.isRunning}
              model={assistant.model}
              keyMissing={assistant.keyMissing}
              onDraftChange={assistant.setDraft}
              onSend={assistant.send}
              onStop={assistant.stop}
              onRetry={assistant.retry}
              onNewChat={assistant.newChat}
              onOpenSettings={layout.openSettings}
              onClose={layout.closeAssistant}
            />
          ) : null}
          <ReferencesPanel
            // The assistant takes the docked slot while it is showing; a pick made while viewing waits behind it.
            symbol={assistant.visible ? null : references.symbol}
            projectName={references.projectName}
            inProject={references.inProject}
            isIndexing={references.isIndexing}
            documents={references.documents}
            activePath={references.activePath}
            onSelect={references.select}
            onOpenBoard={board.open}
            onClose={references.close}
          />
        </div>
        <SymbolBoard
          open={board.isOpen}
          symbol={references.symbol}
          projectName={references.projectName}
          cards={board.cards}
          thumbnailFor={board.thumbnailFor}
          requestThumbnail={board.requestThumbnail}
          onSelect={board.selectCard}
          onClose={board.close}
        />
      </main>
      <AgentPromptDialog
        project={agentPrompt.project}
        symbolIndex={symbolIndex}
        onClose={agentPrompt.close}
      />
      <SettingsDialog
        open={layout.isSettingsOpen}
        settings={settings}
        error={settingsError}
        disabled={!settingsReady || settingsSaving}
        onRetry={!settingsReady ? reloadSettings : undefined}
        onChange={handleSettingsChange}
        onClose={layout.closeSettings}
      />
    </div>
  )
}

export default App
