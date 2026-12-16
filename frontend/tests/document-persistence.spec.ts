import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { enterEditMode, getMockState, installTauriMock, openProjectFile, seedBackend, setDocumentName } from './support'

const drawing = readFileSync(new URL('./fixtures/symbol-walk-sketch.excalidraw', import.meta.url), 'utf8')
const source = 'flowchart TD\n  A[Original] --> B[Saved]'
const edited = 'flowchart LR\n  X[Newer] --> Y[Unsaved]'
const project = { path: '/mock/saves', name: 'Saves', added_at: 1 }

async function holdCommand(page: Page, cmd: string) {
  await page.evaluate((command) => window.__PLAYWRIGHT_HOLD_COMMAND__?.(command), cmd)
  return {
    started: () => expect.poll(async () => (await getMockState(page)).invocations.filter((call) => call.cmd === cmd).length).toBeGreaterThan(0),
    release: (error?: string) => page.evaluate((message) => window.__PLAYWRIGHT_RELEASE_COMMAND__?.(message), error),
  }
}

async function editContents(page: Page, kind: 'mermaid' | 'excalidraw') {
  if (kind === 'mermaid') {
    await page.getByRole('textbox', { name: 'Mermaid source' }).fill(edited)
  } else {
    await page.locator('.canvas-frame canvas.interactive').click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Backspace')
  }
  await expect(page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).locator('.dirty-dot')).toHaveCount(1)
}

