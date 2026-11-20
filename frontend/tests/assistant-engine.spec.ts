import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { enterEditMode, installTauriMock, openProjectFile, seedBackend } from './support'

/**
 * The diagram engine behind the assistant panel, driven the way the turn loop
 * drives it: tool calls in, element arrays out. It needs real Excalidraw
 * fonts to measure labels, so it runs in the browser through a small harness
 * module (`fixtures/assistant-engine-harness.ts`) loaded from the dev server.
 */

type Harness = typeof import('./fixtures/assistant-engine-harness')
declare global {
  interface Window {
    harness: Harness
  }
}

const HAND_DRAWN = readFileSync(new URL('./fixtures/assistant-hand-drawn.excalidraw', import.meta.url), 'utf8')
const SKETCH = readFileSync(new URL('./fixtures/symbol-walk-sketch.excalidraw', import.meta.url), 'utf8')
const SHOTS =
  process.env.ENGINE_SCREENSHOTS ??
  '/private/tmp/claude-501/-Users-chris-Projects-excalibur/ec191cbf-1dba-45cb-b19d-edde6c52fe2a/scratchpad/engine'
const PROJECT = { path: '/mock/engine', name: 'Engine', added_at: 1 }

async function loadHarness(page: Page) {
  await page.goto('/')
  await importHarness(page)
}

/** Loads the harness into whatever page is open (navigating drops it). */
async function importHarness(page: Page) {
  await page.evaluate(async () => {
    window.harness = await import('/tests/fixtures/assistant-engine-harness.ts' as string)
    await window.harness.ensureExcalidrawFontsLoaded()
  })
}

test.beforeEach(async ({ page }) => {
  await installTauriMock(page)
})

