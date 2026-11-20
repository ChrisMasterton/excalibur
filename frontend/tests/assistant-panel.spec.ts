import { expect, test, type Page } from '@playwright/test'
import { errorBody, finalStep, routeOpenRouter, toolStep, type Body, type Reply, type ReplyBody } from './fixtures/assistant-replies'
import { getMockState, installTauriMock } from './support'

/**
 * The assistant panel driven through the real UI against the live canvas:
 * `page.route` stands in for OpenRouter, the mocked keychain supplies the
 * key, and what landed on the canvas is read back from the autosave the app
 * writes from Excalidraw's `onChange`, exactly as for hand-drawn work.
 */

const SHOTS =
  process.env.PANEL_SCREENSHOTS ??
  '/private/tmp/claude-501/-Users-chris-Projects-excalibur/ec191cbf-1dba-45cb-b19d-edde6c52fe2a/scratchpad/panel'
const AUTOSAVE_KEY = 'excalibur.excalidraw.autosave.current'
const ASK = 'I want a landing page that links to a sign-in page, then after sign-in it links to the dashboard home'

/** The text of the last user message in a request. */
function userText(body: Body) {
  const items = body.input as Array<{ type: string; role?: string; content?: unknown }>
  const message = [...items].reverse().find((item) => item.type === 'message' && item.role === 'user')
  return String(message?.content ?? '')
}

const historyLength = (body: Body) => (body.input as unknown[]).length

const ok = (body: unknown): ReplyBody => ({ body })
const fail = (status: number, message: string): ReplyBody => ({ status, body: errorBody(status, message), headers: { 'x-should-retry': 'false' } })

/** The headline request as the model might answer it: the pages first, then the links, then a sentence. */
function headlineReplies(): Reply[] {
  return [
    ok(
      toolStep(
        [
          { id: 'call_1a', name: 'add_node', input: { id: 'landing', label: 'Landing page', shape: 'rectangle' } },
          { id: 'call_1b', name: 'add_node', input: { id: 'sign-in', label: 'Sign-in', shape: 'rectangle' } },
          { id: 'call_1c', name: 'add_node', input: { id: 'dashboard', label: 'Dashboard home', shape: 'rectangle' } },
        ],
        { text: 'I will add the three pages first.' },
      ),
    ),
    ok(
      toolStep([
        { id: 'call_2a', name: 'connect', input: { from: 'landing', to: 'sign-in', label: '' } },
        { id: 'call_2b', name: 'connect', input: { from: 'sign-in', to: 'dashboard', label: 'after sign-in' } },
      ]),
    ),
    ok(finalStep('Added the landing page, sign-in and dashboard home, linked in that order.')),
  ]
}

type SceneElement = {
  id: string
  type: string
  x: number
  y: number
  width: number
  height: number
  index: string
  isDeleted?: boolean
  text?: string
  originalText?: string
  containerId?: string | null
  boundElements?: Array<{ id: string; type: string }> | null
  startBinding?: { elementId: string } | null
  endBinding?: { elementId: string } | null
}

/** The live elements of the drawing the app last autosaved; null when it autosaved nothing. */
async function readCanvas(page: Page) {
  const raw = await page.evaluate((key) => window.localStorage.getItem(key), AUTOSAVE_KEY)
  if (!raw) return null
  const elements = JSON.parse(JSON.parse(raw).contents).elements as SceneElement[]
  return elements.filter((element) => !element.isDeleted)
}

