import { convertToExcalidrawElements, FONT_FAMILY, newElementWith } from '@excalidraw/excalidraw'
import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform'
import type {
  ExcalidrawArrowElement,
  ExcalidrawElement,
  ExcalidrawTextElement,
} from '@excalidraw/excalidraw/element/types'
import { EXCALIBUR_CUSTOM_DATA_KEY, type ExcaliburCustomData } from '../../symbolIndex'
import { normalizeSymbol } from '../../symbols'
import { refitBoundText } from '../../textRefit'
import { centreOf, clipLineToOutline, pointOnLine, type Outline, type Point } from './geometry'
import type { NodeShape } from './scene'

/**
 * Builds and edits the Excalidraw elements behind nodes, labels and arrows.
 *
 * Text is measured by Excalidraw itself (through `convertToExcalidrawElements`
 * and `refitBoundText`), which reads the browser's canvas metrics. Those are
 * only right once the Excalidraw fonts have loaded; see `createDiagramSession`.
 */

/** What the Mermaid converter gives flowchart shapes, so both kinds of diagram look alike. */
const SHAPE_STYLE = {
  strokeColor: '#1e1e1e',
  backgroundColor: 'transparent',
  fillStyle: 'solid',
  strokeWidth: 2,
  strokeStyle: 'solid',
  roughness: 1,
  opacity: 100,
  roundness: null,
} as const

const ARROW_STYLE = {
  ...SHAPE_STYLE,
  roundness: { type: 2 },
  startArrowhead: null,
  endArrowhead: 'arrow',
} as const

export const LABEL_FONT = { fontSize: 20, fontFamily: FONT_FAMILY.Excalifont }

/** Room around a label inside its shape, beyond what Excalidraw needs to avoid wrapping. */
const PAD_X = 28
const PAD_Y = 18
const MIN_WIDTH = 120
const MIN_HEIGHT = 60

/** The space left between an arrow's end and the outline it is bound to. */
const ARROW_GAP = 8

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

// --- symbol stamps -----------------------------------------------------------

/** The stamp `symbolIndex` reads; null for a label with nothing indexable in it. */
export function stampFor(label: string): ExcaliburCustomData | null {
  const display = label.replace(/\s+/g, ' ').trim()
  const symbol = normalizeSymbol(display)
  return symbol ? { symbol, display, kind: 'node' } : null
}

/** `customData` with Excalibur's stamp replaced (or dropped), keeping anything else on it. */
export function withStamp(customData: ExcalidrawElement['customData'], stamp: ExcaliburCustomData | null) {
  const next: Record<string, unknown> = { ...customData }
  if (stamp) {
    next[EXCALIBUR_CUSTOM_DATA_KEY] = stamp
  } else {
    delete next[EXCALIBUR_CUSTOM_DATA_KEY]
  }
  return Object.keys(next).length ? next : undefined
}

// --- text and node sizes -----------------------------------------------------

type Font = { fontSize: number; fontFamily: number; lineHeight?: number }

function convert(skeletons: unknown[]) {
  return convertToExcalidrawElements(skeletons as ExcalidrawElementSkeleton[], { regenerateIds: false })
}

/** A free-standing text element for `text`, measured by Excalidraw. */
function textElement(text: string, font: Font, extra: Record<string, unknown> = {}) {
  const [element] = convert([{ type: 'text', x: 0, y: 0, text, ...font, ...extra }])
  return element as ExcalidrawTextElement
}

export function measureText(text: string, font: Font = LABEL_FONT) {
  if (!text) {
    return { width: 0, height: 0 }
  }
  const { width, height } = textElement(text, font)
  return { width, height }
}

/**
 * A comfortable size for a shape holding `label` on one line. Each formula
 * stays above what Excalidraw needs for the label not to wrap (ellipses and
 * diamonds only offer an inscribed box to their text).
 */
export function nodeSizeFor(shape: NodeShape, label: string) {
  const text = measureText(label)
  const width = Math.ceil(text.width)
  const height = Math.ceil(text.height)
  if (shape === 'ellipse') {
    return {
      width: Math.max(MIN_WIDTH + 20, Math.ceil((width + 34) * Math.SQRT2)),
      height: Math.max(MIN_HEIGHT + 10, Math.ceil((height + 22) * Math.SQRT2)),
    }
  }
  if (shape === 'diamond') {
    return {
      width: Math.max(MIN_WIDTH + 30, width * 2 + 48),
      height: Math.max(MIN_HEIGHT + 30, height * 2 + 36),
    }
  }
  return { width: Math.max(MIN_WIDTH, width + PAD_X * 2), height: Math.max(MIN_HEIGHT, height + PAD_Y * 2) }
}

