import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { api, errorMessage } from '../lib/tauri'
import type { ProjectFile, ProjectItem } from '../types'
import { useContextMenu } from '../hooks/useContextMenu'
import type { SymbolIndexApi } from '../hooks/useSymbolIndex'
import type { SymbolDocumentHit } from '../lib/symbolIndex'
import { EditableTitle } from './EditableTitle'
import { Icon } from './Icon'
import { IconButton } from './IconButton'
import { SymbolSearch } from './SymbolSearch'
import { buildMoveToProjectItems, diagramIcon } from '../lib/menus'
import { isPathInDirectory } from '../lib/paths'
import { readPreference, writePreference } from '../lib/preferences'

const EXPANDED_STORAGE_KEY = 'excalibur.projects.expanded'

type ProjectFilesState = {
  files: ProjectFile[]
  loading: boolean
  error: string | null
}

type ProjectTreeNode = {
  path: string
  name: string
  folders: ProjectTreeNode[]
  files: ProjectFile[]
}

function buildProjectTree(files: ProjectFile[]): ProjectTreeNode {
  type MutableNode = Omit<ProjectTreeNode, 'folders'> & { foldersByName: Map<string, MutableNode> }
  const root: MutableNode = { path: '', name: '', foldersByName: new Map(), files: [] }
  for (const file of files) {
    const parts = file.relative_path.split(/[\\/]/).filter(Boolean)
    let node = root
    for (const folderName of parts.slice(0, -1)) {
      const path = node.path ? `${node.path}/${folderName}` : folderName
      let child = node.foldersByName.get(folderName)
      if (!child) {
        child = { path, name: folderName, foldersByName: new Map(), files: [] }
        node.foldersByName.set(folderName, child)
      }
      node = child
    }
    node.files.push(file)
  }

  const freeze = (node: MutableNode): ProjectTreeNode => ({
    path: node.path,
    name: node.name,
    folders: [...node.foldersByName.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(freeze),
    files: [...node.files].sort((left, right) => left.name.localeCompare(right.name)),
  })
  return freeze(root)
}

type ProjectsPanelProps = {
  projects: ProjectItem[]
  /** Bump to re-scan every expanded project (e.g. after a save or move). */
  refreshToken: number
  /** Paths with an open tab; the active one gets a stronger highlight. */
  openPaths: Set<string>
  activePath: string | null
  /** The project symbol index behind "Find in project". */
  symbolIndex: SymbolIndexApi
  onOpenSymbol: (hit: SymbolDocumentHit) => void
  onRescan: () => void
  onAddProject: () => void
  onRemoveProject: (project: ProjectItem) => void
  onRenameProject: (project: ProjectItem, name: string) => Promise<void>
  onRenameFileDisplayName: (project: ProjectItem, file: ProjectFile, name: string) => Promise<void>
  onOpenFile: (file: ProjectFile) => void
  /** Opens every diagram in the folder as a tab. */
  onOpenAllFiles: (project: ProjectItem) => void
  /** Closes only the tabs whose files live inside this project folder. */
  onCloseAllTabs: (project: ProjectItem) => void
  /** Opens the "Coding agent prompt" dialog for the folder. */
  onAgentPrompt: (project: ProjectItem) => void
  onMoveFile: (file: ProjectFile, project: ProjectItem) => void
  onMoveFileToNewProject: (file: ProjectFile) => void
  onError: (message: string) => void
}

function readExpanded(): string[] {
  try {
    const raw = readPreference(EXPANDED_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as string[]) : []
  } catch {
    return []
  }
}

export function ProjectsPanel({
  projects,
  refreshToken,
  openPaths,
  activePath,
  symbolIndex,
  onOpenSymbol,
  onRescan,
  onAddProject,
  onRemoveProject,
  onRenameProject,
  onRenameFileDisplayName,
  onOpenFile,
  onOpenAllFiles,
  onCloseAllTabs,
  onAgentPrompt,
  onMoveFile,
  onMoveFileToNewProject,
  onError,
}: ProjectsPanelProps) {
  const [expanded, setExpanded] = useState<string[]>(readExpanded)
  const [filesByProject, setFilesByProject] = useState<Record<string, ProjectFilesState>>({})
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renamingFile, setRenamingFile] = useState<string | null>(null)
  const menu = useContextMenu()

  useEffect(() => {
    writePreference(EXPANDED_STORAGE_KEY, JSON.stringify(expanded))
  }, [expanded])

  const loadFiles = useCallback(async (path: string) => {
    setFilesByProject((current) => ({
      ...current,
      [path]: { files: current[path]?.files ?? [], loading: true, error: null },
    }))
    try {
      const files = await api.listProjectFiles(path)
      setFilesByProject((current) => ({ ...current, [path]: { files, loading: false, error: null } }))
    } catch (error) {
      setFilesByProject((current) => ({
        ...current,
        [path]: { files: [], loading: false, error: errorMessage(error, 'Unable to read folder.') },
      }))
    }
  }, [])

  useEffect(() => {
    for (const project of projects) {
      if (expanded.includes(project.path)) {
        void loadFiles(project.path)
      }
    }
    // refreshToken intentionally re-runs the scan.
  }, [expanded, loadFiles, projects, refreshToken])

  const toggle = (path: string) => {
    setExpanded((current) =>
      current.includes(path) ? current.filter((item) => item !== path) : [...current, path],
    )
  }

  const openProjectMenu = (event: MouseEvent, project: ProjectItem) => {
    const hasOpenTabs = [...openPaths].some((path) => isPathInDirectory(path, project.path))
    menu.open(event, [
      { label: 'Open all diagrams', icon: 'folder-open', onSelect: () => onOpenAllFiles(project) },
      {
        label: 'Close all tabs',
        icon: 'x',
        disabled: !hasOpenTabs,
        onSelect: () => onCloseAllTabs(project),
      },
      { label: 'Coding agent prompt…', icon: 'terminal', onSelect: () => onAgentPrompt(project) },
      { label: 'Rename project display name', icon: 'pencil', onSelect: () => setRenaming(project.path) },
      { label: 'Rescan folder', icon: 'refresh', onSelect: onRescan },
      { separator: true },
      {
        label: 'Remove from projects',
        icon: 'x',
        danger: true,
        onSelect: () => onRemoveProject(project),
      },
    ])
  }

  const openFileMenu = (event: MouseEvent, file: ProjectFile, project: ProjectItem) => {
    menu.open(event, [
      { label: 'Open', icon: diagramIcon(file.kind, file.diagram_type), onSelect: () => onOpenFile(file) },
      {
        label: 'Rename diagram display name',
        icon: 'pencil',
        onSelect: () => setRenamingFile(file.path),
      },
      {
        label: 'Move to project',
        icon: 'folder-input',
        children: buildMoveToProjectItems(
          projects,
          project.path,
          (target) => onMoveFile(file, target),
          () => onMoveFileToNewProject(file),
        ),
      },
    ])
  }

  const renderProjectFile = (file: ProjectFile, project: ProjectItem): ReactNode => {
    const open = openPaths.has(file.path)
    const active = activePath === file.path
    const displayName = file.display_name || file.title || file.name
    const isRenaming = renamingFile === file.path
    return (
      <div
        key={file.path}
        className={`file-row${open ? ' is-open' : ''}${active ? ' is-active' : ''}`}
        onContextMenu={(event) => openFileMenu(event, file, project)}
      >
        {isRenaming ? (
          <div className="file-row-main" title={file.path}>
            <Icon name={diagramIcon(file.kind, file.diagram_type)} size={16} className="file-row-icon" />
            <span className="file-row-text">
              <EditableTitle
                value={displayName}
                label={`Diagram display name for ${displayName}`}
                className="file-display-name"
                autoEdit
                onEditingChange={(editing) => {
                  if (!editing && renamingFile === file.path) {
                    setRenamingFile(null)
                  }
                }}
                onCommit={async (name) => {
                  try {
                    await onRenameFileDisplayName(project, file, name)
                  } catch (error) {
                    onError(errorMessage(error, 'Unable to rename diagram display name.'))
                    throw error
                  }
                }}
              />
              <span className="file-row-path">{file.relative_path}</span>
            </span>
          </div>
        ) : (
          <button
            type="button"
            className="file-row-main"
            onClick={() => onOpenFile(file)}
            title={file.path}
          >
            <Icon name={diagramIcon(file.kind, file.diagram_type)} size={16} className="file-row-icon" />
            <span className="file-row-text">
              <span className="file-row-name">{displayName}</span>
              {file.display_name || file.title || file.relative_path !== file.name ? (
                <span className="file-row-path">{file.relative_path}</span>
              ) : null}
            </span>
          </button>
        )}
        <IconButton
          icon="more"
          label={`More actions for ${file.name}`}
          size="sm"
          className="file-row-more"
          onClick={(event) => openFileMenu(event, file, project)}
        />
      </div>
    )
  }

  const renderProjectTree = (node: ProjectTreeNode, project: ProjectItem): ReactNode => (
    <>
      {node.folders.map((folder) => (
        <div key={folder.path} className="project-folder-node" data-folder-path={folder.path}>
          <div className="project-subfolder">
            <Icon name="folder" size={15} className="project-subfolder-icon" />
            <span>{folder.name}</span>
          </div>
          <div className="project-folder-children">{renderProjectTree(folder, project)}</div>
        </div>
      ))}
      {node.files.map((file) => renderProjectFile(file, project))}
    </>
  )

  return (
    <div className="projects-panel">
      {symbolIndex.status.errors.length > 0 && <p role="alert">Some saved diagrams could not be indexed. Rescan the folder to retry.</p>}
      <SymbolSearch
        status={symbolIndex.status}
        onEnsureIndex={symbolIndex.ensureIndex}
        search={symbolIndex.search}
        activePath={activePath}
        onSelect={onOpenSymbol}
      />
      <button type="button" className="add-project" onClick={onAddProject}>
        <Icon name="folder-plus" size={16} />
        <span>Add project folder…</span>
      </button>
      {!projects.length ? (
        <div className="empty">
          A project is just a folder. Add one and every .excalidraw, .mmd, or .mermaid file inside it shows up here.
        </div>
      ) : null}
      <div className="project-list">
        {projects.map((project) => {
          const isExpanded = expanded.includes(project.path)
          const state = filesByProject[project.path]
          return (
            <div key={project.path} className={`project${isExpanded ? ' is-expanded' : ''}`}>
              <div className="project-header" onContextMenu={(event) => openProjectMenu(event, project)}>
                <button
                  type="button"
                  className="project-toggle"
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${project.name}`}
                  onClick={() => toggle(project.path)}
                >
                  <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
                  <Icon name="folder" size={16} className="project-icon" />
                </button>
                <span className="project-label" title={project.path}>
                  <EditableTitle
                    value={project.name}
                    label={`Project display name for ${project.name}`}
                    className="project-name"
                    autoEdit={renaming === project.path}
                    onEditingChange={(editing) => {
                      if (!editing && renaming === project.path) {
                        setRenaming(null)
                      }
                    }}
                    onCommit={async (name) => {
                      try {
                        await onRenameProject(project, name)
                      } catch (error) {
                        onError(errorMessage(error, 'Unable to rename project display name.'))
                        throw error
                      }
                    }}
                  />
                  <span className="project-path">{project.path}</span>
                </span>
                <IconButton
                  icon="folder-open"
                  label={`Open all diagrams in ${project.name}`}
                  size="sm"
                  className="file-row-more"
                  onClick={() => onOpenAllFiles(project)}
                />
                <IconButton
                  icon="terminal"
                  label={`Coding agent prompt for ${project.name}`}
                  size="sm"
                  className="file-row-more"
                  onClick={() => onAgentPrompt(project)}
                />
                <IconButton
                  icon="more"
                  label={`More actions for ${project.name}`}
                  size="sm"
                  className="file-row-more"
                  onClick={(event) => openProjectMenu(event, project)}
                />
              </div>
              {isExpanded ? (
                <div className="project-files">
                  {state?.error ? <div className="empty is-error">{state.error}</div> : null}
                  {state && !state.loading && !state.error && !state.files.length ? (
                    <div className="empty">No diagrams in this folder yet. Save one here and it will appear.</div>
                  ) : null}
                  {state?.files.length ? (
                    <div className="project-tree">{renderProjectTree(buildProjectTree(state.files), project)}</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
      {menu.element}
    </div>
  )
}
