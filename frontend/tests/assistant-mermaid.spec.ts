import { expect, test, type Page } from '@playwright/test'
import { DIAGRAM_SYSTEM_PROMPT } from '../src/lib/assistant/diagram/prompt'
import { MERMAID_SYSTEM_PROMPT } from '../src/lib/assistant/mermaid/prompt'
import { INITIAL_MERMAID_TEXT } from '../src/lib/mermaidHistory'
import { finalStep, routeOpenRouter, toolStep, type Body } from './fixtures/assistant-replies'
import {
  ask,
  documentTabs,
  gate,
  input,
  ok,
  openPanel,
  panel,
  start,
  thread,
  toggle,
  toolbar,
  toolOutputs,
  userText,
  waitForIdle,
} from './fixtures/assistant-ui'
import { enterEditMode, openProjectFile, seedBackend } from './support'

/**
 * The assistant in a Mermaid tab, driven through the real UI: `page.route`
 * stands in for OpenRouter, and what the model changed is read back from the
 * editor, the rendered preview and the tab's unsaved dot.
 */

declare global {
  interface Window {
    __PARSE_HELD__?: boolean
    __RELEASE_PARSE__?: () => void
  }
}

const SHOTS =
  process.env.MERMAID_PANEL_SCREENSHOTS ??
  '/private/tmp/claude-501/-Users-chris-Projects-excalibur/ec191cbf-1dba-45cb-b19d-edde6c52fe2a/scratchpad/mermaid'
const AUTOSAVE_KEY = 'excalibur.excalidraw.autosave.current'
const ASK = 'A sequence diagram for logging in with an expired session'

const SEQUENCE = [
  'sequenceDiagram',
  '  actor User',
  '  participant App',
  '  participant Auth',
  '  User->>App: Open dashboard',
  '  App->>Auth: Validate session',
  '  Auth-->>App: Session expired',
  '  App-->>User: Show sign-in',
  '  User->>App: Sign in',
  '  App->>Auth: Check credentials',
  '  Auth-->>App: New session',
  '  App-->>User: Dashboard',
].join('\n')

const RESET_BRANCH = 'App-->>User: Show sign-in\n  opt Forgot password\n    User->>Auth: Reset password\n  end'

const replaceWith = (id: string, source: unknown) => ({ id, name: 'replace_diagram', input: { source } })
const edit = (id: string, find: unknown, replace: unknown) => ({ id, name: 'edit_diagram', input: { find, replace } })

const source = (page: Page) => page.getByRole('textbox', { name: 'Mermaid source' })
const preview = (page: Page) => page.locator('.mermaid-preview .diagram')
const dirtyDot = (page: Page) => page.locator('.document-tab.is-active .dirty-dot')

const workspaceTab = (page: Page, name: 'Excalidraw' | 'Mermaid') =>
  // The name carries "Unsaved changes" while a tab of that kind is dirty.
  page.getByRole('tab', { name: new RegExp(`^${name}( Unsaved changes)?$`) })

/** Switches to the Mermaid workspace, which opens a new Mermaid tab holding the sample. */
async function openMermaidTab(page: Page) {
  await workspaceTab(page, 'Mermaid').click()
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT)
  await expect(preview(page)).toContainText('Ship it')
}

const toolNames = (body: Body) => (body.tools as Array<{ name: string }>).map((tool) => tool.name)

/** Holds Mermaid's parse of exactly `text` until the test releases it. */
async function holdParse(page: Page, text: string) {
  await page.evaluate(async (held) => {
    const { default: mermaid } = await import('/node_modules/.vite/deps/mermaid.js' as string)
    const parse = mermaid.parse.bind(mermaid)
    mermaid.parse = async (...args: [string, unknown]) => {
      if (args[0] === held) {
        window.__PARSE_HELD__ = true
        await new Promise<void>((resolve) => {
          window.__RELEASE_PARSE__ = resolve
        })
      }
      return parse(...args)
    }
  }, text)
}