test.describe('engine', () => {
  test.beforeEach(async ({ page }) => {
    await loadHarness(page)
  })

  test('exposes strict tool schemas and a prompt', async ({ page }) => {
    const tools = await page.evaluate(() => window.harness.DIAGRAM_TOOLS)
    expect(tools.map((tool) => tool.name)).toEqual([
      'add_node',
      'rename_node',
      'connect',
      'disconnect',
      'remove_node',
      'arrange_diagram',
    ])
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.inputSchema.required.sort()).toEqual(Object.keys(tool.inputSchema.properties).sort())
      for (const property of Object.values(tool.inputSchema.properties) as Array<Record<string, unknown>>) {
        expect(property.type).toBe('string')
      }
    }
    const prompt = await page.evaluate(() => window.harness.DIAGRAM_SYSTEM_PROMPT)
    expect(prompt).toContain('<diagram>')
    expect(prompt.length).toBeLessThan(2500)
  })

  test('builds landing → sign-in → dashboard in one step', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const result = h.step(session, h.freeze([]), h.signInFlowCalls())
      const els = result.elements
      const landing = h.nodeByLabel(els, 'Landing page')!
      const signIn = h.nodeByLabel(els, 'Sign-in')!
      const dashboard = h.nodeByLabel(els, 'Dashboard home')!
      const byId = new Map(els.map((element) => [element.id, element]))
      const label = els.find((element) => element.type === 'text' && element.containerId === landing.id)!
      const all = [landing, signIn, dashboard]
      const left = Math.min(...all.map((node) => node.x))
      const right = Math.max(...all.map((node) => node.x + node.width))
      return {
        changed: result.changed,
        errors: result.results.filter((entry) => entry.isError).length,
        callIds: result.results.map((entry) => entry.callId),
        summaries: result.summaries,
        links: h.links(els),
        shapeCount: h.shapes(els).length,
        order: [landing.x, signIn.x, dashboard.x],
        rows: [h.centre(landing).y, h.centre(signIn).y, h.centre(dashboard).y],
        middleX: (left + right) / 2,
        overlaps: h.overlappingShapes(els),
        problems: h.bindingProblems(els),
        indicesInOrder: h.indicesInOrder(els),
        stamps: [h.stampOf(landing), h.stampOf(label)],
        arrows: h.arrows(els).map((arrow) => ({
          heads: [arrow.startArrowhead, arrow.endArrowhead],
          focus: [arrow.startBinding?.focus, arrow.endBinding?.focus],
          gaps: [
            h.gapToOutline(byId.get(arrow.startBinding!.elementId) as never, h.arrowPoint(arrow, 'start')),
            h.gapToOutline(byId.get(arrow.endBinding!.elementId) as never, h.arrowPoint(arrow, 'end')),
          ],
        })),
        style: { strokeWidth: landing.strokeWidth, roughness: landing.roughness, roundness: landing.roundness },
        textFits: label.width <= landing.width - 10 && !String(label.text).includes('\n'),
      }
    })
    expect(out.changed).toBe(true)
    expect(out.errors).toBe(0)
    expect(out.callIds).toHaveLength(5)
    expect(out.summaries).toEqual([
      'Added “Landing page”',
      'Added “Sign-in”',
      'Added “Dashboard home”',
      'Linked “Landing page” → “Sign-in”',
      'Linked “Sign-in” → “Dashboard home” (“after sign-in”)',
    ])
    expect(out.links).toEqual(['Landing page → Sign-in', 'Sign-in → Dashboard home [after sign-in]'])
    expect(out.shapeCount).toBe(3)
    // Left to right, on one row, centred on the viewport.
    expect(out.order[0]).toBeLessThan(out.order[1])
    expect(out.order[1]).toBeLessThan(out.order[2])
    expect(new Set(out.rows.map(Math.round)).size).toBe(1)
    expect(Math.abs(out.rows[0] - 300)).toBeLessThan(1)
    expect(Math.abs(out.middleX - 400)).toBeLessThan(1)
    expect(out.overlaps).toEqual([])
    expect(out.problems).toEqual([])
    expect(out.indicesInOrder).toBe(true)
    expect(out.stamps).toEqual([
      { symbol: 'landingpage', display: 'Landing page', kind: 'node', owner: undefined },
      { symbol: 'landingpage', display: 'Landing page', kind: 'node', owner: undefined },
    ])
    for (const arrow of out.arrows) {
      expect(arrow.heads).toEqual([null, 'arrow'])
      expect(Math.abs(arrow.focus[0]!)).toBeLessThan(0.01)
      expect(Math.abs(arrow.focus[1]!)).toBeLessThan(0.01)
      for (const gap of arrow.gaps) {
        expect(gap).toBeGreaterThan(4)
        expect(gap).toBeLessThan(12)
      }
    }
    expect(out.style).toEqual({ strokeWidth: 2, roughness: 1, roundness: null })
    expect(out.textFits).toBe(true)
  })

  test('nodes in one apply and connections in the next land where they would together', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const calls = h.signInFlowCalls()
      const together = h.step(h.createDiagramSession(), [], calls).elements

      const turn = h.createDiagramSession().beginTurn()
      const first = turn.apply([], calls.slice(0, 3), { viewportCenter: h.CENTRE })
      const second = turn.apply(h.freeze(first.elements), calls.slice(3), { viewportCenter: h.CENTRE })
      const arrowShape = (els: typeof together) =>
        h.arrows(els).map((arrow) => arrow.points.map(([x, y]) => [Math.round(x), Math.round(y)]))
      return {
        firstShapes: h.shapes(first.elements).length,
        together: h.relativeLayout(together),
        apart: h.relativeLayout(second.elements),
        togetherAbsolute: h.shapes(together).map((node) => [Math.round(node.x), Math.round(node.y)]),
        apartAbsolute: h.shapes(second.elements).map((node) => [Math.round(node.x), Math.round(node.y)]),
        togetherArrows: arrowShape(together),
        apartArrows: arrowShape(second.elements),
        links: h.links(second.elements),
        problems: h.bindingProblems(second.elements),
        indicesInOrder: h.indicesInOrder(second.elements),
      }
    })
    expect(out.firstShapes).toBe(3)
    expect(out.apart).toEqual(out.together)
    expect(out.apartAbsolute).toEqual(out.togetherAbsolute)
    expect(out.apartArrows).toEqual(out.togetherArrows)
    expect(out.links).toEqual(['Landing page → Sign-in', 'Sign-in → Dashboard home [after sign-in]'])
    expect(out.problems).toEqual([])
    expect(out.indicesInOrder).toBe(true)
  })

  test('adds to an existing drawing without moving or overlapping it', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const before = h.freeze(h.step(session, [], h.signInFlowCalls()).elements)
      const result = h.step(session, before, [
        h.call('add_node', { id: 'forgot', label: 'Forgot password', shape: 'ellipse' }),
        h.call('connect', { from: 'sign-in', to: 'forgot', label: '' }),
        h.call('add_node', { id: 'help', label: 'Help centre', shape: 'rectangle' }),
        h.call('add_node', { id: 'ad', label: 'Ad campaign', shape: 'rectangle' }),
        h.call('connect', { from: 'ad', to: 'landing', label: '' }),
      ])
      const els = result.elements
      const landing = h.nodeByLabel(els, 'Landing page')!
      const ad = h.nodeByLabel(els, 'Ad campaign')!
      const after = new Map(els.map((element) => [element.id, element]))
      const moved = before.filter((element) => {
        const next = after.get(element.id)!
        return next.x !== element.x || next.y !== element.y || next.width !== element.width || next.height !== element.height
      })
      const untouchedArrows = h.arrows(before).every((arrow) => after.get(arrow.id) === arrow)
      const signIn = h.nodeByLabel(els, 'Sign-in')!
      const forgot = h.nodeByLabel(els, 'Forgot password')!
      const help = h.nodeByLabel(els, 'Help centre')!
      const contentBottom = Math.max(...h.live(before).map((element) => element.y + element.height))
      const oldArrows = h.arrows(before).map((arrow) => [h.arrowPoint(arrow, 'start'), h.arrowPoint(arrow, 'end')])
      const crossesOldArrow = [forgot, help, ad].some((node) =>
        oldArrows.some(([a, b]) => {
          // Sample along each old arrow and see if any sample falls in the node.
          for (let t = 0; t <= 1; t += 0.05) {
            const x = a.x + (b.x - a.x) * t
            const y = a.y + (b.y - a.y) * t
            if (x > node.x && x < node.x + node.width && y > node.y && y < node.y + node.height) {
              return true
            }
          }
          return false
        }),
      )
      return {
        moved: moved.map((element) => element.id),
        untouchedArrows,
        overlaps: h.overlappingShapes(els),
        crossesOldArrow,
        forgotAfterSignIn: forgot.x > signIn.x + signIn.width,
        helpBelowContent: help.y > contentBottom,
        adBeforeLanding: ad.x + ad.width < landing.x && Math.abs(h.centre(ad).y - h.centre(landing).y) < 1,
        links: h.links(els),
        problems: h.bindingProblems(els),
        indicesInOrder: h.indicesInOrder(els),
        summaries: result.summaries,
      }
    })
    expect(out.moved).toEqual([])
    expect(out.untouchedArrows).toBe(true)
    expect(out.overlaps).toEqual([])
    expect(out.crossesOldArrow).toBe(false)
    expect(out.forgotAfterSignIn).toBe(true)
    expect(out.helpBelowContent).toBe(true)
    // A node that only leads into the drawing goes before it, on the same row.
    expect(out.adBeforeLanding).toBe(true)
    expect(out.links).toContain('Sign-in → Forgot password')
    expect(out.links).toContain('Ad campaign → Landing page')
    expect(out.problems).toEqual([])
    expect(out.indicesInOrder).toBe(true)
    expect(out.summaries).toEqual([
      'Added “Forgot password”',
      'Linked “Sign-in” → “Forgot password”',
      'Added “Help centre”',
      'Added “Ad campaign”',
      'Linked “Ad campaign” → “Landing page”',
    ])
  })

  test('grows a hand-drawn top-to-bottom flow downwards, around what is there', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const before = h.freeze(JSON.parse(file).elements)
      const session = h.createDiagramSession()
      session.describe(before)
      const result = h.step(session, before, [
        h.call('add_node', { id: 'refund', label: 'Offer refund', shape: 'rectangle' }),
        h.call('connect', { from: 'n3', to: 'refund', label: 'no' }),
      ])
      const els = result.elements
      const after = new Map(els.map((element) => [element.id, element]))
      const moved = before.filter((element: { id: string; x: number; y: number }) => {
        const next = after.get(element.id)!
        return next.x !== element.x || next.y !== element.y
      })
      const refund = h.nodeByLabel(els, 'Offer refund')!
      const paid = after.get('paid')!
      const obstacles = h.live(before).filter((element) => !['frame', 'arrow', 'line'].includes(element.type) && !element.containerId)
      const hits = obstacles.filter(
        (element) =>
          refund.x < element.x + element.width &&
          element.x < refund.x + refund.width &&
          refund.y < element.y + element.height &&
          element.y < refund.y + refund.height,
      )
      const rule = after.get('rule')!
      return {
        moved: moved.map((element: { id: string }) => element.id),
        below: refund.y > paid.y + paid.height,
        hits: hits.map((element) => element.id),
        clearOfRule: refund.y > rule.y || refund.y + refund.height < rule.y || refund.x > rule.x + rule.width,
        paidBound: (paid.boundElements ?? []).map((bound) => bound.id),
        links: h.links(els),
        problems: h.bindingProblems(els),
        indicesInOrder: h.indicesInOrder(els),
        file: h.toFile(els),
      }
    }, HAND_DRAWN)
    expect(out.moved).toEqual([])
    expect(out.below).toBe(true)
    expect(out.hits).toEqual([])
    expect(out.clearOfRule).toBe(true)
    expect(out.paidBound).toContain('paid-to-blank')
    expect(out.links).toContain('Paid? → Offer refund [no]')
    expect(out.problems).toEqual([])
    expect(out.indicesInOrder).toBe(true)

    await openInCanvas(page, 'hand-drawn-grown', out.file)
    await page.locator('.canvas-frame').screenshot({ path: `${SHOTS}/hand-drawn-grown.png` })
  })

  test('rename relabels, re-stamps and bumps versions without mutating the input', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.freeze(h.step(session, [], h.signInFlowCalls()).elements)
      const renamed = h.step(session, generated, [h.call('rename_node', { id: 'dashboard', label: 'Home' })])
      const oldBox = h.nodeByLabel(generated, 'Dashboard home')!
      const oldLabel = generated.find((element) => element.type === 'text' && element.containerId === oldBox.id)!
      const newBox = renamed.elements.find((element) => element.id === oldBox.id)!
      const newLabel = renamed.elements.find((element) => element.id === oldLabel.id)!

      const hand = h.freeze(JSON.parse(file).elements)
      session.describe(hand)
      const handRenamed = h.step(session, hand, [
        h.call('rename_node', { id: 'n2', label: 'Pick a plan' }),
        h.call('rename_node', { id: 'n4', label: 'Done' }),
        h.call('rename_node', { id: 'n5', label: 'Read me' }),
      ])
      const els = handRenamed.elements
      const plan = els.find((element) => element.id === 'plan')!
      const blank = els.find((element) => element.id === 'blank')!
      const blankLabel = els.find((element) => element.type === 'text' && element.containerId === 'blank' && !element.isDeleted)!
      const notes = els.find((element) => element.id === 'notes')!
      const cleared = h.step(session, els, [h.call('rename_node', { id: 'n2', label: '' })])
      const clearedPlan = cleared.elements.find((element) => element.id === 'plan')!

      return {
        summary: renamed.summaries,
        text: [newLabel.text, (newLabel as { originalText: string }).originalText],
        stamps: [h.stampOf(newBox)?.symbol, h.stampOf(newLabel)?.display],
        versions: [newBox.version > oldBox.version, newLabel.version > oldLabel.version],
        nonces: [newBox.versionNonce !== oldBox.versionNonce, newLabel.versionNonce !== oldLabel.versionNonce],
        updated: newLabel.updated >= oldLabel.updated,
        oldUntouched: (oldLabel as { text: string }).text === 'Dashboard home' && h.stampOf(oldBox)?.symbol === 'dashboardhome',
        sameCentre: Math.abs(h.centre(newBox).x - h.centre(oldBox).x) < 0.5 && Math.abs(h.centre(newBox).y - h.centre(oldBox).y) < 0.5,
        handSummaries: handRenamed.summaries,
        plan: { label: h.labelOf(els, 'plan'), stamp: h.stampOf(plan)?.symbol, centre: h.centre(plan) },
        blank: {
          label: h.labelOf(els, 'blank'),
          listed: (blank.boundElements ?? []).some((bound) => bound.id === blankLabel.id && bound.type === 'text'),
          stamp: [h.stampOf(blank)?.symbol, h.stampOf(blankLabel)?.symbol],
        },
        notes: { text: (notes as { text: string }).text, stamp: h.stampOf(notes)?.symbol },
        problems: h.bindingProblems(els),
        indicesInOrder: h.indicesInOrder(els),
        cleared: { label: h.labelOf(cleared.elements, 'plan'), stamp: h.stampOf(clearedPlan), summary: cleared.summaries },
        clearedProblems: h.bindingProblems(cleared.elements),
      }
    }, HAND_DRAWN)
    expect(out.summary).toEqual(['Renamed “Dashboard home” to “Home”'])
    expect(out.text).toEqual(['Home', 'Home'])
    expect(out.stamps).toEqual(['home', 'Home'])
    expect(out.versions).toEqual([true, true])
    expect(out.nonces).toEqual([true, true])
    expect(out.updated).toBe(true)
    expect(out.oldUntouched).toBe(true)
    expect(out.sameCentre).toBe(true)
    expect(out.handSummaries).toEqual([
      'Renamed “Choose plan” to “Pick a plan”',
      'Renamed an unlabelled ellipse to “Done”',
      'Renamed “Notes” to “Read me”',
    ])
    expect(out.plan.label).toBe('Pick a plan')
    expect(out.plan.stamp).toBe('pickaplan')
    expect(out.plan.centre).toEqual({ x: 180, y: 190 })
    expect(out.blank).toEqual({ label: 'Done', listed: true, stamp: ['done', 'done'] })
    expect(out.notes).toEqual({ text: 'Read me', stamp: 'readme' })
    expect(out.problems).toEqual([])
    expect(out.indicesInOrder).toBe(true)
    expect(out.cleared).toEqual({ label: '', stamp: null, summary: ['Cleared the label of “Pick a plan”'] })
    expect(out.clearedProblems).toEqual([])
  })

  test('remove_node deletes the node, its connections and every binding to them', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.freeze(h.step(session, [], h.signInFlowCalls()).elements)
      const signInId = h.nodeByLabel(generated, 'Sign-in')!.id
      const removed = h.step(session, generated, [h.call('remove_node', { id: 'sign-in' })])
      const els = removed.elements
      const deleted = els.filter((element) => element.isDeleted).length

      const hand = h.freeze(JSON.parse(file).elements)
      session.describe(hand)
      const handRemoved = h.step(session, hand, [h.call('remove_node', { id: 'n3' })])
      const handEls = handRemoved.elements
      const byId = new Map(handEls.map((element) => [element.id, element]))
      return {
        output: removed.results[0].output,
        summary: removed.summaries,
        count: [generated.length, els.length],
        deleted,
        liveIds: h.live(els).map((element) => element.id).includes(signInId),
        links: h.links(els),
        bound: h.shapes(els).map((node) => (node.boundElements ?? []).map((entry) => entry.type)),
        problems: h.bindingProblems(els),
        hand: {
          gone: ['paid', 'paid-label', 'plan-to-paid', 'next-label', 'paid-to-blank'].map((id) => byId.get(id)!.isDeleted),
          kept: ['start-to-plan', 'stray', 'blank', 'plan'].map((id) => byId.get(id)!.isDeleted),
          blankBound: byId.get('blank')!.boundElements,
          problems: h.bindingProblems(handEls),
        },
      }
    }, HAND_DRAWN)
    expect(out.output).toBe('Removed "sign-in" and its 2 arrows.')
    expect(out.summary).toEqual(['Removed “Sign-in”'])
    // Deleting marks elements, as Excalidraw does; nothing leaves the array.
    expect(out.count[1]).toBe(out.count[0])
    expect(out.deleted).toBe(5)
    expect(out.liveIds).toBe(false)
    expect(out.links).toEqual([])
    expect(out.bound).toEqual([['text'], ['text']])
    expect(out.problems).toEqual([])
    expect(out.hand.gone).toEqual([true, true, true, true, true])
    expect(out.hand.kept).toEqual([false, false, false, false])
    expect(out.hand.blankBound).toEqual([])
    expect(out.hand.problems).toEqual([])
  })

  test('disconnect removes one arrow and its bindings', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.freeze(h.step(session, [], h.signInFlowCalls()).elements)
      const result = h.step(session, generated, [
        h.call('disconnect', { from: 'sign-in', to: 'dashboard' }),
        h.call('disconnect', { from: 'sign-in', to: 'landing' }),
      ])
      const els = result.elements
      return {
        results: result.results.map((entry) => [entry.isError, entry.output]),
        summaries: result.summaries,
        links: h.links(els),
        dashboardBound: (h.nodeByLabel(els, 'Dashboard home')!.boundElements ?? []).map((entry) => entry.type),
        labelGone: !h.live(els).some((element) => element.type === 'text' && element.originalText === 'after sign-in'),
        problems: h.bindingProblems(els),
      }
    })
    expect(out.results).toEqual([
      [false, 'Removed the arrow "sign-in" → "dashboard".'],
      [true, 'There is no arrow "sign-in" → "landing", but there is one the other way, from "landing" to "sign-in".'],
    ])
    expect(out.summaries).toEqual(['Unlinked “Sign-in” → “Dashboard home”'])
    expect(out.links).toEqual(['Landing page → Sign-in'])
    expect(out.dashboardBound).toEqual(['text'])
    expect(out.labelGone).toBe(true)
    expect(out.problems).toEqual([])
  })

  test('connect on an existing pair relabels it, and a reverse arrow sits beside it', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.step(session, [], h.signInFlowCalls()).elements
      const result = h.step(session, generated, [
        h.call('connect', { from: 'landing', to: 'sign-in', label: 'go' }),
        h.call('connect', { from: 'sign-in', to: 'landing', label: '' }),
        h.call('connect', { from: 'sign-in', to: 'dashboard', label: 'after sign-in' }),
      ])
      const els = result.elements
      const landing = h.nodeByLabel(els, 'Landing page')!
      const signIn = h.nodeByLabel(els, 'Sign-in')!
      const pair = h.arrows(els).filter((arrow) =>
        [arrow.startBinding?.elementId, arrow.endBinding?.elementId].every((id) => id === landing.id || id === signIn.id),
      )
      const mids = pair.map((arrow) => {
        const a = h.arrowPoint(arrow, 'start')
        const b = h.arrowPoint(arrow, 'end')
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      })

      // Both made in the same step: each shifts to its own side.
      const both = h.step(h.createDiagramSession(), [], [
        h.call('add_node', { id: 'a', label: 'Cart', shape: 'rectangle' }),
        h.call('add_node', { id: 'b', label: 'Checkout', shape: 'rectangle' }),
        h.call('connect', { from: 'a', to: 'b', label: 'pay' }),
        h.call('connect', { from: 'b', to: 'a', label: 'back' }),
      ]).elements
      const bothMids = h.arrows(both).map((arrow) => (h.arrowPoint(arrow, 'start').y + h.arrowPoint(arrow, 'end').y) / 2)
      const labels = h.live(both).filter((element) => element.type === 'text' && ['pay', 'back'].includes(String(element.text)))
      const labelsOverlap =
        labels.length === 2 &&
        labels[0].y < labels[1].y + labels[1].height &&
        labels[1].y < labels[0].y + labels[0].height &&
        labels[0].x < labels[1].x + labels[1].width &&
        labels[1].x < labels[0].x + labels[0].width
      return {
        results: result.results.map((entry) => entry.output),
        summaries: result.summaries,
        links: h.links(els),
        arrowCount: h.arrows(els).length,
        apart: Math.hypot(mids[0].x - mids[1].x, mids[0].y - mids[1].y),
        bothApart: Math.abs(bothMids[0] - bothMids[1]),
        labelsOverlap,
        problems: [...h.bindingProblems(els), ...h.bindingProblems(both)],
      }
    })
    expect(out.results).toEqual([
      '"landing" → "sign-in" was already connected; updated its label.',
      'Connected "sign-in" → "landing".',
      '"sign-in" → "dashboard" is already connected.',
    ])
    expect(out.summaries).toEqual(['Labelled “Landing page” → “Sign-in” “go”', 'Linked “Sign-in” → “Landing page”'])
    expect(out.links).toEqual([
      'Landing page → Sign-in [go]',
      'Sign-in → Dashboard home [after sign-in]',
      'Sign-in → Landing page',
    ])
    expect(out.arrowCount).toBe(3)
    expect(out.apart).toBeGreaterThanOrEqual(15)
    expect(out.bothApart).toBeGreaterThanOrEqual(25)
    expect(out.labelsOverlap).toBe(false)
    expect(out.problems).toEqual([])
  })

  test('arrange_diagram re-lays out every node and leaves the rest of the canvas alone', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.step(session, [], h.signInFlowCalls()).elements
      const arranged = h.step(session, generated, [h.call('arrange_diagram', { direction: 'top-to-bottom' })])
      const els = arranged.elements
      const nodes = ['Landing page', 'Sign-in', 'Dashboard home'].map((label) => h.centre(h.nodeByLabel(els, label)!))

      const hand = h.freeze(JSON.parse(file).elements)
      session.describe(hand)
      const handArranged = h.step(session, hand, [h.call('arrange_diagram', { direction: 'left-to-right' })])
      const handEls = handArranged.elements
      const byId = new Map(handEls.map((element) => [element.id, element]))
      const untouched = ['rule', 'scribble', 'picture', 'stray', 'frame', 'gone'].filter((id) => {
        const before = hand.find((element: { id: string }) => element.id === id)
        return byId.get(id) === before
      })
      const unbound = h.arrows(handEls).find((arrow) => arrow.id === 'start-to-plan')!
      return {
        summaries: arranged.summaries,
        xs: nodes.map((point) => Math.round(point.x)),
        descending: nodes[0].y < nodes[1].y && nodes[1].y < nodes[2].y,
        problems: h.bindingProblems(els),
        links: h.links(els),
        hand: {
          untouched,
          newlyBound: [unbound.startBinding?.elementId, unbound.endBinding?.elementId],
          links: h.links(handEls),
          overlaps: h.overlappingShapes(handEls),
          problems: h.bindingProblems(handEls),
        },
      }
    }, HAND_DRAWN)
    expect(out.summaries).toEqual(['Rearranged the diagram top to bottom'])
    expect(new Set(out.xs).size).toBe(1)
    expect(out.descending).toBe(true)
    expect(out.problems).toEqual([])
    expect(out.links).toEqual(['Landing page → Sign-in', 'Sign-in → Dashboard home [after sign-in]'])
    expect(out.hand.untouched).toEqual(['rule', 'scribble', 'picture', 'stray', 'frame', 'gone'])
    expect(out.hand.newlyBound).toEqual(['start', 'plan'])
    // The stray arrow connects nothing, so it stays loose (and where it was).
    expect(out.hand.links).toEqual(['? → ?', 'Choose plan → Paid? [next]', 'Paid? → ', 'Start here → Choose plan'])
    expect(out.hand.overlaps).toEqual([])
    expect(out.hand.problems).toEqual([])
  })

  test('reports every bad call and still applies the good ones', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.step(session, [], h.signInFlowCalls()).elements
      const c = h.call
      const result = h.step(session, generated, [
        c('draw_cloud', { id: 'x' }),
        c('add_node', null),
        c('add_node', 'not an object'),
        c('add_node', { id: 'a', shape: 'rectangle' }),
        c('add_node', { id: 'a', label: 'A', shape: 'hexagon' }),
        c('add_node', { id: '  ', label: 'A', shape: 'rectangle' }),
        c('add_node', { id: 'sign-in', label: 'Another', shape: 'rectangle' }),
        c('rename_node', { id: 'nope', label: 'X' }),
        c('connect', { from: 'landing', to: 'landing', label: '' }),
        c('connect', { from: 'landing', to: 42, label: '' }),
        c('disconnect', { from: 'dashboard', to: 'landing' }),
        c('arrange_diagram', { direction: 'diagonal' }),
        c('add_node', { id: 'pricing', label: 'Pricing', shape: 'rectangle' }),
        c('connect', { from: 'pricing', to: 'missing', label: '' }),
        c('connect', { from: 'landing', to: 'pricing', label: '' }),
      ])
      return {
        results: result.results.map((entry) => [entry.isError, entry.output]),
        summaries: result.summaries,
        links: h.links(result.elements),
        shapes: h.shapes(result.elements).length,
      }
    })
    const errors = out.results.filter(([isError]) => isError).map(([, output]) => output)
    expect(errors).toHaveLength(13)
    expect(errors[0]).toContain('There is no tool called "draw_cloud"')
    expect(errors[1]).toContain('The input to add_node could not be read')
    expect(errors[2]).toContain('The input to add_node could not be read')
    expect(errors[3]).toBe('add_node needs "label" as a string.')
    expect(errors[4]).toBe('"shape" must be one of "rectangle", "ellipse", "diamond", not "hexagon".')
    expect(errors[5]).toBe('add_node needs a non-empty "id".')
    expect(errors[6]).toBe('The id "sign-in" is already used by “Sign-in”. Choose a different id for the new node.')
    expect(errors[7]).toBe('There is no node with id "nope". The diagram\'s ids are "landing", "sign-in", "dashboard".')
    expect(errors[8]).toBe('connect needs two different nodes; "landing" can\'t be connected to itself.')
    expect(errors[9]).toBe('connect needs "to" as a string.')
    expect(errors[10]).toBe('There is no arrow "dashboard" → "landing" to remove.')
    expect(errors[11]).toContain('"direction" must be one of "left-to-right", "top-to-bottom"')
    expect(errors[12]).toContain('There is no node with id "missing"')
    expect(out.results[12]).toEqual([false, 'Added "pricing".'])
    expect(out.results[14]).toEqual([false, 'Connected "landing" → "pricing".'])
    expect(out.summaries).toEqual(['Added “Pricing”', 'Linked “Landing page” → “Pricing”'])
    expect(out.links).toContain('Landing page → Pricing')
    expect(out.shapes).toBe(4)
  })

  test('a failing batch, an empty batch and a no-op hand back the input array', async ({ page }) => {
    const out = await page.evaluate(() => {
      const h = window.harness
      const session = h.createDiagramSession()
      const generated = h.freeze(h.step(session, [], h.signInFlowCalls()).elements)
      const failing = h.step(session, generated, [h.call('remove_node', { id: 'nobody' })])
      const empty = h.step(session, generated, [])
      const noop = h.step(session, generated, [
        h.call('rename_node', { id: 'landing', label: 'Landing page' }),
        h.call('connect', { from: 'landing', to: 'sign-in', label: '' }),
      ])
      const emptyArrange = h.step(h.createDiagramSession(), [], [h.call('arrange_diagram', { direction: 'top-to-bottom' })])
      return {
        failing: [failing.elements === generated, failing.changed, failing.results[0].isError],
        empty: [empty.elements === generated, empty.changed, empty.results.length],
        noop: [noop.elements === generated, noop.changed, noop.summaries.length, noop.results.map((entry) => entry.isError)],
        emptyArrange: [emptyArrange.changed, emptyArrange.results[0].output],
      }
    })
    expect(out.failing).toEqual([true, false, true])
    expect(out.empty).toEqual([true, false, 0])
    expect(out.noop).toEqual([true, false, 0, [false, false]])
    expect(out.emptyArrange).toEqual([false, 'The diagram is empty, so there is nothing to arrange.'])
  })

  test('a node deleted by hand stops being described and cannot be named', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const session = h.createDiagramSession()
      const hand = JSON.parse(file).elements
      session.describe(hand)
      // The person deletes "Choose plan" (n2) on the canvas between turns.
      const edited = hand.map((element: { id: string; containerId?: string }) =>
        element.id === 'plan' || element.containerId === 'plan' ? { ...element, isDeleted: true } : element,
      )
      const description = session.describe(edited)
      const result = h.step(session, edited, [
        h.call('rename_node', { id: 'n2', label: 'Plans' }),
        h.call('add_node', { id: 'n2', label: 'Reused id', shape: 'rectangle' }),
      ])
      return { description, results: result.results.map((entry) => [entry.isError, entry.output]) }
    }, HAND_DRAWN)
    expect(out.description).not.toContain('"n2"')
    expect(out.description).not.toContain('Choose plan')
    expect(out.results[0][0]).toBe(true)
    expect(out.results[0][1]).toContain('The node "n2" is no longer in the diagram; it may have been deleted.')
    // Once its node is gone, the id is free to use again.
    expect(out.results[1]).toEqual([false, 'Added "n2".'])
  })

  test('describe reads hand-drawn scenes, empty canvases and unbound arrows', async ({ page }) => {
    const out = await page.evaluate(
      ([hand, sketch]) => {
        const h = window.harness
        return {
          empty: h.createDiagramSession().describe([]),
          sketch: h.createDiagramSession().describe(JSON.parse(sketch).elements),
          hand: h.createDiagramSession().describe(JSON.parse(hand).elements),
        }
      },
      [HAND_DRAWN, SKETCH],
    )
    expect(out.empty).toBe('<diagram>\n{"nodes":[],"connections":[]}\n</diagram>')
    expect(parse(out.sketch)).toEqual({
      nodes: [
        { id: 'n1', label: 'User', shape: 'text' },
        { id: 'n2', label: 'Payment', shape: 'text' },
      ],
      connections: [],
    })
    // The frame, image, line, scribble, stray arrow and deleted box are not part of the diagram.
    expect(parse(out.hand)).toEqual({
      nodes: [
        { id: 'n1', label: 'Start here', shape: 'rectangle' },
        { id: 'n2', label: 'Choose plan', shape: 'rectangle' },
        { id: 'n3', label: 'Paid?', shape: 'diamond' },
        { id: 'n4', label: '', shape: 'ellipse' },
        { id: 'n5', label: 'Notes', shape: 'text' },
      ],
      connections: [
        { from: 'n1', to: 'n2', label: '' },
        { from: 'n2', to: 'n3', label: 'next' },
        { from: 'n3', to: 'n4', label: '' },
      ],
    })
  })

  test('aliases stay put across turns while the drawing changes', async ({ page }) => {
    const out = await page.evaluate((file) => {
      const h = window.harness
      const session = h.createDiagramSession()
      const hand = JSON.parse(file).elements
      const first = session.describe(hand)
      const grown = h.step(session, hand, [
        h.call('add_node', { id: 'n7', label: 'Chosen n7', shape: 'rectangle' }),
        h.call('connect', { from: 'n1', to: 'n7', label: '' }),
      ]).elements
      // By hand: a new box appears and "Start here" is deleted.
      const drawn = {
        ...hand.find((element: { id: string }) => element.id === 'plan'),
        id: 'drawn-box',
        x: 900,
        y: 900,
        boundElements: null,
        index: 'b0',
      }
      const edited = [...grown, drawn].map((element) =>
        element.id === 'start' || element.containerId === 'start' ? { ...element, isDeleted: true } : element,
      )
      const second = session.describe(edited)
      const third = h.step(session, edited, [h.call('rename_node', { id: 'n3', label: 'Paid already?' })])
      return { first, second, third: session.describe(third.elements) }
    }, HAND_DRAWN)
    const first = parse(out.first)
    const second = parse(out.second)
    const third = parse(out.third)
    expect(first.nodes.map((node) => node.id)).toEqual(['n1', 'n2', 'n3', 'n4', 'n5'])
    // "Start here" (n1) is gone; the others keep their ids, the model's own id stays, and the new box skips n7.
    expect(second.nodes.map((node) => [node.id, node.label])).toEqual([
      ['n2', 'Choose plan'],
      ['n3', 'Paid?'],
      ['n4', ''],
      ['n5', 'Notes'],
      ['n7', 'Chosen n7'],
      ['n6', ''],
    ])
    expect(third.nodes.map((node) => [node.id, node.label])).toEqual([
      ['n2', 'Choose plan'],
      ['n3', 'Paid already?'],
      ['n4', ''],
      ['n5', 'Notes'],
      ['n7', 'Chosen n7'],
      ['n6', ''],
    ])
    expect(third.connections).toContainEqual({ from: 'n2', to: 'n3', label: 'next' })
  })
})