/** Nodes by label, and arrows as "from → to [label]", read through the bindings. */
function describeScene(elements: readonly SceneElement[]) {
  const byId = new Map(elements.map((element) => [element.id, element]))
  const labelOf = (id: string) => elements.find((element) => element.type === 'text' && element.containerId === id)?.originalText ?? ''
  const nodes = elements.filter((element) => ['rectangle', 'ellipse', 'diamond'].includes(element.type))
  const arrows = elements.filter((element) => element.type === 'arrow')
  return {
    nodes: nodes.map((node) => labelOf(node.id)).sort(),
    arrows: arrows
      .map((arrow) => {
        const from = arrow.startBinding ? labelOf(arrow.startBinding.elementId) : '?'
        const to = arrow.endBinding ? labelOf(arrow.endBinding.elementId) : '?'
        const label = labelOf(arrow.id)
        return `${from} → ${to}${label ? ` [${label}]` : ''}`
      })
      .sort(),
    /** Every arrow bound at both ends, and listed in both shapes' `boundElements`. */
    bound: arrows.every((arrow) =>
      [arrow.startBinding?.elementId, arrow.endBinding?.elementId].every(
        (id) => id && byId.get(id)?.boundElements?.some((bound) => bound.id === arrow.id),
      ),
    ),
    /** Fractional indices strictly increase, and every bound label sorts after its container. */
    ordered:
      elements.every((element, index) => index === 0 || elements[index - 1].index < element.index) &&
      elements
        .filter((element) => element.type === 'text' && element.containerId)
        .every((label) => byId.get(label.containerId!)!.index < label.index),
    positions: Object.fromEntries(nodes.map((node) => [labelOf(node.id), { x: node.x, y: node.y }])),
  }
}

async function start(
  page: Page,
  options: { key?: boolean; settings?: Record<string, unknown>; backendLatencyMs?: number } = {},
) {
  await installTauriMock(page)
  await page.addInitScript(
    ({ key, settings, backendLatencyMs }) => {
      const mock = window.__PLAYWRIGHT_TAURI_MOCK__!
      Object.assign(mock.settings, settings)
      if (key) mock.apiKey = 'sk-or-v1-test-0123456789'
      if (backendLatencyMs) {
        // The real backend answers over IPC, some milliseconds after the call; the mock answers in a microtask.
        const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => Promise<unknown> } })
          .__TAURI_INTERNALS__
        const invoke = internals.invoke.bind(internals)
        internals.invoke = async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, backendLatencyMs))
          return invoke(...args)
        }
      }
    },
    { key: options.key ?? true, settings: options.settings ?? {}, backendLatencyMs: options.backendLatencyMs ?? 0 },
  )
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto('/')
  await expect(toolbar(page).getByRole('button', { name: 'Editing' })).toBeVisible()
  return { errors }
}

const documentTabs = (page: Page) => page.getByRole('tablist', { name: 'Open documents' }).getByRole('tab')
const toolbar = (page: Page) => page.locator('.workspace-panel:not([hidden])')
const toggle = (page: Page) => toolbar(page).getByRole('button', { name: 'Assistant', exact: true })
const panel = (page: Page) => page.getByRole('complementary', { name: 'Assistant' })
const input = (page: Page) => panel(page).getByRole('textbox', { name: 'Message the assistant' })
const thread = (page: Page) => panel(page).getByRole('log', { name: 'Conversation' })

async function openPanel(page: Page) {
  await toggle(page).click()
  await expect(panel(page)).toBeVisible()
}

async function ask(page: Page, text: string) {
  await input(page).fill(text)
  await input(page).press('Enter')
}

