/**
 * Runs inside the browser for `assistant-engine.spec.ts`: helpers that drive
 * the diagram engine and inspect what it returns. Served by the Vite dev server
 * like any source file, so it can import the engine and Excalidraw directly.
 */
import { serializeAsJSON } from '@excalidraw/excalidraw'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import { createDiagramSession, DIAGRAM_SYSTEM_PROMPT, DIAGRAM_TOOLS } from '../../src/lib/assistant/diagram/index'
import type { AssistantToolCall, DiagramSession } from '../../src/lib/assistant/types'
import { readExcaliburCustomData } from '../../src/lib/symbolIndex'
import { ensureExcalidrawFontsLoaded } from '../../src/lib/textRefit'

export { createDiagramSession, DIAGRAM_SYSTEM_PROMPT, DIAGRAM_TOOLS, ensureExcalidrawFontsLoaded, serializeAsJSON }

type AnyElement = ExcalidrawElement & Record<string, unknown>

export const CENTRE = { x: 400, y: 300 }

let callCounter = 0
/** One tool call, with a fresh call id. */
export function call(name: string, input: unknown): AssistantToolCall {
  callCounter += 1
  return { id: `call-${callCounter}`, name, input }
}

export function live(elements: readonly ExcalidrawElement[]) {
  return elements.filter((element) => !element.isDeleted) as AnyElement[]
}

/** The text bound to a shape or arrow, if any. */
export function labelOf(elements: readonly ExcalidrawElement[], ownerId: string) {
  const text = live(elements).find((element) => element.type === 'text' && element.containerId === ownerId)
  return text ? String(text.originalText ?? text.text) : ''
}

/** The live shape whose bound label reads `label`. */
export function nodeByLabel(elements: readonly ExcalidrawElement[], label: string) {
  const text = live(elements).find(
    (element) => element.type === 'text' && element.originalText === label && element.containerId,
  )
  return live(elements).find((element) => element.id === text?.containerId) ?? null
}

export function shapes(elements: readonly ExcalidrawElement[]) {
  return live(elements).filter((element) => ['rectangle', 'ellipse', 'diamond'].includes(element.type))
}

export function arrows(elements: readonly ExcalidrawElement[]) {
  return live(elements).filter((element) => element.type === 'arrow') as Array<
    AnyElement & {
      points: [number, number][]
      startBinding: { elementId: string; focus: number; gap: number } | null
      endBinding: { elementId: string; focus: number; gap: number } | null
      endArrowhead: string | null
    }
  >
}

export function centre(element: { x: number; y: number; width: number; height: number }) {
  return { x: element.x + element.width / 2, y: element.y + element.height / 2 }
}

export function arrowPoint(arrow: ReturnType<typeof arrows>[number], end: 'start' | 'end') {
  const point = end === 'start' ? arrow.points[0] : arrow.points[arrow.points.length - 1]
  return { x: arrow.x + point[0], y: arrow.y + point[1] }
}

/** Arrows as "from label → to label", by their bindings. */
export function links(elements: readonly ExcalidrawElement[]) {
  const byId = new Map(live(elements).map((element) => [element.id, element]))
  return arrows(elements)
    .map((arrow) => {
      const from = arrow.startBinding ? byId.get(arrow.startBinding.elementId) : undefined
      const to = arrow.endBinding ? byId.get(arrow.endBinding.elementId) : undefined
      const name = (element: AnyElement | undefined) =>
        !element ? '?' : element.type === 'text' ? String(element.text) : labelOf(elements, element.id)
      const label = labelOf(elements, arrow.id)
      return `${name(from)} → ${name(to)}${label ? ` [${label}]` : ''}`
    })
    .sort()
}

/**
 * Every way the bindings could disagree: an arrow bound to something missing
 * or not listing it back, a `boundElements` entry pointing at nothing, a bound
 * label whose container does not list it.
 */