for (const kind of ['mermaid', 'excalidraw'] as const) {
  const ext = kind === 'mermaid' ? 'mmd' : 'excalidraw'
  const one = `/mock/saves/one.${ext}`
  const two = `/mock/saves/two.${ext}`
  const contents = kind === 'mermaid' ? source : drawing
  const pathView = (page: Page) => page.getByTestId(`${kind}-path`)
  const save = (page: Page) => page.locator('.workspace-panel:not([hidden])').getByRole('button', { name: 'Save', exact: true })

  test.describe(`${kind} file operations`, () => {
    test.beforeEach(async ({ page }) => {
      await installTauriMock(page)
      await seedBackend(page, {
        files: { [one]: contents, [two]: contents },
        projects: [project],
        projectFiles: { [project.path]: [one, two].map((path, index) => ({
          kind, path, name: path.split('/').at(-1), relative_path: path.split('/').at(-1), updated_at: index + 1,
        })) },
      })
      await page.goto('/')
      await openProjectFile(page, project.name, one)
      await enterEditMode(page)
    })

    test('a background save error stays on the correct tab until a successful retry', async ({ page }) => {
      await editContents(page, kind)
      const held = await holdCommand(page, `save_${kind}_file`)
      await save(page).click()
      await held.started()
      await openProjectFile(page, project.name, two)
      await held.release('Disk full')
      await expect(page.locator('.document-tab [title="Disk full"]')).toBeVisible()
      await expect(page.getByRole('alert')).toHaveCount(0)
      await page.getByRole('tab', { name: /^one/ }).click()
      await expect(page.getByRole('alert')).toContainText('Disk full')
      await save(page).click()
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect.poll(async () => (await getMockState(page)).savedFiles[one]).toBeTruthy()
    })

    test('recovery refuses to overwrite an external edit and supports saving a copy', async ({ page }) => {
      await editContents(page, kind)
      await page.addInitScript((file) => {
        document.addEventListener('DOMContentLoaded', () => {
          window.__PLAYWRIGHT_TAURI_SEED__!.files![file] = 'external change'
        })
      }, one)
      await page.reload()
      await expect(pathView(page)).toHaveAttribute('data-path', one)
      await save(page).click()
      await expect(page.getByRole('alert')).toContainText('disk version')
      expect((await getMockState(page)).savedFiles[one]).toBeUndefined()
      await page.getByRole('button', { name: 'Save a copy' }).click()
      const copy = `/mock/one copy.${ext}`
      await expect(pathView(page)).toHaveAttribute('data-path', copy)
      const files = (await getMockState(page)).savedFiles
      expect(files[one]).toBeUndefined()
      if (kind === 'mermaid') expect(files[copy]).toBe(edited)
      else expect(JSON.parse(files[copy]).elements).toEqual([])
    })

    test('a delayed save stays with its original tab', async ({ page }) => {
      await editContents(page, kind)
      const held = await holdCommand(page, `save_${kind}_file`)
      await save(page).click()
      await held.started()
      await openProjectFile(page, project.name, two)
      await held.release()
      await expect.poll(async () => (await getMockState(page)).savedFiles[one]).toBeTruthy()
      await expect(pathView(page)).toHaveAttribute('data-path', two)
      await expect(page.getByRole('tab', { name: 'two', exact: true })).toHaveAttribute('title', two)
      await page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).click()
      await expect(pathView(page)).toHaveAttribute('data-path', one)
      await expect(page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).locator('.dirty-dot')).toHaveCount(0)
      await page.getByRole('button', { name: 'Close one', exact: true }).click()
      await openProjectFile(page, project.name, one)
      if (kind === 'mermaid') {
        await enterEditMode(page)
        await expect(page.getByRole('textbox', { name: 'Mermaid source' })).toHaveValue(edited)
      } else {
        const saved = JSON.parse((await getMockState(page)).savedFiles[one])
        expect(saved.elements.filter((element: { isDeleted?: boolean }) => !element.isDeleted)).toHaveLength(0)
      }
      expect((await getMockState(page)).savedFiles[two]).toBeUndefined()
    })

    test('edits made during a save remain unsaved until the next save', async ({ page }) => {
      const held = await holdCommand(page, `save_${kind}_file`)
      await save(page).click()
      await held.started()
      await editContents(page, kind)
      await held.release()
      await expect(page.getByText(`Saved one.${ext}. Newer changes remain unsaved.`, { exact: true })).toBeVisible()
      await expect(page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).locator('.dirty-dot')).toHaveCount(1)
      await save(page).click()
      await expect(page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).locator('.dirty-dot')).toHaveCount(0)
      const saved = (await getMockState(page)).savedFiles[one]
      if (kind === 'mermaid') expect(saved).toBe(edited)
      else expect(JSON.parse(saved).elements.filter((element: { isDeleted?: boolean }) => !element.isDeleted)).toHaveLength(0)
    })

    test('repeated saves write revisions in request order', async ({ page }) => {
      await page.evaluate((command) => {
        const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__
        const invoke = internals.invoke
        let first = true
        internals.invoke = async (cmd, args) => {
          if (cmd === command && first) {
            first = false
            await new Promise<void>(resolve => { window.__PLAYWRIGHT_RELEASE_COMMAND__ = () => resolve() })
          }
          return invoke(cmd, args)
        }
      }, `save_${kind}_file`)
      await save(page).click()
      await expect.poll(() => page.evaluate(() => Boolean(window.__PLAYWRIGHT_RELEASE_COMMAND__))).toBe(true)
      await editContents(page, kind)
      await save(page).click()
      const completedWhileFirstPending = (await getMockState(page)).invocations.filter(call => call.cmd === `save_${kind}_file`).length
      await page.evaluate(() => window.__PLAYWRIGHT_RELEASE_COMMAND__?.())
      await expect.poll(async () => (await getMockState(page)).invocations.filter(call => call.cmd === `save_${kind}_file`).length).toBe(2)
      expect(completedWhileFirstPending).toBe(0)
      await expect(page.getByRole('tab', { name: 'one', exact: true }).locator('.dirty-dot')).toHaveCount(0)
      const saved = (await getMockState(page)).savedFiles[one]
      if (kind === 'mermaid') expect(saved).toBe(edited)
      else expect(JSON.parse(saved).elements.filter((element: { isDeleted?: boolean }) => !element.isDeleted)).toHaveLength(0)
    })

    test('a queued save proceeds after the preceding write fails', async ({ page }) => {
      const held = await holdCommand(page, `save_${kind}_file`)
      await save(page).click()
      await held.started()
      await editContents(page, kind)
      await save(page).click()
      await held.release('Disk is full')
      await expect.poll(async () => (await getMockState(page)).savedFiles[one]).toBeTruthy()
      await expect(page.getByRole('tab', { name: 'one', exact: true }).locator('.dirty-dot')).toHaveCount(0)
      const saved = (await getMockState(page)).savedFiles[one]
      if (kind === 'mermaid') expect(saved).toBe(edited)
      else expect(JSON.parse(saved).elements).toHaveLength(0)
    })

    if (kind === 'mermaid') {
      test('a queued first save reuses the chosen path instead of opening another save dialog', async ({ page }) => {
        await page.getByRole('button', { name: 'Close one', exact: true }).click()
        await setDocumentName(page, 'Mermaid', 'fresh')
        await page.evaluate(() => {
          const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: { request?: { path: string | null } }) => Promise<unknown> } }).__TAURI_INTERNALS__
          const invoke = internals.invoke
          internals.invoke = (cmd, args) => {
            if (cmd === 'save_mermaid_file') window.__PLAYWRIGHT_TAURI_MOCK__!.invocations.push({ cmd: 'test_save_path', args: { path: args.request!.path } })
            return invoke(cmd, args)
          }
        })
        const held = await holdCommand(page, 'save_mermaid_file')
        await save(page).click()
        await held.started()
        await page.getByRole('textbox', { name: 'Mermaid source' }).fill(edited)
        await save(page).click()
        await held.release()
        await expect.poll(async () => (await getMockState(page)).savedFiles['/mock/fresh.mmd']).toBe(edited)
        const paths = (await getMockState(page)).invocations.filter(call => call.cmd === 'test_save_path').map(call => call.args.path)
        expect(paths).toEqual([null, '/mock/fresh.mmd'])
      })
    }

    test('a delayed rename stays with its original tab', async ({ page }) => {
      const held = await holdCommand(page, 'rename_file')
      const label = `${kind === 'mermaid' ? 'Mermaid' : 'Excalidraw'} document name`
      await page.getByRole('button', { name: label }).click()
      const input = page.getByRole('textbox', { name: label })
      await input.fill('renamed')
      await input.press('Enter')
      await held.started()
      await openProjectFile(page, project.name, two)
      await held.release()
      const renamed = `/mock/saves/renamed.${ext}`
      await expect.poll(async () => (await getMockState(page)).savedFiles[renamed]).toBe(contents)
      await expect(pathView(page)).toHaveAttribute('data-path', two)
      await expect(page.getByRole('tab', { name: 'renamed', exact: true })).toHaveAttribute('title', renamed)
      await page.getByRole('tab', { name: 'renamed', exact: true }).click()
      await expect(pathView(page)).toHaveAttribute('data-path', renamed)
    })

    test('a failed save preserves the edited contents for retry', async ({ page }) => {
      await editContents(page, kind)
      const held = await holdCommand(page, `save_${kind}_file`)
      await save(page).click()
      await held.started()
      await held.release('Disk is full')
      await expect(page.getByText('Disk is full', { exact: true })).toBeVisible()
      await expect(page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).locator('.dirty-dot')).toHaveCount(1)
      expect((await getMockState(page)).savedFiles[one]).toBeUndefined()
      await save(page).click()
      await expect(page.getByRole('tab', { name: 'one', exact: true }).locator('.dirty-dot')).toHaveCount(0)
      const saved = (await getMockState(page)).savedFiles[one]
      if (kind === 'mermaid') expect(saved).toBe(edited)
      else expect(JSON.parse(saved).elements).toHaveLength(0)
    })

    if (kind === 'excalidraw') {
      test('deleting every shape immediately after opening survives tab switches', async ({ page }) => {
        await editContents(page, kind)
        await openProjectFile(page, project.name, two)
        await page.getByRole('tab', { name: /^one(?: Unsaved changes)?$/ }).click()
        await save(page).click()
        await expect.poll(async () => (await getMockState(page)).savedFiles[one]).toBeTruthy()
        expect(JSON.parse((await getMockState(page)).savedFiles[one]).elements).toHaveLength(0)
      })
    }
  })
}