async function waitForIdle(page: Page) {
  await expect(panel(page).getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(thread(page).getByText('Working…')).toHaveCount(0)
}

test('draws the headline flow on an empty drawing', async ({ page }) => {
  const { errors } = await start(page)
  const mock = await routeOpenRouter(page, headlineReplies())
  await openPanel(page)
  await expect(input(page)).toBeFocused()
  await expect(panel(page).locator('.docked-panel-subtitle')).toHaveText('openai/gpt-6-luna')

  await ask(page, ASK)
  await waitForIdle(page)

  // Three requests: the ask, the results of step one, the results of step two.
  expect(mock.bodies).toHaveLength(3)
  expect(mock.bodies[0].model).toBe('openai/gpt-6-luna')
  expect(userText(mock.bodies[0])).toBe(`<diagram>\n{"nodes":[],"connections":[]}\n</diagram>\n\n${ASK}`)
  const tools = (mock.bodies[0].tools as Array<{ name: string }>).map((tool) => tool.name)
  expect(tools).toEqual(['add_node', 'rename_node', 'connect', 'disconnect', 'remove_node', 'arrange_diagram'])
  // The whole conversation shares one sticky-routing key, so its prompt cache is reused.
  expect(typeof mock.bodies[0].session_id).toBe('string')
  expect(new Set(mock.bodies.map((body) => body.session_id)).size).toBe(1)

  const scene = describeScene((await readCanvas(page))!)
  expect(scene.nodes).toEqual(['Dashboard home', 'Landing page', 'Sign-in'])
  expect(scene.arrows).toEqual(['Landing page → Sign-in', 'Sign-in → Dashboard home [after sign-in]'])
  expect(scene.bound).toBe(true)
  expect(scene.ordered).toBe(true)

  await expect(thread(page).locator('.assistant-user')).toHaveText(`You: ${ASK}`)
  await expect(thread(page).locator('.assistant-actions li')).toHaveText([
    'Added “Landing page”',
    'Added “Sign-in”',
    'Added “Dashboard home”',
    'Linked “Landing page” → “Sign-in”',
    'Linked “Sign-in” → “Dashboard home” (“after sign-in”)',
  ])
  await expect(thread(page).locator('.assistant-reply')).toHaveText([
    'Assistant: I will add the three pages first.',
    'Assistant: Added the landing page, sign-in and dashboard home, linked in that order.',
  ])
  await expect(page.locator('.document-tab.is-active .dirty-dot')).toBeVisible()
  expect(errors).toEqual([])

  // Clear of any button, so no hover state shows; then let the fit animation settle.
  await page.mouse.move(0, 0)
  await page.waitForTimeout(700)
  await panel(page).screenshot({ path: `${SHOTS}/panel-after.png` })
  await page.screenshot({ path: `${SHOTS}/window-after.png` })
})

test('draws on the drawing the app started with when the backend answers at IPC speed', async ({ page }) => {
  await start(page, { backendLatencyMs: 40 })
  const mock = await routeOpenRouter(page, headlineReplies())
  await openPanel(page)

  await ask(page, ASK)
  await waitForIdle(page)

  expect(mock.bodies).toHaveLength(3)
  await expect(thread(page).locator('.assistant-notice')).toHaveCount(0)
  expect(describeScene((await readCanvas(page))!).nodes).toEqual(['Dashboard home', 'Landing page', 'Sign-in'])
  await expect(page.locator('.document-tab.is-active .dirty-dot')).toBeVisible()
})

test('New chat starts a conversation with a new session id', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [ok(finalStep('Which pages should it have?'))])
  await openPanel(page)
  await ask(page, 'Draw a site map')
  await waitForIdle(page)
  await ask(page, 'With three pages')
  await waitForIdle(page)
  expect(mock.bodies).toHaveLength(2)
  expect(typeof mock.bodies[0].session_id).toBe('string')
  expect(mock.bodies[1].session_id).toBe(mock.bodies[0].session_id)

  await panel(page).getByRole('button', { name: 'New chat' }).click()
  await expect(thread(page).locator('.assistant-entry')).toHaveCount(0)
  await ask(page, 'Draw a site map')
  await waitForIdle(page)
  expect(mock.bodies).toHaveLength(3)
  expect(historyLength(mock.bodies[2])).toBe(1)
  expect(typeof mock.bodies[2].session_id).toBe('string')
  expect(mock.bodies[2].session_id).not.toBe(mock.bodies[0].session_id)
})

test('running out of credits says where to fix it, without sending the user to Settings', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [
    fail(402, 'Insufficient credits. Add more using https://openrouter.ai/credits'),
    ok(finalStep('Which pages should it have?')),
  ])
  await openPanel(page)
  await ask(page, 'Draw a site map')
  const error = thread(page).locator('.assistant-error')
  await expect(error).toContainText('Your OpenRouter account or key is out of credits. Add credits on openrouter.ai, then try again.')
  await expect(error.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(error.getByRole('button', { name: 'Open Settings' })).toHaveCount(0)

  await error.getByRole('button', { name: 'Retry' }).click()
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-reply')).toHaveText('Assistant: Which pages should it have?')
  expect(mock.bodies).toHaveLength(2)
  expect(mock.bodies[1]).toEqual(mock.bodies[0])
})