async function readCanvas(page: Page) {
  const raw = await page.evaluate((key) => window.localStorage.getItem(key), AUTOSAVE_KEY)
  if (!raw) return null
  const elements = JSON.parse(JSON.parse(raw).contents).elements as Array<{ isDeleted?: boolean }>
  return elements.filter((element) => !element.isDeleted)
}

test('writes a new diagram over the sample on a new Mermaid tab', async ({ page }) => {
  // The app's default window size, for the screenshots.
  await page.setViewportSize({ width: 1280, height: 820 })
  const { errors } = await start(page)
  const mock = await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1', SEQUENCE)])),
    ok(finalStep('Wrote a sequence diagram where the expired session sends the user back to sign in.')),
  ])
  await openMermaidTab(page)
  await expect(dirtyDot(page)).toHaveCount(0)
  await openPanel(page)
  await expect(input(page)).toBeFocused()
  await expect(input(page)).toHaveAttribute('placeholder', 'Describe a diagram, or a change to this one')
  await expect(panel(page).locator('.assistant-example')).toHaveText([
    'A sequence diagram for signing in with an expired session',
    'An ER diagram for customers, their orders and the products on each order',
    'A state diagram for a pull request, from draft through review to merged or closed',
  ])
  await page.mouse.move(0, 0)
  await page.screenshot({ path: `${SHOTS}/window-empty.png` })

  await ask(page, ASK)
  await waitForIdle(page)

  expect(mock.bodies).toHaveLength(2)
  expect(mock.bodies[0].instructions).toBe(MERMAID_SYSTEM_PROMPT)
  expect(toolNames(mock.bodies[0])).toEqual(['replace_diagram', 'edit_diagram'])
  for (const tool of mock.bodies[0].tools as Array<{ parameters: { required: string[]; properties: object; additionalProperties: boolean } }>) {
    expect(tool.parameters.additionalProperties).toBe(false)
    expect(tool.parameters.required).toEqual(Object.keys(tool.parameters.properties))
  }
  expect(userText(mock.bodies[0])).toBe(`<diagram>\n${INITIAL_MERMAID_TEXT}\n</diagram>\n\n${ASK}`)
  expect(toolOutputs(mock.bodies[1])).toEqual({ call_1: 'Replaced the diagram. It parses, and has 12 lines.' })

  await expect(source(page)).toHaveValue(SEQUENCE)
  await expect(preview(page)).toContainText('Session expired')
  await expect(preview(page)).not.toContainText('Ship it')
  await expect(dirtyDot(page)).toBeVisible()
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Replaced the diagram (12 lines)'])
  await expect(thread(page).locator('.assistant-reply')).toHaveText([
    'Assistant: Wrote a sequence diagram where the expired session sends the user back to sign in.',
  ])
  await expect(thread(page).locator('.assistant-notice')).toHaveCount(0)
  expect(errors).toEqual([])

  await page.mouse.move(0, 0)
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${SHOTS}/window-after.png` })
  await panel(page).screenshot({ path: `${SHOTS}/panel-after.png` })
})

test('works from a fresh start when the backend answers at IPC speed', async ({ page }) => {
  await start(page, { backendLatencyMs: 40 })
  const mock = await routeOpenRouter(page, [ok(toolStep([replaceWith('call_1', SEQUENCE)])), ok(finalStep('Done.'))])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)

  expect(mock.bodies).toHaveLength(2)
  await expect(thread(page).locator('.assistant-notice')).toHaveCount(0)
  await expect(source(page)).toHaveValue(SEQUENCE)
  await expect(preview(page)).toContainText('Session expired')
  await expect(dirtyDot(page)).toBeVisible()
})

test('a follow-up edit changes only what it targets; a find that is missing or repeated changes nothing', async ({ page }) => {
  const { errors } = await start(page)
  // Odd spacing and a comment, so it shows that untouched lines stay exactly as written.
  const written = `${SEQUENCE.replace('  participant Auth', '  participant  Auth   %% the identity service')}\n`
  const mock = await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1', written)])),
    ok(finalStep('Wrote the diagram.')),
    ok(
      toolStep([
        edit('call_2a', 'User->>Bank: Pay', 'User->>Bank: Refund'),
        edit('call_2b', 'App->>Auth', 'App->>Identity'),
        edit('call_2c', 1, null),
        { id: 'call_2d', name: 'edit_diagram', input: '{"find": "App' },
        edit('call_2e', 'App-->>User: Show sign-in', RESET_BRANCH),
      ]),
    ),
    ok(finalStep('Added a password reset option after the sign-in prompt.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)
  await expect(source(page)).toHaveValue(written)

  await ask(page, 'Add a password-reset branch after Sign in')
  await waitForIdle(page)
  expect(mock.bodies).toHaveLength(4)
  // The follow-up shows the model the source as it now stands, trailing newline and all.
  expect(userText(mock.bodies[2])).toBe(`<diagram>\n${written}\n</diagram>\n\nAdd a password-reset branch after Sign in`)

  const outputs = toolOutputs(mock.bodies[3])
  expect(outputs.call_2a).toBe(
    'Error: "find" does not occur in the current source, so nothing was changed. It has to match the source exactly, spaces and line breaks included, as it stands after any earlier changes.',
  )
  expect(outputs.call_2b).toBe(
    'Error: "find" occurs 2 times in the current source, so it is unclear which to change, and nothing was changed. Include more of the surrounding text so it matches exactly once.',
  )
  expect(outputs.call_2c).toBe('Error: edit_diagram needs "find" as a string.')
  expect(outputs.call_2d).toBe('Error: The input to edit_diagram could not be read. Send a JSON object with "find", "replace".')
  expect(outputs.call_2e).toBe('Edited the diagram. It parses, and has 15 lines.')

  await expect(source(page)).toHaveValue(written.replace('App-->>User: Show sign-in', RESET_BRANCH))
  await expect(preview(page)).toContainText('Reset password')
  await expect(thread(page).locator('.assistant-actions').last().locator('li')).toHaveText(['Added 3 lines'])
  expect(errors).toEqual([])
})

test('a change that does not parse is not applied, the model reads why, and its correction lands', async ({ page }) => {
  await start(page)
  const broken = 'flowchart TD\n  A[Start] --> B{Decision\n  B --> C'
  const fixed = 'flowchart TD\n  A[Start] --> B{Decision}\n  B --> C[Done]'
  const held = gate()
  const mock = await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1a', broken), replaceWith('call_1b', '  \n\n')])),
    { hold: held.promise },
    ok(finalStep('Fixed the decision node and wrote the flow.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, 'Make it a three step flow')
  await expect.poll(() => mock.bodies.length).toBe(2)

  // Neither call reached the editor.
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT)
  await expect(dirtyDot(page)).toHaveCount(0)
  const outputs = toolOutputs(mock.bodies[1])
  expect(outputs.call_1a).toContain('Error: The change was not applied because the result does not parse as Mermaid. The diagram is unchanged. Mermaid said:\n')
  expect(outputs.call_1a).toMatch(/Mermaid said:\nParse error on line \d+:/)
  expect(outputs.call_1b).toBe('Error: The change was not applied because the diagram would be empty.')

  held.release(ok(toolStep([replaceWith('call_2', fixed)])))
  await waitForIdle(page)
  expect(mock.bodies).toHaveLength(3)
  expect(toolOutputs(mock.bodies[2]).call_2).toBe('Replaced the diagram. It parses, and has 3 lines.')
  await expect(source(page)).toHaveValue(fixed)
  await expect(preview(page)).toContainText('Done')
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Replaced the diagram (3 lines)'])
})

test('a source that does not parse is sent with its render error, so "fix my diagram" works', async ({ page }) => {
  await start(page)
  const broken = 'flowchart TD\n  A[Start --> B{Decision}\n  B -->|Yes| C[Ship it]'
  const mock = await routeOpenRouter(page, [
    ok(toolStep([edit('call_1', 'A[Start -->', 'A[Start] -->')])),
    ok(finalStep('Closed the bracket on Start.')),
  ])
  await openMermaidTab(page)
  await source(page).fill(broken)
  await expect(page.locator('.mermaid-preview .error')).toBeVisible()
  await openPanel(page)
  await ask(page, 'Fix my diagram')
  await waitForIdle(page)

  const sent = userText(mock.bodies[0])
  expect(sent.startsWith(`<diagram>\n${broken}\n</diagram>\n<render_error>\nParse error on line 2`)).toBe(true)
  expect(sent.endsWith('\n</render_error>\n\nFix my diagram')).toBe(true)
  await expect(source(page)).toHaveValue(broken.replace('A[Start -->', 'A[Start] -->'))
  await expect(page.locator('.mermaid-preview .error')).toHaveCount(0)
  await expect(preview(page)).toContainText('Ship it')
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Edited 1 line'])
})

test('a whole turn is one undo step and one redo step, and typing during it is kept', async ({ page }) => {
  await start(page)
  const held = gate()
  const mock = await routeOpenRouter(page, [
    ok(toolStep([edit('call_1', 'C[Ship it]', 'C[Release]')])),
    ok(toolStep([edit('call_2', 'D[Refine]', 'D[Refine]\n  D --> B')])),
    ok(finalStep('Renamed the ship step and looped refine back to the decision.')),
    ok(toolStep([edit('call_3', 'A[Start]', 'A[Begin]')])),
    { hold: held.promise },
    ok(finalStep('Renamed start and added a review step.')),
  ])
  const afterTurn = INITIAL_MERMAID_TEXT.replace('C[Ship it]', 'C[Release]').replace('D[Refine]', 'D[Refine]\n  D --> B')
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, 'Call shipping Release, and send Refine back to the decision')
  await waitForIdle(page)
  await expect(source(page)).toHaveValue(afterTurn)
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Edited 1 line', 'Added 1 line'])

  // Two steps changed the text; one undo takes all of it back, one redo brings it all back.
  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT)
  await expect(dirtyDot(page)).toHaveCount(0)
  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT)
  await source(page).press('Control+Shift+z')
  await expect(source(page)).toHaveValue(afterTurn)
  await expect(dirtyDot(page)).toBeVisible()
  await expect(preview(page)).toContainText('Release')

  // The user types while the turn is waiting on the model; their text stays.
  await ask(page, 'Call Start Begin, and add a review step')
  await expect.poll(() => mock.bodies.length).toBe(5)
  const begun = afterTurn.replace('A[Start]', 'A[Begin]')
  await expect(source(page)).toHaveValue(begun)
  const typed = `${begun}\n  C --> E[Review]`
  await source(page).fill(typed)
  held.release(ok(toolStep([edit('call_4', 'C[Release]', 'C[Release to prod]')])))
  await waitForIdle(page)
  const final = typed.replace('C[Release]', 'C[Release to prod]')
  await expect(source(page)).toHaveValue(final)
  // Undo peels the turn's last step, then the typing, then the rest of the turn.
  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(typed)
  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(begun)
  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(afterTurn)
})

test('Stop keeps what was applied, as one undo step, and the next message works', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1', SEQUENCE)], { text: 'Writing the diagram first.' })),
    'hang',
    ok(finalStep('It has three participants.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await expect(thread(page).getByText('Replaced the diagram (12 lines)')).toBeVisible()
  await expect.poll(() => mock.bodies.length).toBe(2)
  await page.mouse.move(0, 0)
  await panel(page).screenshot({ path: `${SHOTS}/panel-working.png` })
  await panel(page).getByRole('button', { name: 'Stop' }).click()
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped. Changes made so far stay in the diagram.')
  await waitForIdle(page)
  await expect(source(page)).toHaveValue(SEQUENCE)
  await expect(dirtyDot(page)).toBeVisible()

  await ask(page, 'How many participants are there?')
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-reply').last()).toHaveText('Assistant: It has three participants.')
  expect(mock.bodies).toHaveLength(3)
  expect(userText(mock.bodies[2]).startsWith(`<diagram>\n${SEQUENCE}\n</diagram>`)).toBe(true)

  await source(page).press('Control+z')
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT)
})

test('switching to an Excalidraw tab mid-turn interrupts it and draws nothing there', async ({ page }) => {
  const { errors } = await start(page)
  const held = gate()
  const mock = await routeOpenRouter(page, [ok(toolStep([replaceWith('call_1', SEQUENCE)])), { hold: held.promise }])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await expect(thread(page).getByText('Replaced the diagram (12 lines)')).toBeVisible()
  await expect.poll(() => mock.bodies.length).toBe(2)

  await workspaceTab(page, 'Excalidraw').click()
  await expect(documentTabs(page).nth(0)).toHaveAttribute('aria-selected', 'true')
  // The drawing has a conversation of its own: none yet.
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  await expect(panel(page).locator('.assistant-example').first()).toHaveText(/^A landing page/)
  await waitForIdle(page)

  // The model's next step arrives too late to land anywhere.
  held.release(ok(toolStep([{ id: 'call_2', name: 'add_node', input: { id: 'x', label: 'Stray', shape: 'rectangle' } }])))
  await page.waitForTimeout(300)
  expect(mock.bodies).toHaveLength(2)
  expect(await readCanvas(page)).toBeNull()

  await workspaceTab(page, 'Mermaid').click()
  await expect(source(page)).toHaveValue(SEQUENCE)
  await expect(thread(page).locator('.assistant-user')).toHaveText(`You: ${ASK}`)
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped because you switched to another document.')
  expect(errors).toEqual([])
})

test('switching to another Mermaid tab mid-turn writes nothing into it, even while a change is being checked', async ({ page }) => {
  const other = 'flowchart LR\n  X[Other tab] --> Y[Untouched]'
  await seedBackend(page, {
    files: { '/mock/assist/other.mmd': other },
    projects: [{ path: '/mock/assist', name: 'Assist', added_at: 1 }],
    projectFiles: {
      '/mock/assist': [{ path: '/mock/assist/other.mmd', kind: 'mermaid', name: 'other.mmd', relative_path: 'other.mmd', updated_at: 1 }],
    },
  })
  const { errors } = await start(page)
  const written = 'flowchart TD\n  A[Start] --> B[Being checked]'
  const mock = await routeOpenRouter(page, [
    ok(toolStep([edit('call_1', 'C[Ship it]', 'C[Release]')])),
    ok(toolStep([replaceWith('call_2', written)])),
    ok(finalStep('Never sent.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await holdParse(page, written)
  await ask(page, 'Rewrite it')
  await page.waitForFunction(() => window.__PARSE_HELD__)

  // The second step's change is still being parsed when the user moves to another Mermaid tab.
  await openProjectFile(page, 'Assist', '/mock/assist/other.mmd')
  const tabs = documentTabs(page)
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true')
  await expect(toggle(page)).toHaveCount(0)
  await enterEditMode(page)
  await expect(source(page)).toHaveValue(other)
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  await page.evaluate(() => window.__RELEASE_PARSE__?.())
  await page.waitForTimeout(300)

  await expect(source(page)).toHaveValue(other)
  await expect(dirtyDot(page)).toHaveCount(0)
  expect(mock.bodies).toHaveLength(2)

  // Back on the first tab: its first step stayed, the checked one never landed, and its thread is its own.
  await tabs.filter({ hasText: 'Untitled' }).filter({ has: page.locator('.dirty-dot') }).click()
  await expect(source(page)).toHaveValue(INITIAL_MERMAID_TEXT.replace('C[Ship it]', 'C[Release]'))
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped because you switched to another document.')
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Edited 1 line'])
  expect(errors).toEqual([])
})

test('the toggle is in the Mermaid toolbar only while editing', async ({ page }) => {
  await seedBackend(page, {
    files: { '/mock/assist/view.mmd': 'flowchart LR\n  P[Viewed] --> Q[File]' },
    projects: [{ path: '/mock/assist', name: 'Assist', added_at: 1 }],
    projectFiles: {
      '/mock/assist': [{ path: '/mock/assist/view.mmd', kind: 'mermaid', name: 'view.mmd', relative_path: 'view.mmd', updated_at: 1 }],
    },
  })
  await start(page)
  await openProjectFile(page, 'Assist', '/mock/assist/view.mmd')
  await expect(toolbar(page).getByRole('button', { name: 'Viewing' })).toBeVisible()
  await expect(toolbar(page)).toHaveAttribute('aria-label', 'Mermaid editor')
  await expect(toggle(page)).toHaveCount(0)
  await expect(panel(page)).toHaveCount(0)

  await enterEditMode(page)
  await expect(toggle(page)).toBeVisible()
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false')
  await openPanel(page)
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true')

  // Viewing hides both; editing again brings the panel back, as it was left open.
  await toolbar(page).getByRole('button', { name: 'Editing' }).click()
  await expect(toggle(page)).toHaveCount(0)
  await expect(panel(page)).toHaveCount(0)
  await toolbar(page).getByRole('button', { name: 'Viewing' }).click()
  await expect(panel(page)).toBeVisible()
  await toggle(page).click()
  await expect(panel(page)).toHaveCount(0)
})

test('a frontmatter title the model writes becomes the toolbar title', async ({ page }) => {
  await start(page)
  const titled = `---\ntitle: Expired session sign-in\n---\n${SEQUENCE}`
  await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1', SEQUENCE)])),
    ok(finalStep('Wrote it.')),
    ok(toolStep([edit('call_2', 'sequenceDiagram', '---\ntitle: Expired session sign-in\n---\nsequenceDiagram')])),
    ok(finalStep('Added the title.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)
  await expect(page.getByTestId('mermaid-subtitle')).toHaveCount(0)

  await ask(page, 'Give it the title "Expired session sign-in"')
  await waitForIdle(page)
  await expect(source(page)).toHaveValue(titled)
  await expect(page.getByTestId('mermaid-subtitle')).toHaveText('Expired session sign-in')
  await expect(preview(page)).toContainText('Expired session sign-in')
})

test('an Excalidraw tab still gets its own prompt and tools after a Mermaid tab used the assistant', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [
    ok(toolStep([replaceWith('call_1', SEQUENCE)])),
    ok(finalStep('Wrote it.')),
    ok(toolStep([{ id: 'call_2', name: 'add_node', input: { id: 'home', label: 'Home', shape: 'rectangle' } }])),
    ok(finalStep('Added a home page.')),
  ])
  await openMermaidTab(page)
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)

  await workspaceTab(page, 'Excalidraw').click()
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  await ask(page, 'A home page')
  await waitForIdle(page)

  expect(mock.bodies).toHaveLength(4)
  expect(mock.bodies[0].instructions).toBe(MERMAID_SYSTEM_PROMPT)
  expect(mock.bodies[2].instructions).toBe(DIAGRAM_SYSTEM_PROMPT)
  expect(toolNames(mock.bodies[2])).toEqual(['add_node', 'rename_node', 'connect', 'disconnect', 'remove_node', 'arrange_diagram'])
  expect(userText(mock.bodies[2])).toBe('<diagram>\n{"nodes":[],"connections":[]}\n</diagram>\n\nA home page')
  // Separate conversations, each under its own session id.
  expect(mock.bodies[2].session_id).not.toBe(mock.bodies[0].session_id)
  await expect(thread(page).locator('.assistant-actions li')).toHaveText(['Added “Home”'])
  expect((await readCanvas(page))?.length).toBeGreaterThan(0)

  await workspaceTab(page, 'Mermaid').click()
  await expect(thread(page).locator('.assistant-user')).toHaveText(`You: ${ASK}`)
  await expect(source(page)).toHaveValue(SEQUENCE)
})

/** Where each region of the Mermaid workspace sits, and whether the page scrolls sideways. */
async function layout(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const element = document.querySelector(selector)
      if (!element || (element as HTMLElement).hidden) return null
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
    }
    const visible = '.workspace-panel:not([hidden])'
    return {
      editor: box(`${visible} .mermaid-editor`),
      preview: box(`${visible} .mermaid-preview`),
      toolbar: box(`${visible} .toolbar`),
      /** The right edge of the furthest toolbar button, which can spill out of its row. */
      actionsRight: Math.max(...[...document.querySelectorAll(`${visible} .toolbar-actions > *`)].map((item) => item.getBoundingClientRect().right)),
      panel: box('.assistant-panel'),
      input: box('.assistant-input'),
      scrollsSideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }
  })
}

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number }
const overlaps = (a: Box, b: Box) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1

for (const size of [
  { name: 'default', width: 1280, height: 820, sidebar: null },
  { name: 'wide-sidebar', width: 1280, height: 820, sidebar: 420 },
  { name: 'narrow', width: 900, height: 820, sidebar: null },
]) {
  test(`the docked panel leaves the editor and preview usable at ${size.width}×${size.height}${size.sidebar ? ` beside a ${size.sidebar}px sidebar` : ''}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height })
    if (size.sidebar) {
      await page.addInitScript((width) => window.localStorage.setItem('excalibur.sidebar.width', String(width)), size.sidebar)
    }
    await start(page)
    await routeOpenRouter(page, [ok(toolStep([replaceWith('call_1', SEQUENCE)])), ok(finalStep('Wrote a sequence diagram.'))])
    await openMermaidTab(page)
    await openPanel(page)
    await ask(page, ASK)
    await waitForIdle(page)
    await page.mouse.move(0, 0)

    for (const code of ['shown', 'hidden'] as const) {
      if (code === 'hidden') {
        await toolbar(page).getByRole('button', { name: 'Hide code' }).click()
        await expect(source(page)).toBeHidden()
      }
      await page.waitForTimeout(300)
      await page.screenshot({ path: `${SHOTS}/window-${size.name}-code-${code}.png`, fullPage: true })
      const regions = await layout(page)
      expect(regions.scrollsSideways).toBe(false)
      const panelBox = regions.panel!
      const previewBox = regions.preview!
      expect(previewBox.width).toBeGreaterThanOrEqual(240)
      expect(previewBox.height).toBeGreaterThanOrEqual(200)
      expect(overlaps(panelBox, previewBox)).toBe(false)
      expect(overlaps(panelBox, regions.toolbar!)).toBe(false)
      expect(regions.actionsRight).toBeLessThanOrEqual(regions.toolbar!.right + 1)
      expect(panelBox.width).toBeGreaterThanOrEqual(300)
      expect(regions.input!.height).toBeGreaterThan(40)
      if (code === 'shown') {
        const editorBox = regions.editor!
        expect(editorBox.width).toBeGreaterThanOrEqual(200)
        expect(editorBox.height).toBeGreaterThanOrEqual(150)
        expect(overlaps(panelBox, editorBox)).toBe(false)
        expect(overlaps(editorBox, previewBox)).toBe(false)
      } else {
        expect(regions.editor).toBeNull()
      }
    }
    await toolbar(page).getByRole('button', { name: 'Show code' }).click()
  })
}

test('a Mermaid node click while the assistant shows leaves the docked slot to the assistant', async ({ page }) => {
  await seedBackend(page, {
    files: { '/mock/assist/view.mmd': 'flowchart LR\n  P[Viewed] --> Q[File]' },
    projects: [{ path: '/mock/assist', name: 'Assist', added_at: 1 }],
    projectFiles: {
      '/mock/assist': [{ path: '/mock/assist/view.mmd', kind: 'mermaid', name: 'view.mmd', relative_path: 'view.mmd', updated_at: 1 }],
    },
  })
  await start(page)
  await openProjectFile(page, 'Assist', '/mock/assist/view.mmd')
  await enterEditMode(page)
  await openPanel(page)
  await preview(page).getByText('Viewed').click()
  await page.waitForTimeout(300)
  await expect(panel(page)).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'References' })).toHaveCount(0)
  // The pick waits behind the assistant and shows once it closes.
  await panel(page).getByRole('button', { name: 'Close assistant' }).click()
  await expect(page.getByRole('complementary', { name: 'References' })).toBeVisible()
})

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await page.screenshot({ path: `${SHOTS}/failed-${testInfo.title.replace(/\W+/g, '-').slice(0, 60)}.png` }).catch(() => {})
  }
})