test('only the changed draft is rewritten, including on immediate reload', async ({ page }) => {
  await installTauriMock(page)
  await page.addInitScript(() => {
    if (!sessionStorage.seeded) {
      sessionStorage.seeded = 'yes'
      localStorage.setItem('excalibur.recoveryDocuments', JSON.stringify(['small','large'].map(name => ({
        kind: 'mermaid', name, mermaid: { persistedText: '', viewport: null,
          history: { text: 'flowchart TD\n A-->B\n%% ' + 'x'.repeat(name === 'small' ? 1 : 1000000), past: [], future: [] } },
      }))))
    }
  })
  await page.goto('/')
  await page.getByRole('tab', { name: /^small/ }).click()
  await page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('excalibur.recoveryDocuments')) sessionStorage.writes = String(Math.max(value.length, Number(sessionStorage.writes ?? 0)))
      return original.call(this, key, value)
    }
  })
  const input = page.getByRole('textbox', { name: 'Mermaid source' })
  await input.fill(edited)
  await expect.poll(() => page.evaluate(() => Number(sessionStorage.writes))).toBeLessThan(2000)
  await input.fill(source)
  await page.reload()
  await page.getByRole('tab', { name: /^small/ }).click()
  await expect(input).toHaveValue(source)
  await expect(page.getByRole('tab', { name: /^large/ })).toHaveCount(1)
})