function gate() {
  let release!: (reply: ReplyBody) => void
  const promise = new Promise<ReplyBody>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const undoButton = (page: Page) => page.locator('.canvas-frame').getByRole('button', { name: 'Undo' })
const redoButton = (page: Page) => page.locator('.canvas-frame').getByRole('button', { name: 'Redo' })

/** The box around everything dark the canvas painted, in page pixels, once any scroll animation has settled. */
async function inkBox(page: Page) {
  await page.waitForTimeout(700)
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.canvas-frame canvas.static')!
    const { data, width, height } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
    let left = Infinity
    let top = Infinity
    let right = -Infinity
    let bottom = -Infinity
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const offset = (y * width + x) * 4
        if (data[offset + 3] > 200 && data[offset] < 90 && data[offset + 1] < 90 && data[offset + 2] < 90) {
          left = Math.min(left, x)
          right = Math.max(right, x)
          top = Math.min(top, y)
          bottom = Math.max(bottom, y)
        }
      }
    }
    const rect = canvas.getBoundingClientRect()
    const sx = rect.width / width
    const sy = rect.height / height
    return { left: rect.left + left * sx, right: rect.left + right * sx, top: rect.top + top * sy, bottom: rect.top + bottom * sy, frame: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } }
  })
}

test('a whole turn is one undo step and one redo step', async ({ page }) => {
  await start(page)
  await routeOpenRouter(page, headlineReplies())
  await openPanel(page)
  await expect(undoButton(page)).toBeDisabled()
  await ask(page, ASK)
  await waitForIdle(page)
  expect(describeScene((await readCanvas(page))!).nodes).toHaveLength(3)

  // Two model steps changed the canvas; one undo takes all of it away.
  await undoButton(page).click()
  await expect.poll(() => readCanvas(page)).toBeNull()
  await expect(undoButton(page)).toBeDisabled()
  await expect(page.locator('.document-tab.is-active .dirty-dot')).toHaveCount(0)

  // And one redo brings all of it back, bindings included.
  await redoButton(page).click()
  await expect.poll(async () => describeScene((await readCanvas(page)) ?? []).nodes).toEqual(['Dashboard home', 'Landing page', 'Sign-in'])
  const scene = describeScene((await readCanvas(page))!)
  expect(scene.arrows).toEqual(['Landing page → Sign-in', 'Sign-in → Dashboard home [after sign-in]'])
  expect(scene.bound).toBe(true)
  await expect(redoButton(page)).toBeDisabled()
  await expect(page.locator('.document-tab.is-active .dirty-dot')).toBeVisible()
})