// --- nodes -------------------------------------------------------------------

/** A new shape and its label at the origin; the layout moves it afterwards. */
export function buildNode(id: string, shape: Exclude<NodeShape, 'text'>, label: string) {
  const { width, height } = nodeSizeFor(shape, label)
  const stamp = stampFor(label)
  const customData = stamp ? { [EXCALIBUR_CUSTOM_DATA_KEY]: stamp } : undefined
  const built = convert([
    {
      type: shape,
      id,
      x: 0,
      y: 0,
      width,
      height,
      ...SHAPE_STYLE,
      customData,
      // The bound label is built from `label`, so it needs its own copy of the stamp (as in mermaidConvert).
      label: label ? { text: label, ...LABEL_FONT, customData } : undefined,
    },
  ])
  const container = built.find((element) => element.id === id)!
  const text = (built.find((element) => element.type === 'text') as ExcalidrawTextElement | undefined) ?? null
  return { container, text }
}

function moveBy<T extends ExcalidrawElement>(element: T, dx: number, dy: number): T {
  return dx || dy ? newElementWith(element, { x: element.x + dx, y: element.y + dy } as never) : element
}

/** Moves a node, and its bound label with it, so its top-left lands on `to`. */
export function moveNode(container: ExcalidrawElement, label: ExcalidrawTextElement | null, to: Point) {
  const dx = to.x - container.x
  const dy = to.y - container.y
  return { container: moveBy(container, dx, dy), label: label ? moveBy(label, dx, dy) : null }
}

/**
 * Gives a container a new label. A node made this turn is resized to suit the
 * label; any other keeps its width and lets Excalidraw wrap the text, growing
 * only in height (about its centre, so it does not appear to move).
 */
export function relabelContainer(
  container: ExcalidrawElement,
  current: ExcalidrawTextElement | null,
  label: string,
  resizeToFit: boolean,
) {
  const stamp = stampFor(label)
  const centre = centreOf(container)
  let base = container
  if (resizeToFit) {
    const size = nodeSizeFor(container.type as NodeShape, label)
    base = { ...container, ...size, x: centre.x - size.width / 2, y: centre.y - size.height / 2 }
  }

  const font: Font = current
    ? { fontSize: current.fontSize, fontFamily: current.fontFamily, lineHeight: current.lineHeight }
    : LABEL_FONT
  const draftText: ExcalidrawTextElement = current
    ? { ...current, text: label, originalText: label }
    : textElement(label, font, {
        containerId: container.id,
        textAlign: 'center',
        verticalAlign: 'middle',
        strokeColor: container.strokeColor,
      })
  const withBinding = current
    ? base
    : { ...base, boundElements: [...(base.boundElements ?? []), { type: 'text' as const, id: draftText.id }] }

  // Excalidraw's own wrap-and-grow pass decides the text box and any extra height.
  const { elements } = refitBoundText([withBinding, draftText])
  const fittedContainer = elements.find((element) => element.id === container.id)!
  const fittedText = elements.find((element) => element.id === draftText.id) as ExcalidrawTextElement
  // The refit grows a box from its top-left; shift it back so it grows about its centre.
  const shiftX = (fittedContainer.width - base.width) / 2
  const shiftY = (fittedContainer.height - base.height) / 2

  const nextContainer = newElementWith(container, {
    x: base.x - shiftX,
    y: base.y - shiftY,
    width: fittedContainer.width,
    height: fittedContainer.height,
    boundElements: withBinding.boundElements,
    customData: withStamp(container.customData, stamp),
  } as never)
  const textUpdate = {
    text: fittedText.text,
    originalText: label,
    x: fittedText.x - shiftX,
    y: fittedText.y - shiftY,
    width: fittedText.width,
    height: fittedText.height,
    customData: withStamp(draftText.customData, stamp),
  }
  const nextText = current
    ? newElementWith(current, textUpdate as never)
    : ({ ...draftText, ...textUpdate } as ExcalidrawTextElement)
  return { container: nextContainer, label: nextText, created: !current }
}

/** Drops a container's label altogether, as an empty rename asks. */
export function unlabelContainer(container: ExcalidrawElement, current: ExcalidrawTextElement) {
  return {
    container: newElementWith(container, {
      boundElements: (container.boundElements ?? []).filter((bound) => bound.id !== current.id),
      customData: withStamp(container.customData, null),
    } as never),
    label: newElementWith(current, { isDeleted: true } as never),
  }
}

