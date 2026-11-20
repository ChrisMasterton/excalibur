import { expect, test, type Locator, type Page } from '@playwright/test'
import { getMockState, installTauriMock } from './support'

const KEY = 'sk-test-settings-0123456789-SECRET'

test.beforeEach(async ({ page }) => {
  await installTauriMock(page)
  await page.goto('/')
})

async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  return dialog
}

/** The key input and the row around it, which holds its status and buttons. */
function findKeyField(page: Page, dialog: Locator) {
  // `has` is resolved inside each row, so the inner locator must not start from the dialog.
  const input = page.getByLabel('OpenRouter API key', { exact: true })
  return { input: dialog.getByLabel('OpenRouter API key', { exact: true }), row: dialog.locator('.settings-field').filter({ has: input }) }
}

/** The key must not be anywhere a screen reader, a stray `innerHTML` or a field value could show it. */
async function expectKeyNotInPage(page: Page) {
  const leaked = await page.evaluate((key) => {
    const values = Array.from(document.querySelectorAll('input, textarea')).map((element) => (element as HTMLInputElement).value)
    return document.documentElement.outerHTML.includes(key) || values.some((value) => value.includes(key))
  }, KEY)
  expect(leaked).toBe(false)
}

test('edits the model id, with suggestions', async ({ page }) => {
  const dialog = await openSettings(page)
  // A text field with a suggestion list is a combobox.
  const model = dialog.getByRole('combobox', { name: 'Assistant model' })
  await expect(model).toHaveValue('openai/gpt-6-luna')
  await expect(dialog).toContainText('Requests go directly from this app to OpenRouter')
  await expect(dialog.getByRole('combobox', { name: 'Assistant provider' })).toHaveCount(0)
  await expect(dialog.getByLabel(/API key/)).toHaveCount(1)
  const listId = await model.getAttribute('list')
  expect(listId).toBeTruthy()
  const suggestions = await page.evaluate(
    (id) => Array.from(document.getElementById(id)?.querySelectorAll('option') ?? []).map((option) => option.value),
    listId!,
  )
  expect(suggestions).toEqual(['openai/gpt-6-luna', 'anthropic/claude-sonnet-5.5'])

  // Typing alone saves nothing; Enter commits the trimmed id.
  await model.fill('  anthropic/claude-sonnet-5.5  ')
  expect((await getMockState(page)).settings.assistantModel).not.toBe('anthropic/claude-sonnet-5.5')
  await model.press('Enter')
  await expect.poll(async () => (await getMockState(page)).settings.assistantModel).toBe('anthropic/claude-sonnet-5.5')
  await expect(model).toHaveValue('anthropic/claude-sonnet-5.5')

  // Blur commits too, and an emptied field falls back to the default.
  await model.fill('openai/gpt-6.1-terra')
  await model.blur()
  await expect.poll(async () => (await getMockState(page)).settings.assistantModel).toBe('openai/gpt-6.1-terra')
  await model.fill('   ')
  await model.blur()
  await expect(model).toHaveValue('openai/gpt-6-luna')
  await expect.poll(async () => (await getMockState(page)).settings.assistantModel).toBe('openai/gpt-6-luna')

  await model.fill('openai/gpt-6.1-terra')
  await model.press('Enter')
  await expect.poll(async () => (await getMockState(page)).settings.assistantModel).toBe('openai/gpt-6.1-terra')
  await dialog.getByRole('button', { name: 'Reset to defaults' }).click()
  await expect(model).toHaveValue('openai/gpt-6-luna')
})

test('saves and removes an API key without ever showing it', async ({ page }) => {
  let dialog = await openSettings(page)
  const { input: keyInput, row: keyField } = findKeyField(page, dialog)
  await expect(keyInput).toHaveAttribute('type', 'password')
  await expect(keyInput).toHaveAttribute('placeholder', 'sk-or-v1-…')
  await expect(keyField.getByRole('status')).toHaveText('Not set')
  await expect(keyField.getByRole('button', { name: 'Remove' })).toBeDisabled()

  await keyInput.fill('   ')
  await expect(keyField.getByRole('button', { name: 'Save' })).toBeDisabled()
  await keyInput.fill(`  ${KEY}  `)
  await keyField.getByRole('button', { name: 'Save' }).click()
  await expect(keyField.getByRole('status')).toHaveText('Saved in the system keychain')
  await expect(keyInput).toHaveValue('')
  await expectKeyNotInPage(page)

  let state = await getMockState(page)
  expect(state.apiKey).toBe(KEY)
  expect(JSON.stringify(state.settings)).not.toContain(KEY)
  expect(JSON.stringify(state.invocations)).not.toContain(KEY)
  expect(state.invocations).toContainEqual({ cmd: 'set_api_key', args: {} })
  await expect(keyInput).toHaveAttribute('placeholder', 'Replace key')

  // Reopening reads presence back from the keychain, still without the key reaching the page.
  await dialog.getByRole('button', { name: 'Done' }).click()
  dialog = await openSettings(page)
  const reopened = findKeyField(page, dialog).row
  await expect(reopened.getByRole('status')).toHaveText('Saved in the system keychain')
  await expectKeyNotInPage(page)

  await reopened.getByRole('button', { name: 'Remove' }).click()
  await expect(reopened.getByRole('status')).toHaveText('Not set')
  state = await getMockState(page)
  expect(state.apiKey).toBeNull()
})

test('a keychain failure is shown on the field', async ({ page }) => {
  await page.evaluate(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__
    const invoke = internals.invoke
    internals.invoke = (cmd, args) => (cmd === 'set_api_key' ? Promise.reject('Keychain is locked') : invoke(cmd, args))
  })
  const dialog = await openSettings(page)
  const { input: keyInput, row: keyField } = findKeyField(page, dialog)
  await keyInput.fill(KEY)
  await keyInput.press('Enter')
  await expect(keyField.getByRole('alert')).toHaveText('Keychain is locked')
  expect((await getMockState(page)).apiKey).toBeNull()
})