test('a turn stopped or failing after its first step is still one undo step', async ({ page }) => {
  await start(page)
  const held = gate()
  const steps = headlineReplies()
  await routeOpenRouter(page, [steps[0], { hold: held.promise }, steps[0], fail(500, 'Internal Server Error')])
  await openPanel(page)

  await ask(page, ASK)
  await expect(thread(page).getByText('Added “Dashboard home”')).toBeVisible()
  await panel(page).getByRole('button', { name: 'Stop' }).click()
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped. Changes made so far stay on the canvas.')
  await waitForIdle(page)
  expect(describeScene((await readCanvas(page))!).nodes).toHaveLength(3)
  await undoButton(page).click()
  await expect.poll(() => readCanvas(page)).toBeNull()
  await expect(undoButton(page)).toBeDisabled()
  held.release(steps[1] as ReplyBody)

  // A server failure after the first step: the error shows, and its step still undoes in one go.
  await ask(page, ASK)
  await expect(thread(page).locator('.assistant-error')).toContainText('OpenRouter had a problem answering. Try again.')
  await expect(thread(page).locator('.assistant-error').getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(thread(page).locator('.assistant-error').getByRole('button', { name: 'Open Settings' })).toHaveCount(0)
  expect(describeScene((await readCanvas(page))!).nodes).toHaveLength(3)
  await undoButton(page).click()
  await expect.poll(() => readCanvas(page)).toBeNull()
  await expect(undoButton(page)).toBeDisabled()
})

test('a follow-up edits the same drawing without moving what was there, and shows the change', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [
    ...headlineReplies(),
    ok(
      toolStep([
        { id: 'call_3a', name: 'rename_node', input: { id: 'dashboard', label: 'Dashboard' } },
        { id: 'call_3b', name: 'add_node', input: { id: 'settings', label: 'Settings', shape: 'rectangle' } },
        { id: 'call_3c', name: 'connect', input: { from: 'dashboard', to: 'settings', label: '' } },
      ]),
    ),
    ok(finalStep('Renamed the dashboard and added a settings page after it.')),
    ok(toolStep([{ id: 'call_4a', name: 'rename_node', input: { id: 'sign-in', label: 'Log in' } }])),
    ok(finalStep('Renamed sign-in to log in.')),
  ])
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)
  const first = describeScene((await readCanvas(page))!)
  // The canvas was empty, so it is fitted to the new drawing with some air around it.
  const fitted = await inkBox(page)
  expect(fitted.left).toBeGreaterThan(fitted.frame.left + 10)
  expect(fitted.right).toBeLessThan(fitted.frame.right - 10)

  // Scroll the drawing out of sight; the next change is brought back into view.
  const frame = (await page.locator('.canvas-frame').boundingBox())!
  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2)
  await page.mouse.wheel(0, 2500)
  await expect(page.locator('.canvas-frame .scroll-back-to-content')).toBeVisible()

  await ask(page, 'Call the dashboard just Dashboard, and add a settings page after it')
  await waitForIdle(page)
  expect(mock.bodies).toHaveLength(5)
  // The model's own ids still name the nodes it made.
  expect(userText(mock.bodies[3])).toContain('{"id":"dashboard","label":"Dashboard home","shape":"rectangle"}')
  const second = describeScene((await readCanvas(page))!)
  expect(second.nodes).toEqual(['Dashboard', 'Landing page', 'Settings', 'Sign-in'])
  expect(second.arrows).toContain('Dashboard → Settings')
  expect(second.bound).toBe(true)
  expect(second.ordered).toBe(true)
  expect(second.positions['Landing page']).toEqual(first.positions['Landing page'])
  expect(second.positions['Sign-in']).toEqual(first.positions['Sign-in'])
  expect(second.positions.Dashboard).toEqual(first.positions['Dashboard home'])
  await expect(thread(page).locator('.assistant-actions').last().locator('li')).toHaveText([
    'Renamed “Dashboard home” to “Dashboard”',
    'Added “Settings”',
    'Linked “Dashboard” → “Settings”',
  ])
  await expect(page.locator('.canvas-frame .scroll-back-to-content')).toHaveCount(0)

  // A change that is already on screen leaves the view where it is.
  await toolbar(page).getByRole('button', { name: 'Fit to window' }).click()
  const before = await inkBox(page)
  await ask(page, 'Call sign-in "Log in"')
  await waitForIdle(page)
  expect(describeScene((await readCanvas(page))!).nodes).toContain('Log in')
  const after = await inkBox(page)
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    expect(Math.abs(after[side] - before[side])).toBeLessThan(3)
  }
})

test('without a key it points to Settings, and works once one is saved', async ({ page }) => {
  const mock = await routeOpenRouter(page, [ok(finalStep('Which pages should it have?'))])
  await start(page, { key: false })
  await openPanel(page)
  const note = panel(page).locator('.assistant-key-note')
  await expect(note).toContainText('Add an OpenRouter API key in Settings to use the assistant.')

  // Sending without a key sends nothing and keeps the text.
  await ask(page, 'Draw a site map')
  await expect(input(page)).toHaveValue('Draw a site map')
  expect(mock.bodies).toHaveLength(0)
  await expect(thread(page).locator('.assistant-entry')).toHaveCount(0)

  await note.getByRole('button', { name: 'Open Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  const keyInput = dialog.getByLabel('OpenRouter API key', { exact: true })
  await keyInput.fill('sk-test-added-later-0123456789')
  await dialog.locator('.settings-field').filter({ has: page.getByLabel('OpenRouter API key', { exact: true }) }).getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByText('Saved in the system keychain')).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(note).toHaveCount(0)

  await input(page).press('Enter')
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-reply')).toHaveText('Assistant: Which pages should it have?')
  expect(mock.bodies).toHaveLength(1)
})

test('a rejected key shows the error with Retry and Open Settings, and Retry can succeed', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [fail(401, 'User not found.'), ok(finalStep('Which pages should it have?'))])
  await openPanel(page)
  await ask(page, 'Draw a site map')
  const error = thread(page).locator('.assistant-error')
  await expect(error).toContainText('The API key was rejected. Check it in Settings.')
  await expect(input(page)).toHaveValue('')

  await error.getByRole('button', { name: 'Open Settings' }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Done' }).click()

  await error.getByRole('button', { name: 'Retry' }).click()
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-error')).toHaveCount(0)
  await expect(thread(page).locator('.assistant-user')).toHaveText(['You: Draw a site map'])
  await expect(thread(page).locator('.assistant-reply')).toHaveText('Assistant: Which pages should it have?')
  expect(mock.bodies).toHaveLength(2)
  expect(mock.bodies[1]).toEqual(mock.bodies[0])
})