test('a legacy recovery baseline allows saving only when the original file still matches', async ({ page }) => {
  await installTauriMock(page)
  const path = '/mock/old.mmd'
  await seedBackend(page, { files: { [path]: source } })
  await page.addInitScript(({ path, source, edited }) => {
    localStorage.setItem('excalibur.recoveryDocuments', JSON.stringify([{
      kind: 'mermaid', name: 'old', path, mermaid: { persistedText: source, viewport: null,
        history: { text: edited, past: [], future: [] } },
    }]))
  }, { path, source, edited })
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Mermaid source' })).toHaveValue(edited)
  await page.keyboard.press('Control+s')
  await expect.poll(async () => (await getMockState(page)).savedFiles[path]).toBe(edited)
  await expect(page.locator('.dirty-dot')).toHaveCount(0)
  expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('excalibur.recoveryDocuments')))).toEqual([])
})

test('an untouched foreign drawing stays clean after view changes, then detects a real edit', async ({ page }) => {
  await installTauriMock(page)
  const path = '/mock/saves/foreign.excalidraw'
  const contents = JSON.stringify({ ...JSON.parse(drawing), source: 'https://example.org' })
  await seedBackend(page, {
    files: { [path]: contents }, projects: [project],
    projectFiles: { [project.path]: [{ path, name: 'foreign.excalidraw', relative_path: 'foreign.excalidraw', kind: 'excalidraw' }] },
  })
  await page.goto('/')
  await openProjectFile(page, project.name, path)
  await page.getByRole('button', { name: 'Fit to window' }).click()
  await enterEditMode(page)
  const canvas = page.locator('.canvas-frame canvas.interactive')
  await canvas.click({ position: { x: 10, y: 10 } })
  await page.keyboard.press('Control+a')
  await expect(page.locator('.document-tab .dirty-dot')).toHaveCount(0)
  await page.keyboard.press('Backspace')
  const dirty = page.locator('.document-tab .dirty-dot')
  await expect(dirty).toBeVisible()
  const canvasFrame = page.locator('.canvas-frame')
  await canvasFrame.getByRole('button', { name: 'Undo' }).click()
  await expect(dirty).toHaveCount(0)
  await canvasFrame.getByRole('button', { name: 'Redo' }).click()
  await expect(dirty).toBeVisible()
})

