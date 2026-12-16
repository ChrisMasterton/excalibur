# Excalibur

A native macOS, Linux, and Windows desktop app for viewing and editing [Excalidraw](https://excalidraw.com) drawings. Built with Tauri 2, React, and the Excalidraw component.

## Prerequisites

- [Node.js](https://nodejs.org/) 22.12+
- [Rust](https://rustup.rs/)
- Tauri CLI: `cargo install tauri-cli --locked`
- Windows only: Microsoft C++ Build Tools and Microsoft Edge WebView2 runtime

## Getting Started

### Install & Build

macOS/Linux:

```bash
./install.sh
```

Windows PowerShell:

```powershell
.\install.ps1
```

If PowerShell blocks local scripts, run `powershell -ExecutionPolicy Bypass -File .\install.ps1` from the repo root.

These scripts check prerequisites, install frontend dependencies, build the app, and install it to `/Applications` (macOS), `~/.local/bin` (Linux), or the Windows installer/default local app directory.

### Development

```bash
cd frontend && npm install   # install frontend deps (first time)
cd src-tauri && cargo tauri dev   # run the app in dev mode
```

### Run a Release Build

```bash
./run.sh
```

Opens the built `.app` bundle from `src-tauri/target/release/bundle/macos/`.

On Windows:

```powershell
.\run.ps1
```

## Mermaid CLI Conversion

Excalibur includes an mmdc-like command for rendering Mermaid files without installing Mermaid CLI:

```bash
cd frontend
npm install
npm run mmdc:install   # first time only; installs Chromium for Playwright
npm --silent run mmdc -- -i docs/registration-auth-flow.md -o registration-auth-flow.md
npm --silent run mmdc -- -i flow.mmd -o flow.svg
```

Markdown input preserves surrounding Markdown, renders each `` ```mermaid `` code fence as a sidecar SVG next to the output Markdown, and replaces the fence with an image reference. Raw `.mmd` / `.mermaid` input writes a single SVG. Use `--input -` for stdin and `--inline-svg` to embed SVG markup directly into transformed Markdown.

On parse or render failures, the command exits nonzero and writes JSON diagnostics to stderr with the file, diagram index, line, stage, and message.

## Workspaces, Tabs, Recents, and Projects

- **New** in the tab bar creates an Excalidraw drawing or a Mermaid diagram and offers file pickers for both formats. Selecting a tab shows its editor and restores its viewport.
- **Focus mode** hides the sidebar and docked panels. Use the button again or press Escape to restore them. For a diagram-only view, switch the tab to Viewing first.
- **Save conflicts** are checked against the revision read from disk, including after draft recovery. If another tool changes or deletes the file, choose **Save a copy** and pick an unused name. The tab follows the copy. Open the original separately to compare. A warning on a tab identifies a failed background save.
- **Tabs** hold every open document. Opening a Recent item, a project file, a dropped or double-clicked file, `Open…`, `New drawing`, and *Convert to Excalidraw* all add a tab (or re-activate the one that already has that file) instead of replacing what you were working on. An untouched blank tab is taken over rather than left behind, so opening a file on a fresh launch gives you one tab, not two. Unsaved edits stay with their tab, so switching never prompts; only closing a dirty tab or quitting does.
- Tab shortcuts: middle-click or ✕ closes, right-click offers *Close / Close others / Close all*, `Cmd/Ctrl+W` closes the active tab, `Ctrl+Tab` / `Ctrl+Shift+Tab` cycle, and `Cmd/Ctrl+1`…`9` jump to a tab. Open files are marked in Recent/Projects, with the active one highlighted.
- The tabs you had open are reopened on the next launch (paths only, never contents); files that have gone missing are skipped.
- The toolbar title is the file name. Click it to rename (the file is renamed on disk when one is loaded); `Cmd/Ctrl+S` saves and `Cmd/Ctrl+O` opens in the active workspace.
- **Convert to Excalidraw** loads the Mermaid diagram onto the canvas as an unsaved drawing, measured with the real Excalidraw fonts so labels fit their boxes; each shape is tagged with the symbol its label came from so converted drawings are indexed exactly. **Refit text** in the Excalidraw toolbar applies the same pass to drawings converted earlier.
- **Export PNG** is available in both toolbars. Excalidraw opens its own export dialog; Mermaid rasterises the preview at 2x on the cream paper background and saves it through a native dialog.
- Mermaid files can carry a display title in YAML frontmatter (`---\ntitle: Auth flow\n---`). It shows beside the file name in the toolbar, becomes the display name in Recent/Projects, and seeds the drawing name when converting an unnamed diagram.
- **Each tab keeps its own viewport**: the scroll position and zoom you left a diagram at come back when you return to its tab, on the Excalidraw canvas and in the Mermaid preview alike. A tab you have not looked at yet still opens at its usual default.
- **Recovery**: unsaved Mermaid and Excalidraw contents are retained per tab, including untitled drawings and empty scenes, and restored after a reload or unexpected exit. Saving removes the saved recovery entry; closing a dirty tab or confirming exit without saving discards it. The app coalesces edits for 50 ms and writes each changed draft separately in local storage. It flushes pending records on page hide, tab closure and save. A sudden crash can lose edits still waiting to be written. Recovery storage failures show an alert so you can save to files. Undo history belongs to the drawing on the canvas: opening a file is never an undoable step, and the history is cleared when another Excalidraw tab takes over the canvas or the app relaunches.
- **Editing / Viewing** is a per-tab mode, shown as a labelled toggle at the left of both toolbars (`Cmd/Ctrl+Shift+E`). Anything opened from disk - Recent, a project file, `Open…`, a drop, a double-clicked file, *Open all diagrams*, or last session's tabs - starts in **Viewing**: the slim toolbar keeps the mode toggle, Fit to window, Open, and Export PNG, the file name is read-only, the Mermaid code pane is closed (your own Hide-code preference comes back with edit mode), and the canvas is handed to Excalidraw read-only. *New drawing*, *Convert to Excalidraw*, and a recovered backup start in **Editing**. Switching modes never discards anything, and each tab keeps its own.
- **Click a symbol for its references**: clicking a node in the Mermaid preview (either mode), or a labelled element on the Excalidraw canvas while viewing, opens a panel on the right listing every diagram in the same project that mentions that symbol. Click an entry to activate that document, zoomed to its match - the panel stays open so you can flip through them. Escape clears the highlight first and closes the panel second; ✕ closes it outright. Clicking empty space does nothing, and a document that belongs to no registered project says so instead of listing anything.
- **The symbol you picked follows you**: while the panel is open that symbol is *active*, and it is marked wherever you go - a tab click, `Ctrl+Tab`, `Cmd/Ctrl+1`…9, a file in the sidebar. Diagrams that never mention it simply show nothing. Switching tabs only marks; it never moves the diagram, so each tab stays exactly where you left it (choosing a document in the panel is the one act that zooms to a match). Picking another symbol replaces the active one everywhere, and closing the panel clears the marks from every document you walked through.
- **See them all at once**: the grid button in the references panel header opens the **board** - one card per document that mentions the active symbol, each showing that diagram as a thumbnail with the symbol's matches marked in amber (Mermaid nodes highlighted, Excalidraw elements boxed). Cards are ordered by how many matches a document holds, then by title, and the document you are looking at is outlined. Clicking a card closes the board and takes you into that document, zoomed to its match. Escape peels the board first, then the highlight, then the panel; closing the board leaves the tab, the panel, and the marks exactly as they were. Thumbnails are made in the background one at a time, use whatever unsaved tabs currently hold, and are remembered per document so reopening the board is instant; a file that will not load shows a quiet placeholder instead of an error.
- **Recent** lists the last 10 files. Right-click (or the `…` button) to move a file into a project or remove it from the list.
- **Find in project** is the search field above the project list. It indexes every diagram in every registered project - classes and their members, ER entities and attributes, sequence participants, flowchart nodes, and states - and groups them by symbol, so `USER`, `User`, and `user_account` are one entry. Results list the documents that mention a symbol; clicking one opens (or re-activates) its tab and highlights the matches: selected elements on the Excalidraw canvas, marked nodes in the Mermaid preview. Escape, or the next click in the preview, clears the marks (a search result ends any symbol walk that was in progress). The index reads saved files on first use and refreshes after saves, moves, or Rescan folder. Unsaved edits appear in the index after saving.
- **Projects** are plain folders. *Add project folder…* registers a folder (the picker can create one), and every `.excalidraw`, `.mmd`, or `.mermaid` file inside it (up to four levels deep) appears under the project in its real relative folder hierarchy. The full project path is shown beneath its display name, so identically named folders remain distinguishable. Rename the project display name by clicking it or using the right-click menu; rename a diagram display name from its right-click menu. These labels live in the folder's portable `excalibur.json` and never rename files or folders. *Open all diagrams* opens the whole project as tabs without filling up Recent; *Close all tabs* in the project `…` menu closes only tabs belonging to that project, including its subfolders, and uses the normal unsaved-change confirmation. *Remove from projects* only forgets the folder and never deletes files. Dropping a folder onto the window registers it too.

Project metadata is an extensible JSON object. Diagram paths are relative to the project folder, and Excalibur preserves fields it does not recognize:

```json
{
  "displayName": "Example architecture",
  "diagrams": [
    {
      "path": "identity/account-flow.mmd",
      "displayName": "Account flow"
    }
  ]
}
```

## AI Assistant

The **Assistant** button in the Excalidraw and Mermaid toolbars opens a chat panel beside the canvas or the editor. Describe a diagram, or a change to the one you have, and it is drawn or written for you:

> A landing page that links to a sign-in page, then after sign-in to the dashboard home

> A sequence diagram for logging in with an expired session

The button is shown while a document is in **Editing** mode, and the panel remembers whether you left it open, in both workspaces.

### Setup

The assistant uses [OpenRouter](https://openrouter.ai), so one key reaches every model it offers. Open Settings (`Cmd/Ctrl+,`) and, under **AI Assistant**:

- Paste an **OpenRouter API key**. It is stored in the operating system's keychain (Keychain on macOS, Credential Manager on Windows, the Secret Service on Linux), never in `settings.json`, and is not shown again after saving.
- Optionally change the **Model**. The default is `openai/gpt-6-luna`. Any OpenRouter model id can be entered, for example `anthropic/claude-sonnet-5.5`; the model has to support tool calling.

### What it can do in an Excalidraw drawing

- **Add nodes** as rectangles (pages, steps, things), diamonds (decisions), or ellipses (starts, ends, states), **rename** them, and **remove** them.
- **Link nodes** with arrows, with or without a label on the arrow, and remove links.
- **Rearrange** the whole diagram left-to-right or top-to-bottom when you ask for it.
- **Work on what is already there**: labelled shapes and the arrows between them are read from the canvas, including ones you drew by hand, so "add a password reset page after sign-in" or "rename Dashboard to Home" refers to your existing drawing.

The model never chooses coordinates. A diagram on an empty canvas is laid out automatically and fitted to the window; later additions are placed next to the nodes they connect to, and nothing that was already on the canvas moves unless you ask for a rearrange. Arrows are bound to their shapes, so everything stays connected when you drag it afterwards.

### What it can do in a Mermaid diagram

- **Write and edit the Mermaid source** for you, in any diagram type Mermaid supports: flowcharts, sequence, class, ER, state, Gantt, and so on. The preview updates as each change lands.
- **Make small changes in place**: "add a password-reset branch after Sign in" edits just the lines involved, and every other line stays exactly as you wrote it. A new diagram, or a rewrite, replaces the source as a whole.
- **Only apply changes that parse**: each change is checked with Mermaid before it reaches the editor. One that does not parse is not applied; the model is shown Mermaid's error and corrects itself. If your own source does not render, its error is sent along with your message, so "fix my diagram" works without pasting it.
- **Keep the title**: the `title:` in a diagram's YAML frontmatter, which the toolbar shows as its title, is kept unless you ask to change it, and is added when you ask for a title.

### Working with it

- Each request is **one undo step**, however many changes it made: `Cmd/Ctrl+Z` on the canvas, or in the Mermaid editor, takes the whole change back. If you type in the Mermaid editor while a request is running, your typing is kept as its own step.
- The panel lists each change as it lands. **Stop** ends a request; what was changed up to that point stays.
- Every tab has **its own conversation**, and follow-ups build on it. **New chat** starts over without touching the document. Conversations are not saved: closing the tab or the app ends them.
- Switching to another tab, or to Viewing, stops a request in progress. A request never changes any tab but the one it was made in.
- Changing the model in Settings starts a fresh conversation, since one model's history is never sent to another.

### What is sent

Requests go straight from the app to OpenRouter over HTTPS; there is no Excalibur server in between. A request carries your messages and the current diagram. For an Excalidraw drawing that is a text description of it: each node's label and shape and which nodes are connected. Positions, images, file names, and paths are not sent. For a Mermaid diagram it is the diagram's source text as it stands in the editor, along with Mermaid's error when it does not parse; file names and paths are not sent. Each conversation also sends a random session id, which lets OpenRouter keep the conversation on one provider so its prompt cache is reused; it identifies nothing else. No app attribution headers are sent. What OpenRouter and the model's provider retain is governed by your OpenRouter account's privacy settings.

## Settings

The gear button in the sidebar (or `Cmd/Ctrl+,`) opens global settings: Mermaid preview zoom speed, scroll-wheel behaviour (pan vs zoom), whether *Fit to window* may enlarge small diagrams, editor font size, how many recent files to keep, project scan depth, and the assistant's model. They are stored in `settings.json` in the app data folder, so every Excalibur window and instance shares them. The assistant's API key is the one exception: it lives in the operating system's keychain (see [AI Assistant](#ai-assistant)).

## Coding Agent Prompt

Each project row has a **Coding agent prompt…** action (right-click the project, or the terminal icon on the row). It composes a plain-text prompt to paste into a coding agent such as Claude Code, choosing between an architectural overview, a feature deep-dive, an ER / data model, a sequence for a named flow, or free text.

The prompt carries the project folder's absolute path, the diagrams already in it, and the project's symbol vocabulary from the "Find in project" index, together with an output contract: raw Mermaid `.mmd` files written straight into the folder, each starting with YAML frontmatter `title:`, kebab-case names, no Markdown fences. Copy it with the button or `Cmd/Ctrl+Enter`. After the agent writes files, use **Rescan folder** in the project menu to show them in Excalibur.

## File Associations

Excalibur registers as the handler for `.excalidraw` files, so you can double-click them to open directly in the app.

## Project Structure

```
frontend/       React + Vite frontend (Excalidraw, Mermaid)
  src/components/   Sidebar, toolbar, workspaces, references panel, assistant panel, symbol board, zoom/pan viewport
  src/hooks/        Document tabs and modes, the Excalidraw/Mermaid engines, the symbol index, the assistant's conversations
  src/data/         Prompt presets and shared Mermaid type keywords
  src/lib/          Document sessions, recovery, Tauri command wrappers, Mermaid conversion, symbol extraction + picking, board thumbnails, text refit
  src/lib/assistant/  Excalidraw engine (tools, layout), Mermaid engine (source edits, parse check), editor targets, OpenRouter adapter, turn loop
src-tauri/      Tauri 2 backend (Rust): file dialogs, recents, projects (projects.json), keychain access for the assistant's key
install.sh      Build & install script
run.sh          Launch a release build
install.ps1     Windows build & install script
run.ps1         Windows launch script
```

## Editing definitions

Edit `frontend/src/data/agentPrompts.json` to add or change a coding-agent prompt. The first entry is the default. Use a unique ID and a list of task lines. For a prompt that needs text input, provide a field name, label, placeholder, validation message and a `{{input}}` marker in the task. The dialog discovers entries in file order.

The frontend and Rust project scanner both use `frontend/src/data/diagramTypes.json`. Add keyword aliases there to give related Mermaid diagrams the same type and icon. Rebuild the application after editing bundled definitions.

## Persistence checks

Run `cargo test --locked` in `src-tauri` for the native tests. The file lifecycle tests use temporary directories and exercise revision checks, competing saves, recovery and copy protection. Run `npm run test:e2e` in `frontend` for the Chromium suite with simulated Tauri commands. Set `EXCALIBUR_TEST_PORT` to change the test server port.

## License

[Unlicense](LICENSE) -- public domain.