test('Stop ends a held request, and the next message works', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, ['hang', ok(finalStep('Which pages should it have?'))])
  await openPanel(page)
  await ask(page, 'Draw a site map')
  await expect(thread(page).getByText('Working…')).toBeVisible()
  await expect(panel(page).getByRole('button', { name: 'New chat' })).toBeDisabled()
  // Stopped while OpenRouter is answering, not before the request goes out.
  await expect.poll(() => mock.bodies.length).toBe(1)
  await panel(page).getByRole('button', { name: 'Stop' }).click()
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped.')
  await waitForIdle(page)

  await ask(page, 'Draw a site map with three pages')
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-reply')).toHaveText('Assistant: Which pages should it have?')
  expect(mock.bodies).toHaveLength(2)
  // The stopped request left nothing behind in the history.
  expect(historyLength(mock.bodies[1])).toBe(1)
  expect(await readCanvas(page)).toBeNull()
})

test('switching tabs mid-turn interrupts it, applies nothing elsewhere, and each tab keeps its own thread', async ({ page }) => {
  const { errors } = await start(page)
  const held = gate()
  const steps = headlineReplies()
  const mock = await routeOpenRouter(page, [steps[0], { hold: held.promise }])
  await openPanel(page)
  await ask(page, ASK)
  await expect(thread(page).getByText('Added “Dashboard home”')).toBeVisible()
  await expect.poll(() => mock.bodies.length).toBe(2)
  await expect(thread(page).getByText('Working…')).toBeVisible()
  await page.mouse.move(0, 0)
  await panel(page).screenshot({ path: `${SHOTS}/panel-working.png` })

  await toolbar(page).getByRole('button', { name: 'New drawing' }).click()
  const tabs = documentTabs(page)
  await expect(tabs).toHaveCount(2)
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
  // The new tab has a conversation of its own: none yet.
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  await expect(thread(page).locator('.assistant-entry')).toHaveCount(0)
  await waitForIdle(page)

  // The model's next step arrives too late to land anywhere.
  held.release(steps[1] as ReplyBody)
  await page.waitForTimeout(300)
  expect(mock.bodies).toHaveLength(2)
  expect(await readCanvas(page)).toBeNull()

  await tabs.nth(0).click()
  await expect(thread(page).locator('.assistant-user')).toHaveText(`You: ${ASK}`)
  await expect(thread(page).locator('.assistant-notice')).toHaveText('Stopped because you switched to another document.')
  const scene = describeScene((await readCanvas(page))!)
  expect(scene.nodes).toEqual(['Dashboard home', 'Landing page', 'Sign-in'])
  expect(scene.arrows).toEqual([])

  await tabs.nth(1).click()
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  expect(await readCanvas(page)).toBeNull()

  // Closing a tab drops its conversation with it.
  await tabs.nth(0).click()
  await page.evaluate(() => window.__PLAYWRIGHT_SET_CONFIRM_RESULT__?.(true))
  await page.getByRole('button', { name: /^Close Untitled/ }).first().click()
  await expect(tabs).toHaveCount(1)
  await expect(panel(page).locator('.assistant-intro')).toBeVisible()
  expect(errors).toEqual([])
})