export function bindingProblems(elements: readonly ExcalidrawElement[]) {
  const problems: string[] = []
  const byId = new Map(live(elements).map((element) => [element.id, element]))
  for (const arrow of arrows(elements)) {
    for (const binding of [arrow.startBinding, arrow.endBinding]) {
      if (!binding) {
        continue
      }
      const target = byId.get(binding.elementId)
      if (!target) {
        problems.push(`${arrow.id} is bound to missing ${binding.elementId}`)
      } else if (!target.boundElements?.some((bound) => bound.id === arrow.id && bound.type === 'arrow')) {
        problems.push(`${target.id} does not list arrow ${arrow.id}`)
      }
    }
  }
  for (const element of live(elements)) {
    for (const bound of element.boundElements ?? []) {
      const target = byId.get(bound.id)
      if (!target) {
        problems.push(`${element.id} lists missing ${bound.id}`)
        continue
      }
      if (bound.type === 'text' && (target as AnyElement).containerId !== element.id) {
        problems.push(`${element.id} lists text ${bound.id} that is not in it`)
      }
      if (
        bound.type === 'arrow' &&
        (target as AnyElement & { startBinding?: { elementId: string } }).startBinding?.elementId !== element.id &&
        (target as AnyElement & { endBinding?: { elementId: string } }).endBinding?.elementId !== element.id
      ) {
        problems.push(`${element.id} lists arrow ${bound.id} that is not bound to it`)
      }
    }
    if (element.type === 'text' && element.containerId) {
      const container = byId.get(String(element.containerId))
      if (container && !container.boundElements?.some((bound) => bound.id === element.id)) {
        problems.push(`${container.id} does not list its label ${element.id}`)
      }
    }
  }
  return problems
}

/** Pairs of visible shapes whose boxes overlap. */
export function overlappingShapes(elements: readonly ExcalidrawElement[]) {
  const boxes = shapes(elements)
  const hits: string[] = []
  for (let a = 0; a < boxes.length; a += 1) {
    for (let b = a + 1; b < boxes.length; b += 1) {
      const p = boxes[a]
      const q = boxes[b]
      if (p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height) {
        hits.push(`${labelOf(elements, p.id)} / ${labelOf(elements, q.id)}`)
      }
    }
  }
  return hits
}

/** Fractional indices must strictly increase through the array, or Excalidraw refuses the scene. */
export function indicesInOrder(elements: readonly ExcalidrawElement[]) {
  for (let index = 1; index < elements.length; index += 1) {
    const a = elements[index - 1].index
    const b = elements[index].index
    if (typeof a !== 'string' || typeof b !== 'string' || !(a < b)) {
      return false
    }
  }
  return true
}

/**
 * How far an arrow's end is from the outline of the shape it is bound to:
 * positive outside, so a small positive gap is what a well-placed end shows.
 */
export function gapToOutline(element: AnyElement, point: { x: number; y: number }) {
  const c = centre(element)
  const dx = point.x - c.x
  const dy = point.y - c.y
  const rx = element.width / 2
  const ry = element.height / 2
  const distance = Math.hypot(dx, dy)
  // Scale factor that puts the point on the outline along the ray from the centre.
  let k: number
  if (element.type === 'ellipse') {
    k = 1 / Math.sqrt((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry))
  } else if (element.type === 'diamond') {
    k = 1 / (Math.abs(dx) / rx + Math.abs(dy) / ry)
  } else {
    k = 1 / Math.max(Math.abs(dx) / rx, Math.abs(dy) / ry)
  }
  return distance - distance * k
}

/** Deep-freezes a scene so any mutation by the engine throws. */
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      freeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/** Runs one apply on a fresh turn, as a single model step would. */
export function step(session: DiagramSession, elements: readonly ExcalidrawElement[], calls: AssistantToolCall[]) {
  return session.beginTurn().apply(elements, calls, { viewportCenter: CENTRE })
}

/** The landing → sign-in → dashboard request, as one step of calls. */
export function signInFlowCalls() {
  return [
    call('add_node', { id: 'landing', label: 'Landing page', shape: 'rectangle' }),
    call('add_node', { id: 'sign-in', label: 'Sign-in', shape: 'rectangle' }),
    call('add_node', { id: 'dashboard', label: 'Dashboard home', shape: 'rectangle' }),
    call('connect', { from: 'landing', to: 'sign-in', label: '' }),
    call('connect', { from: 'sign-in', to: 'dashboard', label: 'after sign-in' }),
  ]
}

/** Shapes relative to the first one, so two layouts can be compared wherever they sit. */
export function relativeLayout(elements: readonly ExcalidrawElement[]) {
  const list = shapes(elements)
  const origin = list[0]
  return list.map((element) => ({
    label: labelOf(elements, element.id),
    x: Math.round(element.x - origin.x),
    y: Math.round(element.y - origin.y),
    width: Math.round(element.width),
    height: Math.round(element.height),
  }))
}

export function stampOf(element: unknown) {
  return readExcaliburCustomData(element)
}

export function toFile(elements: readonly ExcalidrawElement[]) {
  return serializeAsJSON(elements, {}, {}, 'local')
}
