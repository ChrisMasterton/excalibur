import { expect, type Page } from '@playwright/test'
import { installTauriMock } from '../support'
import { errorBody, type Body, type ReplyBody } from './assistant-replies'

/**
 * Driving the assistant panel through the real UI, shared by the Excalidraw
 * and Mermaid panel specs: start-up with a mocked keychain, the panel's
 * controls, and reading back what was sent to the mocked OpenRouter.
 */

/** The text of the last user message in a request. */
export function userText(body: Body) {
  const items = body.input as Array<{ type: string; role?: string; content?: unknown }>
  const message = [...items].reverse().find((item) => item.type === 'message' && item.role === 'user')
  return String(message?.content ?? '')
}

/** What the request answered each tool call with, by call id. */
export function toolOutputs(body: Body) {
  const items = body.input as Array<{ type: string; call_id?: string; output?: string }>
  return Object.fromEntries(items.filter((item) => item.type === 'function_call_output').map((item) => [item.call_id, item.output]))
}

export const historyLength = (body: Body) => (body.input as unknown[]).length

export const ok = (body: unknown): ReplyBody => ({ body })
export const fail = (status: number, message: string): ReplyBody => ({ status, body: errorBody(status, message), headers: { 'x-should-retry': 'false' } })

/** A reply the test releases when it is ready, so it can act while a request is in flight. */
export function gate() {
  let release!: (reply: ReplyBody) => void
  const promise = new Promise<ReplyBody>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

export async function start(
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

export const documentTabs = (page: Page) => page.getByRole('tablist', { name: 'Open documents' }).getByRole('tab')
export const toolbar = (page: Page) => page.locator('.workspace-panel:not([hidden])')
export const toggle = (page: Page) => toolbar(page).getByRole('button', { name: 'Assistant', exact: true })
export const panel = (page: Page) => page.getByRole('complementary', { name: 'Assistant' })
export const input = (page: Page) => panel(page).getByRole('textbox', { name: 'Message the assistant' })
export const thread = (page: Page) => panel(page).getByRole('log', { name: 'Conversation' })

export async function openPanel(page: Page) {
  await toggle(page).click()
  await expect(panel(page)).toBeVisible()
}

export async function ask(page: Page, text: string) {
  await input(page).fill(text)
  await input(page).press('Enter')
}

export async function waitForIdle(page: Page) {
  await expect(panel(page).getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(thread(page).getByText('Working…')).toHaveCount(0)
}