function parse(description: string) {
  const match = /^<diagram>\n(.*)\n<\/diagram>$/s.exec(description)
  expect(match).not.toBeNull()
  return JSON.parse(match![1]) as {
    nodes: Array<{ id: string; label: string; shape: string }>
    connections: Array<{ from: string; to: string; label: string }>
  }
}

async function openInCanvas(page: Page, name: string, contents: string) {
  const path = `${PROJECT.path}/${name}.excalidraw`
  await seedBackend(page, {
    files: { [path]: contents },
    projects: [PROJECT],
    projectFiles: {
      [PROJECT.path]: [
        { kind: 'excalidraw', path, name: `${name}.excalidraw`, relative_path: `${name}.excalidraw`, updated_at: 1 },
      ],
    },
  })
  await page.goto('/')
  await openProjectFile(page, PROJECT.name, path)
  await page.locator('.workspace-panel:not([hidden])').getByRole('button', { name: 'Fit to window' }).click()
  // The fit animates; let it settle before anything reads pixels.
  await page.waitForTimeout(700)
}

/** Where on screen the canvas painted a colour, as the centre of those pixels in page coordinates. */
async function findPaint(page: Page, rgb: [number, number, number]) {
  return page.evaluate((target) => {
    const canvas = document.querySelector<HTMLCanvasElement>('.canvas-frame canvas.static')!
    const { data, width, height } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
    let sumX = 0
    let sumY = 0
    let count = 0
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const offset = (y * width + x) * 4
        if (Math.abs(data[offset] - target[0]) < 12 && Math.abs(data[offset + 1] - target[1]) < 12 && Math.abs(data[offset + 2] - target[2]) < 12) {
          sumX += x
          sumY += y
          count += 1
        }
      }
    }
    if (!count) {
      return null
    }
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + ((sumX / count) * rect.width) / width, y: rect.top + ((sumY / count) * rect.height) / height }
  }, rgb)
}