test('a delayed startup response respects a user-selected document', async ({ page }) => {
  await installTauriMock(page)
  const path = '/mock/saves/one.mmd'
  await seedBackend(page, {
    files: { [path]: source }, projects: [project],
    projectFiles: { [project.path]: [{ path, name: 'one.mmd', relative_path: 'one.mmd', kind: 'mermaid' }] },
  })
  await page.addInitScript(() => document.addEventListener('readystatechange', () => {
    window.__PLAYWRIGHT_HOLD_COMMAND__!('take_pending_file')
  }, { once: true }))
  await page.goto('/')
  await expect.poll(async () => (await getMockState(page)).invocations.some(i => i.cmd === 'take_pending_file')).toBeTruthy()
  await openProjectFile(page, project.name, path)
  await expect(page.getByRole('tab', { name: 'one' })).toHaveAttribute('aria-selected', 'true')
  await page.evaluate(() => window.__PLAYWRIGHT_RELEASE_COMMAND__!())
  await expect.poll(() => page.evaluate(() => localStorage.getItem('excalibur.openDocuments'))).toContain(path)
  await expect(page.getByRole('tab', { name: 'one' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.document-tab')).toHaveCount(1)
})

test('default grid settings and previously deleted shapes do not count as edits', async ({ page }) => {
  await installTauriMock(page)
  const files = {
    '/mock/saves/blank.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} }),
    '/mock/saves/hand.excalidraw': readFileSync(new URL('./fixtures/assistant-hand-drawn.excalidraw', import.meta.url), 'utf8'),
  }
  await seedBackend(page, {
    files, projects: [project],
    projectFiles: { [project.path]: Object.keys(files).map(path => ({
      path, kind: 'excalidraw', name: path.split('/').at(-1), relative_path: path.split('/').at(-1),
    })) },
  })
  await page.goto('/')
  for (const path of Object.keys(files)) {
    await openProjectFile(page, project.name, path)
    await enterEditMode(page)
    await page.locator('.canvas-frame canvas.interactive').click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('Control+a')
    await expect(page.locator('.document-tab .dirty-dot')).toHaveCount(0)
  }
  await page.getByRole('tab', { name: 'blank', exact: true }).click()
  await expect(page.locator('.document-tab .dirty-dot')).toHaveCount(0)
})

test('a damaged draft does not block recovery, editing or discarding a valid draft', async ({ page }) => {
  await installTauriMock(page)
  await page.addInitScript(({ source, edited }) => {
    localStorage.setItem('excalibur.recoveryDocuments.bad', '{broken')
    localStorage.setItem('excalibur.recoveryDocuments.good', JSON.stringify({
      kind: 'mermaid', name: 'valid', mermaid: { history: { text: edited, past: [], future: [] }, persistedText: source, viewport: null },
    }))
  }, { source, edited })
  await page.goto('/')
  const input = page.getByRole('textbox', { name: 'Mermaid source' })
  await expect(input).toHaveValue(edited)
  await expect(page.getByRole('alert')).toContainText('Some recovery records could not be read')
  await input.fill(edited + ' --> Z')
  const record = () => page.evaluate(() => localStorage.getItem('excalibur.recoveryDocuments.good'))
  await expect.poll(record).toContain(' --> Z')
  await page.evaluate(() => window.__PLAYWRIGHT_SET_CONFIRM_RESULT__?.(true))
  await page.evaluate(() => window.__PLAYWRIGHT_EMIT_TAURI_EVENT__?.('tauri://close-requested'))
  await expect.poll(record).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('excalibur.recoveryDocuments.bad'))).toBe('{broken')
})

test('drawing comparisons detect edits even when geometry totals match', async ({ page }) => {
  await installTauriMock(page)
  await page.goto('/')
  const results = await page.evaluate(async contents => {
    const { drawingDirty, trackSceneGeometry } = await import('/src/lib/documentSession.ts')
    const persistedScene = { contents, hasContent: true }
    const data = JSON.parse(contents)
    function changed() {
      const scene = { contents: JSON.stringify(data), hasContent: true }
      trackSceneGeometry(scene, data.elements)
      return drawingDirty({ scene, persistedScene, viewport: null, saveDirectory: null })
    }
    data.elements[0].version++
    const metadata = changed()
    data.elements[0].strokeColor = '#ffee33'
    const color = changed()
    data.elements = JSON.parse(contents).elements.reverse()
    const stacking = changed()
    data.elements = JSON.parse(contents).elements
    data.elements[0].x += 10
    data.elements[1].x -= 10
    return { metadata, color, stacking, moved: changed() }
  }, drawing)
  expect(results).toEqual({ metadata: false, color: true, stacking: true, moved: true })
})
