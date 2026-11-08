import { expect, test, type Page } from '@playwright/test'
import { enterEditMode, getMockState, installTauriMock, openProjectFile, seedBackend } from './support'

const root = '/mock/preview'
const original = 'flowchart TD\n A[Original preview] --> B'
const pending = 'flowchart TD\n X[Pending revision] --> Y'

declare global {
  interface Window {
    __PREVIEW_RELEASE__?: () => void
    __PREVIEW_PENDING__?: boolean
    __PREVIEW_COMPLETED__?: boolean
  }
}

async function holdRender(page: Page, text: string) {
  await page.evaluate(async (heldSource) => {
    const modulePath = '/node_modules/.vite/deps/mermaid.js'
    const { default: mermaid } = await import(modulePath)
    const render = mermaid.render.bind(mermaid)
    mermaid.render = async (...args: [string, string]) => {
      if (args[1] === heldSource) {
        window.__PREVIEW_PENDING__ = true
        await new Promise<void>(resolve => { window.__PREVIEW_RELEASE__ = resolve })
      }
      const result = await render(...args)
      if (args[1] === heldSource) window.__PREVIEW_COMPLETED__ = true
      return result
    }
  }, text)
}

test.beforeEach(async ({ page }) => {
  await installTauriMock(page)
  await seedBackend(page, {
    files: { [`${root}/one.mmd`]: original, [`${root}/two.mmd`]: 'flowchart TD\n P[Second document] --> Q' },
    projects: [{ path: root, name: 'Preview', added_at: 1 }],
    projectFiles: { [root]: ['one', 'two'].map(name => ({
      path: `${root}/${name}.mmd`, kind: 'mermaid', name: `${name}.mmd`, relative_path: `${name}.mmd`, updated_at: 1,
    })) },
  })
  await page.goto('/')
  await openProjectFile(page, 'Preview', `${root}/one.mmd`)
  await enterEditMode(page)
  await expect(page.locator('.diagram')).toContainText('Original preview')
})

test('export waits for the exact source revision and exports the fresh render', async ({ page }) => {
  const exportPng = page.getByRole('button', { name: 'Export PNG', exact: true })
  await exportPng.click()
  await expect.poll(async () => (await getMockState(page)).savedPngs.length).toBe(1)
  await holdRender(page, pending)
  await page.getByRole('textbox', { name: 'Mermaid source' }).fill(pending)
  await page.waitForFunction(() => window.__PREVIEW_PENDING__)
  await expect(exportPng).toBeDisabled()
  await expect(page.locator('.mermaid-preview')).toHaveAttribute('aria-busy', 'true')
  await page.evaluate(() => window.__PREVIEW_RELEASE__?.())
  await expect(page.locator('.diagram')).toContainText('Pending revision')
  await expect(exportPng).toBeEnabled()
  await exportPng.click()
  await expect.poll(async () => (await getMockState(page)).savedPngs.length).toBe(2)
  const images = (await getMockState(page)).savedPngs
  expect(images[1].digest).not.toBe(images[0].digest)
})

test('an obsolete render cannot replace the preview after switching documents', async ({ page }) => {
  await holdRender(page, pending)
  await page.getByRole('textbox', { name: 'Mermaid source' }).fill(pending)
  await page.waitForFunction(() => window.__PREVIEW_PENDING__)
  await openProjectFile(page, 'Preview', `${root}/two.mmd`)
  await expect(page.locator('.diagram')).toContainText('Second document')
  await page.evaluate(() => window.__PREVIEW_RELEASE__?.())
  await page.waitForFunction(() => window.__PREVIEW_COMPLETED__)
  await expect(page.locator('.diagram')).toContainText('Second document')
  await expect(page.locator('.diagram')).not.toContainText('Pending revision')
  await page.getByRole('button', { name: 'Export PNG', exact: true }).click()
  await expect.poll(async () => (await getMockState(page)).savedPngs.length).toBe(1)
  expect((await getMockState(page)).savedPngs[0].name).toBe('two.png')
})

test('syntax failure and empty source block export, and valid edits recover', async ({ page }) => {
  const source = page.getByRole('textbox', { name: 'Mermaid source' })
  const exportPng = page.getByRole('button', { name: 'Export PNG', exact: true })
  await source.fill('this is not a diagram')
  await expect(page.locator('.mermaid-preview .error')).toBeVisible()
  await expect(exportPng).toBeDisabled()
  await source.fill('')
  await expect(page.locator('.diagram svg')).toHaveCount(0)
  await expect(page.locator('.mermaid-preview .error')).toHaveCount(0)
  await expect(exportPng).toBeDisabled()
  await source.fill(original)
  await expect(page.locator('.diagram')).toContainText('Original preview')
  await expect(exportPng).toBeEnabled()
})