/** Renames a free-standing text node, keeping it centred where it was. */
export function retext(element: ExcalidrawTextElement, label: string) {
  const size = measureText(label, element)
  const centre = centreOf(element)
  return newElementWith(element, {
    text: label,
    originalText: label,
    width: size.width,
    height: size.height,
    x: centre.x - size.width / 2,
    y: centre.y - size.height / 2,
    customData: withStamp(element.customData, stampFor(label)),
  } as never)
}

// --- arrows ------------------------------------------------------------------

export function outlineOf(element: ExcalidrawElement): Outline {
  const type = element.type === 'ellipse' || element.type === 'diamond' || element.type === 'text' ? element.type : 'rectangle'
  return { x: element.x, y: element.y, width: element.width, height: element.height, type, angle: element.angle }
}

/**
 * The two ends of a straight arrow from one node to another: on each outline,
 * a small gap off it, along the line between the centres shifted sideways by
 * `offset` (to the arrow's right). Falls back to the centre line when the
 * shifted one would miss a shape.
 */
export function arrowEnds(
  from: ExcalidrawElement,
  to: ExcalidrawElement,
  offset: number,
  via: Point | null = null,
): { start: Point; via: Point | null; end: Point } {
  const a = centreOf(from)
  const b = centreOf(to)
  if (via) {
    const bent = bentEnds(from, to, via)
    if (bent) {
      return bent
    }
  }
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const u = { x: (b.x - a.x) / length, y: (b.y - a.y) / length }
  const normal = { x: -u.y, y: u.x }
  for (const shift of offset ? [offset, 0] : [0]) {
    const start = { x: a.x + normal.x * shift, y: a.y + normal.y * shift }
    const end = { x: b.x + normal.x * shift, y: b.y + normal.y * shift }
    const fromSpan = clipLineToOutline(outlineOf(from), start, end)
    const toSpan = clipLineToOutline(outlineOf(to), start, end)
    if (!fromSpan || !toSpan || fromSpan[1] >= toSpan[0]) {
      continue
    }
    const exit = pointOnLine(start, end, fromSpan[1])
    const entry = pointOnLine(start, end, toSpan[0])
    // Only keep the gaps when the arrow would still be visible between them.
    const gap = (toSpan[0] - fromSpan[1]) * length > ARROW_GAP * 4 ? ARROW_GAP : 0
    return {
      start: { x: exit.x + u.x * gap, y: exit.y + u.y * gap },
      via: null,
      end: { x: entry.x - u.x * gap, y: entry.y - u.y * gap },
    }
  }
  return { start: a, via: null, end: b }
}

/** Ends for an arrow bent through `via`: each leaves its outline heading for the bend. */
function bentEnds(from: ExcalidrawElement, to: ExcalidrawElement, via: Point) {
  const a = centreOf(from)
  const b = centreOf(to)
  const fromSpan = clipLineToOutline(outlineOf(from), a, via)
  const toSpan = clipLineToOutline(outlineOf(to), via, b)
  if (!fromSpan || !toSpan || fromSpan[1] >= 1 || toSpan[0] <= 0) {
    return null
  }
  const exit = pointOnLine(a, via, fromSpan[1])
  const entry = pointOnLine(via, b, toSpan[0])
  const towards = (p: Point, q: Point, distance: number) => {
    const length = Math.hypot(q.x - p.x, q.y - p.y) || 1
    return { x: p.x + ((q.x - p.x) / length) * distance, y: p.y + ((q.y - p.y) / length) * distance }
  }
  return { start: towards(exit, via, ARROW_GAP), via, end: towards(entry, via, ARROW_GAP) }
}

/** A stand-in with the same outline, so the transform binds to it without copying the real element. */
function bindingStandIn(element: ExcalidrawElement) {
  return {
    type: element.type === 'ellipse' || element.type === 'diamond' ? element.type : 'rectangle',
    id: element.id,
    x: element.x,
    y: element.y,
    width: element.width,
    height: element.height,
    angle: element.angle,
  }
}

/**
 * A bound straight arrow between two existing elements. `convertToExcalidrawElements`
 * only binds to shapes in the same call, so it is handed stand-ins carrying
 * the real ids and outlines: Excalidraw then computes `focus` and `gap` itself,
 * exactly as it would for shapes it made. The stand-ins are thrown away; the
 * caller adds the arrow to the real shapes' `boundElements`.
 */