async function readAutosavedElements(page: Page) {
  return page.evaluate(() => {
    const raw = window.localStorage.getItem('excalibur.excalidraw.autosave.current')
    return raw ? (JSON.parse(JSON.parse(raw).contents).elements as unknown[]) : null
  })
}

test.describe('canvas', () => {
  test('the three-node flow renders, and dragging a box drags its arrows', async ({ page }) => {
    await loadHarness(page)
    const file = await page.evaluate(() => {
      const h = window.harness
      const elements = h.step(h.createDiagramSession(), [], h.signInFlowCalls()).elements
      // Fill Sign-in with a colour nothing else uses, so the test can find it on screen.
      const signIn = h.nodeByLabel(elements, 'Sign-in')!
      return h.toFile(
        elements.map((element) => (element.id === signIn.id ? { ...element, backgroundColor: '#ff00ff', fillStyle: 'solid' } : element)),
      )
    })
    await openInCanvas(page, 'three-node', file)
    await page.locator('.canvas-frame').screenshot({ path: `${SHOTS}/three-node.png` })

    await enterEditMode(page)
    const box = await findPaint(page, [255, 0, 255])
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x, box!.y)
    await page.mouse.down()
    await page.mouse.move(box!.x + 20, box!.y + 60, { steps: 4 })
    await page.mouse.move(box!.x + 40, box!.y + 140, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.press('Escape')

    await expect
      .poll(async () => {
        const elements = (await readAutosavedElements(page)) as Array<{ backgroundColor?: string; y: number }> | null
        return elements?.find((element) => element.backgroundColor === '#ff00ff')?.y ?? null
      })
      .toBeGreaterThan(330)
    await page.locator('.canvas-frame').screenshot({ path: `${SHOTS}/three-node-dragged.png` })
    await importHarness(page)

    const check = await page.evaluate(async () => {
      const h = window.harness
      const raw = window.localStorage.getItem('excalibur.excalidraw.autosave.current')!
      const elements = JSON.parse(JSON.parse(raw).contents).elements
      const signIn = elements.find((element: { backgroundColor: string }) => element.backgroundColor === '#ff00ff')
      const attached = h.arrows(elements).filter(
        (arrow) => arrow.startBinding?.elementId === signIn.id || arrow.endBinding?.elementId === signIn.id,
      )
      return {
        signInY: signIn.y,
        attached: attached.length,
        gaps: attached.map((arrow) =>
          h.gapToOutline(signIn, h.arrowPoint(arrow, arrow.startBinding?.elementId === signIn.id ? 'start' : 'end')),
        ),
        problems: h.bindingProblems(elements),
      }
    })
    expect(check.attached).toBe(2)
    // Both arrow ends followed the box to its new outline.
    for (const gap of check.gaps) {
      expect(gap).toBeGreaterThan(0)
      expect(gap).toBeLessThan(16)
    }
    expect(check.problems).toEqual([])
  })

  test('a ten-node graph with a branch and a merge renders cleanly', async ({ page }) => {
    await loadHarness(page)
    const out = await page.evaluate(() => {
      const h = window.harness
      const c = h.call
      const elements = h.step(h.createDiagramSession(), [], [
        c('add_node', { id: 'landing', label: 'Landing page', shape: 'rectangle' }),
        c('add_node', { id: 'sign-in', label: 'Sign in', shape: 'rectangle' }),
        c('add_node', { id: 'sign-up', label: 'Sign up', shape: 'rectangle' }),
        c('add_node', { id: 'verify', label: 'Verify email', shape: 'rectangle' }),
        c('add_node', { id: 'twofa', label: '2FA enabled?', shape: 'diamond' }),
        c('add_node', { id: 'code', label: 'Enter code', shape: 'rectangle' }),
        c('add_node', { id: 'dashboard', label: 'Dashboard', shape: 'rectangle' }),
        c('add_node', { id: 'settings', label: 'Settings', shape: 'rectangle' }),
        c('add_node', { id: 'reports', label: 'Reports', shape: 'rectangle' }),
        c('add_node', { id: 'forgot', label: 'Forgot password', shape: 'ellipse' }),
        c('connect', { from: 'landing', to: 'sign-in', label: '' }),
        c('connect', { from: 'landing', to: 'sign-up', label: '' }),
        c('connect', { from: 'sign-up', to: 'verify', label: '' }),
        c('connect', { from: 'verify', to: 'sign-in', label: '' }),
        c('connect', { from: 'sign-in', to: 'twofa', label: '' }),
        c('connect', { from: 'twofa', to: 'code', label: 'yes' }),
        c('connect', { from: 'twofa', to: 'dashboard', label: 'no' }),
        c('connect', { from: 'code', to: 'dashboard', label: '' }),
        c('connect', { from: 'dashboard', to: 'settings', label: '' }),
        c('connect', { from: 'dashboard', to: 'reports', label: '' }),
        c('connect', { from: 'sign-in', to: 'forgot', label: '' }),
        c('connect', { from: 'forgot', to: 'sign-in', label: 'reset' }),
      ]).elements
      // No arrow may pass through a node it does not connect.
      const nodes = h.shapes(elements)
      const crossings: string[] = []
      for (const arrow of h.arrows(elements)) {
        const points = arrow.points.map(([x, y]) => ({ x: arrow.x + x, y: arrow.y + y }))
        for (const node of nodes) {
          if (node.id === arrow.startBinding?.elementId || node.id === arrow.endBinding?.elementId) {
            continue
          }
          for (let index = 1; index < points.length; index += 1) {
            for (let t = 0; t <= 1; t += 0.02) {
              const x = points[index - 1].x + (points[index].x - points[index - 1].x) * t
              const y = points[index - 1].y + (points[index].y - points[index - 1].y) * t
              if (x > node.x && x < node.x + node.width && y > node.y && y < node.y + node.height) {
                crossings.push(`${h.links([...elements].filter((e) => e.id === arrow.id || e.containerId === arrow.id || e.id === arrow.startBinding?.elementId || e.id === arrow.endBinding?.elementId || e.containerId === arrow.startBinding?.elementId || e.containerId === arrow.endBinding?.elementId))} crosses ${h.labelOf(elements, node.id)}`)
                t = 2
                index = points.length
              }
            }
          }
        }
      }
      // Every end sits just off its own outline, whatever the shape.
      const byId = new Map(elements.map((element) => [element.id, element]))
      const gaps = h.arrows(elements).flatMap((arrow) =>
        (['start', 'end'] as const).map((end) => {
          const binding = end === 'start' ? arrow.startBinding : arrow.endBinding
          const node = byId.get(binding!.elementId)!
          return { type: node.type, gap: h.gapToOutline(node as never, h.arrowPoint(arrow, end)) }
        }),
      )
      return {
        file: h.toFile(elements),
        gaps,
        shapes: nodes.length,
        arrows: h.arrows(elements).length,
        overlaps: h.overlappingShapes(elements),
        problems: h.bindingProblems(elements),
        crossings,
      }
    })
    expect(out.shapes).toBe(10)
    expect(out.arrows).toBe(12)
    expect(out.overlaps).toEqual([])
    expect(out.problems).toEqual([])
    expect(out.crossings).toEqual([])
    expect(new Set(out.gaps.map((entry) => entry.type))).toEqual(new Set(['rectangle', 'ellipse', 'diamond']))
    for (const { gap } of out.gaps) {
      expect(gap).toBeGreaterThan(2)
      expect(gap).toBeLessThan(14)
    }
    await page.setViewportSize({ width: 2000, height: 1000 })
    await openInCanvas(page, 'ten-node', out.file)
    await page.locator('.canvas-frame').screenshot({ path: `${SHOTS}/ten-node.png` })
  })
})