test('changing the model in Settings starts a fresh session and says so', async ({ page }) => {
  await start(page)
  const mock = await routeOpenRouter(page, [...headlineReplies(), ok(finalStep('It has three pages.'))])
  await openPanel(page)
  await ask(page, ASK)
  await waitForIdle(page)

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const model = dialog.getByRole('combobox', { name: 'Assistant model' })
  await model.fill('openai/gpt-6.1-terra')
  await model.press('Enter')
  await expect.poll(async () => (await getMockState(page)).settings.assistantModel).toBe('openai/gpt-6.1-terra')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(panel(page).locator('.docked-panel-subtitle')).toHaveText('openai/gpt-6.1-terra')

  await ask(page, 'How many pages are there?')
  await waitForIdle(page)
  await expect(thread(page).locator('.assistant-notice')).toHaveText(
    'Now using openai/gpt-6.1-terra. This is a fresh conversation, so earlier messages are not sent.',
  )
  // The notice comes before the message it applies to.
  await expect(thread(page).locator('.assistant-entry').nth(-3)).toHaveClass(/assistant-notice/)
  expect(mock.bodies).toHaveLength(4)
  expect(mock.bodies[3].model).toBe('openai/gpt-6.1-terra')
  expect(historyLength(mock.bodies[3])).toBe(1)
  // A fresh session routes afresh, under a new session id.
  expect(mock.bodies[3].session_id).not.toBe(mock.bodies[0].session_id)
  // The diagram ids start over with the session.
  expect(userText(mock.bodies[3])).toContain('"id":"n1"')
  expect(userText(mock.bodies[3])).not.toContain('"id":"landing"')
})

test('the assistant is only offered while editing a drawing, and remembers being open', async ({ page }) => {
  await start(page)
  await openPanel(page)
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true')

  await toolbar(page).getByRole('button', { name: 'Editing' }).click()
  await expect(toolbar(page).getByRole('button', { name: 'Viewing' })).toBeVisible()
  await expect(toggle(page)).toHaveCount(0)
  await expect(panel(page)).toHaveCount(0)
  await toolbar(page).getByRole('button', { name: 'Viewing' }).click()
  await expect(panel(page)).toBeVisible()

  await page.getByRole('tab', { name: 'Mermaid', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Mermaid source' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Assistant', exact: true })).toHaveCount(0)
  await expect(panel(page)).toHaveCount(0)
  await page.getByRole('tab', { name: 'Excalidraw', exact: true }).click()
  await expect(panel(page)).toBeVisible()

  await page.reload()
  await expect(panel(page)).toBeVisible()
  await panel(page).getByRole('button', { name: 'Close assistant' }).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false')
  await page.reload()
  await expect(toggle(page)).toBeVisible()
  await expect(panel(page)).toHaveCount(0)
})

test('typing in the panel never reaches canvas or app shortcuts', async ({ page }) => {
  await start(page)
  await openPanel(page)
  await page.mouse.move(0, 0)
  await panel(page).screenshot({ path: `${SHOTS}/panel-empty.png` })
  const selection = page.getByRole('radio', { name: 'Selection' })
  await expect(selection).toBeChecked()

  await input(page).click()
  // Excalidraw binds single letters and digits to tools (r, 2 rectangle; e eraser; t text…).
  await page.keyboard.type('r2 e3 t8 x9 a0 h? 1')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('Delete me')
  await page.keyboard.press('Backspace')
  await expect(input(page)).toHaveValue('r2 e3 t8 x9 a0 h? 1\nDelete m')
  await expect(selection).toBeChecked()
  await expect(page.locator('.HelpDialog')).toHaveCount(0)
  await expect(documentTabs(page)).toHaveCount(1)
  await expect(page.locator('.document-tab.is-active .dirty-dot')).toHaveCount(0)
  expect(await readCanvas(page)).toBeNull()
  // Shift+Enter made a line; nothing was sent.
  await expect(thread(page).locator('.assistant-entry')).toHaveCount(0)
})

test('example requests fill the box', async ({ page }) => {
  await start(page)
  await openPanel(page)
  await panel(page).getByRole('button', { name: /^A checkout flow/ }).click()
  await expect(input(page)).toHaveValue('A checkout flow with a decision for whether payment succeeded')
  await expect(input(page)).toBeFocused()
})