export function buildArrow(
  id: string,
  from: ExcalidrawElement,
  to: ExcalidrawElement,
  options: { offset: number; label: string; via: Point | null },
) {
  const { start, via, end } = arrowEnds(from, to, options.offset, options.via)
  const points: Array<[number, number]> = [[0, 0]]
  if (via) {
    // A middle point makes Excalidraw draw a gentle curve through it (roundness type 2).
    points.push([via.x - start.x, via.y - start.y])
  }
  points.push([end.x - start.x, end.y - start.y])
  const built = convert([
    bindingStandIn(from),
    bindingStandIn(to),
    {
      type: 'arrow',
      id,
      ...ARROW_STYLE,
      x: start.x,
      y: start.y,
      points,
      start: { id: from.id },
      end: { id: to.id },
      label: options.label ? { text: options.label, ...LABEL_FONT } : undefined,
    },
  ])
  const arrow = built.find((element) => element.id === id) as ExcalidrawArrowElement
  const label =
    (built.find((element) => element.type === 'text' && element.containerId === id) as ExcalidrawTextElement | undefined) ??
    null
  return { arrow, label }
}

/** Re-aims an existing arrow as a bound one (straight unless it needs `via`), keeping its id and styling. */
export function rerouteArrow(
  arrow: ExcalidrawArrowElement,
  from: ExcalidrawElement,
  to: ExcalidrawElement,
  route: { offset: number; via: Point | null },
) {
  const { arrow: routed } = buildArrow(arrow.id, from, to, { ...route, label: '' })
  const update: Partial<Mutable<ExcalidrawArrowElement>> & Record<string, unknown> = {
    x: routed.x,
    y: routed.y,
    width: routed.width,
    height: routed.height,
    points: routed.points,
    startBinding: routed.startBinding,
    endBinding: routed.endBinding,
  }
  if (arrow.elbowed) {
    // A free route breaks an elbow arrow's invariants, so it stops being one.
    Object.assign(update, { elbowed: false, fixedSegments: null, startIsSpecial: null, endIsSpecial: null })
  }
  if (routed.points.length > 2 && !arrow.roundness) {
    // A bent route reads as a curve; a sharp corner would look like a mistake.
    update.roundness = { type: 2 }
  }
  return newElementWith(arrow, update as never)
}

/** Where Excalidraw centres an arrow's label: the middle point, or the middle of the middle segment. */
export function arrowLabelCentre(arrow: ExcalidrawArrowElement): Point {
  const { points } = arrow
  const count = points.length
  if (count % 2 === 1) {
    const [x, y] = points[(count - 1) / 2]
    return { x: arrow.x + x, y: arrow.y + y }
  }
  const [x1, y1] = points[count / 2 - 1]
  const [x2, y2] = points[count / 2]
  return { x: arrow.x + (x1 + x2) / 2, y: arrow.y + (y1 + y2) / 2 }
}

/** Puts an existing arrow label back on the arrow's middle. */
export function recentreArrowLabel(arrow: ExcalidrawArrowElement, label: ExcalidrawTextElement) {
  const centre = arrowLabelCentre(arrow)
  return newElementWith(label, { x: centre.x - label.width / 2, y: centre.y - label.height / 2 } as never)
}

/** Changes, adds or removes the label on an arrow that already exists. */
export function relabelArrow(arrow: ExcalidrawArrowElement, current: ExcalidrawTextElement | null, label: string) {
  if (!label) {
    if (!current) {
      return { arrow, label: null, created: false }
    }
    return {
      arrow: newElementWith(arrow, {
        boundElements: (arrow.boundElements ?? []).filter((bound) => bound.id !== current.id),
      } as never),
      label: newElementWith(current, { isDeleted: true } as never),
      created: false,
    }
  }
  const font: Font = current
    ? { fontSize: current.fontSize, fontFamily: current.fontFamily, lineHeight: current.lineHeight }
    : LABEL_FONT
  const size = measureText(label, font)
  const centre = arrowLabelCentre(arrow)
  const placement = {
    text: label,
    originalText: label,
    width: size.width,
    height: size.height,
    x: centre.x - size.width / 2,
    y: centre.y - size.height / 2,
  }
  if (current) {
    return { arrow, label: newElementWith(current, placement as never), created: false }
  }
  const created = {
    ...textElement(label, font, {
      containerId: arrow.id,
      textAlign: 'center',
      verticalAlign: 'middle',
      strokeColor: arrow.strokeColor,
    }),
    ...placement,
  } as ExcalidrawTextElement
  return {
    arrow: newElementWith(arrow, {
      boundElements: [...(arrow.boundElements ?? []), { type: 'text', id: created.id }],
    } as never),
    label: created,
    created: true,
  }
}
