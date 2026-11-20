import { getCommonBounds, newElementWith } from '@excalidraw/excalidraw'
import type {
  ExcalidrawArrowElement,
  ExcalidrawElement,
  ExcalidrawTextElement,
} from '@excalidraw/excalidraw/element/types'
import {
  buildArrow,
  buildNode,
  measureText,
  moveNode,
  recentreArrowLabel,
  relabelArrow,
  relabelContainer,
  rerouteArrow,
  retext,
  unlabelContainer,
} from './elements'
import { centreOf, findDetour, inflate, type Box, type Point } from './geometry'
import { indicesAfter } from './ids'
import { layoutDiagram, type Direction, type LayoutEdge, type LayoutNode, type Obstacles } from './layout'
import type { Draft, DraftEdge } from './operations'
import { boxOf, type SceneGraph } from './scene'

/**
 * Turns the difference between the scene's graph and the draft the calls
 * produced into element changes: deletions (with their bindings cleaned up),
 * relabels, new shapes, placement, and the arrows that have to follow.
 *
 * Every existing element that changes is replaced through `newElementWith`,
 * so it is a new object with `version`, `versionNonce` and `updated` bumped:
 * Excalidraw repaints by version and its undo history diffs by it too.
 */

export type MaterializeRequest = {
  elements: readonly ExcalidrawElement[]
  graph: SceneGraph
  draft: Draft
  /** Element ids of the nodes this turn created that are still in the draft; they may be re-placed. */
  floating: ReadonlySet<string>
  direction: Direction | null
  anchor: Point
}

/** How far apart two arrows between the same pair (one each way) are drawn. */
const PAIR_OFFSET = 16
/** How far an arrow keeps off nodes it passes on its way, before it bends around them. */
const DETOUR_CLEARANCE = 6

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

function isArrow(element: ExcalidrawElement | undefined): element is ExcalidrawArrowElement {
  return element?.type === 'arrow'
}

function sameBox(a: Box, b: Box) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function materialize(request: MaterializeRequest) {
  const { elements, graph, draft, floating } = request
  const work = new Map<string, ExcalidrawElement>(elements.map((element) => [element.id, element]))
  const appended: string[] = []
  const put = (element: ExcalidrawElement) => work.set(element.id, element)
  const add = (element: ExcalidrawElement) => {
    work.set(element.id, element)
    appended.push(element.id)
  }
  const get = (id: string) => work.get(id)!
  const deleteElement = (id: string) => {
    const element = work.get(id)
    if (element && !element.isDeleted) {
      put(newElementWith(element, { isDeleted: true }))
    }
  }

  /** The current label element of each node and arrow, as it changes below. */
  const labelOf = new Map<string, string | null>()
  for (const node of graph.nodes) {
    labelOf.set(node.id, node.labelElement?.id ?? null)
  }
  for (const connection of graph.connections) {
    labelOf.set(connection.arrowId, connection.labelElement?.id ?? null)
  }
  const labelElement = (ownerId: string) => {
    const id = labelOf.get(ownerId)
    return id ? (get(id) as ExcalidrawTextElement) : null
  }

  // 1. Deletions, and the bindings that pointed at what was deleted.
  const deleted = new Set<string>()
  for (const node of graph.nodes) {
    if (!draft.nodes.has(node.id)) {
      deleted.add(node.id)
      if (node.labelElement) {
        deleted.add(node.labelElement.id)
      }
    }
  }
  const keptArrows = new Set(draft.edges.map((edge) => edge.arrowId))
  for (const connection of graph.connections) {
    if (!keptArrows.has(connection.arrowId)) {
      deleted.add(connection.arrowId)
      if (connection.labelElement) {
        deleted.add(connection.labelElement.id)
      }
    }
  }
  deleted.forEach(deleteElement)
  if (deleted.size) {
    for (const element of graph.live.values()) {
      if (deleted.has(element.id)) {
        continue
      }
      const current = get(element.id)
      const update: Record<string, unknown> = {}
      if (current.boundElements?.some((bound) => deleted.has(bound.id))) {
        update.boundElements = current.boundElements.filter((bound) => !deleted.has(bound.id))
      }
      if (isArrow(current)) {
        // An arrow that outlives the node it was bound to comes loose, as it does when Excalidraw deletes a shape.
        if (current.startBinding && deleted.has(current.startBinding.elementId)) {
          update.startBinding = null
        }
        if (current.endBinding && deleted.has(current.endBinding.elementId)) {
          update.endBinding = null
        }
      }
      if (Object.keys(update).length) {
        put(newElementWith(current, update as never))
      }
    }
  }

  // 2. Relabelled nodes that were already in the scene.
  for (const node of draft.nodes.values()) {
    const before = graph.nodeById.get(node.id)
    if (node.isNew || !before || before.label === node.label) {
      continue
    }
    const element = get(node.id)
    if (element.type === 'text') {
      put(retext(element as ExcalidrawTextElement, node.label))
      continue
    }
    const current = labelElement(node.id)
    if (!node.label) {
      if (current) {
        const result = unlabelContainer(element, current)
        put(result.container)
        put(result.label)
        labelOf.set(node.id, null)
      }
      continue
    }
    const result = relabelContainer(element, current, node.label, floating.has(node.id))
    put(result.container)
    if (result.created) {
      add(result.label)
    } else {
      put(result.label)
    }
    labelOf.set(node.id, result.label.id)
  }

  // 3. New nodes, built at the origin for now.
  for (const node of draft.nodes.values()) {
    if (!node.isNew || node.shape === 'text') {
      continue
    }
    const { container, text } = buildNode(node.id, node.shape, node.label)
    add(container)
    if (text) {
      add(text)
    }
    labelOf.set(node.id, text?.id ?? null)
  }

  // 4. Placement.
  const isFloating = (id: string) => floating.has(id) || !!draft.nodes.get(id)?.isNew
  const layoutNodes: LayoutNode[] = [...draft.nodes.values()].map((node) => {
    const element = get(node.id)
    return {
      id: node.id,
      width: element.width,
      height: element.height,
      box: node.isNew ? null : boxOf(element),
      floating: isFloating(node.id),
    }
  })
  const layoutEdges: LayoutEdge[] = draft.edges.map((edge) => {
    const before = graph.connections.find((connection) => connection.arrowId === edge.arrowId)
    const size =
      before?.labelElement && before.label === edge.label
        ? { width: before.labelElement.width, height: before.labelElement.height }
        : measureText(edge.label)
    return { from: edge.from, to: edge.to, labelWidth: size.width, labelHeight: size.height }
  })
  const placements = layoutDiagram({
    nodes: layoutNodes,
    edges: layoutEdges,
    obstacles: request.draft.arrange ? { boxes: [], paths: [] } : collectObstacles(work, draft, isFloating),
    arrange: draft.arrange,
    direction: request.direction,
    anchor: request.anchor,
  })
  for (const [id, box] of placements) {
    const element = get(id)
    if (element.x === box.x && element.y === box.y) {
      continue
    }
    const moved = moveNode(element, labelElement(id), { x: box.x, y: box.y })
    put(moved.container)
    if (moved.label) {
      put(moved.label)
    }
  }

  /** Nodes whose box is not what it was when the call came in (new ones included). */
  const reshaped = new Set<string>()
  for (const node of draft.nodes.values()) {
    const before = graph.nodeById.get(node.id)
    if (!before || !sameBox(boxOf(before.element), boxOf(get(node.id)))) {
      reshaped.add(node.id)
    }
  }

  // 5. Arrows: new ones, ones whose ends moved, and changed labels.
  const ensureBound = (nodeId: string, arrowId: string) => {
    const element = get(nodeId)
    if (!element.boundElements?.some((bound) => bound.id === arrowId)) {
      put(newElementWith(element, { boundElements: [...(element.boundElements ?? []), { id: arrowId, type: 'arrow' }] }))
    }
  }
  const unbind = (elementId: string | undefined, arrowId: string, keep: readonly string[]) => {
    const element = elementId ? work.get(elementId) : undefined
    if (element && !keep.includes(element.id) && element.boundElements?.some((bound) => bound.id === arrowId)) {
      put(newElementWith(element, { boundElements: element.boundElements.filter((bound) => bound.id !== arrowId) }))
    }
  }

  const nodeBoxes = [...draft.nodes.keys()].map((id) => ({ id, box: inflate(boxOf(get(id)), DETOUR_CLEARANCE) }))
  const routeFor = (edge: DraftEdge, from: ExcalidrawElement, to: ExcalidrawElement) => {
    const others = nodeBoxes.filter((entry) => entry.id !== edge.from && entry.id !== edge.to).map((entry) => entry.box)
    const via = findDetour(centreOf(boxOf(from)), centreOf(boxOf(to)), others)
    // A bent arrow already clears its twin going the other way, so it needs no sideways shift.
    return { offset: via ? 0 : pairOffset(edge, draft.edges, from, to), via }
  }

  for (const edge of draft.edges) {
    const from = get(edge.from)
    const to = get(edge.to)
    if (edge.isNew) {
      const { arrow, label } = buildArrow(edge.arrowId, from, to, { ...routeFor(edge, from, to), label: edge.label })
      add(arrow)
      if (label) {
        add(label)
      }
      labelOf.set(edge.arrowId, label?.id ?? null)
      ensureBound(edge.from, edge.arrowId)
      ensureBound(edge.to, edge.arrowId)
      continue
    }

    let arrow = get(edge.arrowId) as ExcalidrawArrowElement
    const before = graph.connections.find((connection) => connection.arrowId === edge.arrowId)!
    const endsChanged = reshaped.has(edge.from) || reshaped.has(edge.to)
    // A hand-drawn bend is only straightened by an explicit re-layout.
    const routable = !!draft.arrange || arrow.points.length === 2 || isFloating(edge.from) || isFloating(edge.to)
    const reroute = !!draft.arrange || (endsChanged && routable)
    if (reroute) {
      const previous = [arrow.startBinding?.elementId, arrow.endBinding?.elementId]
      arrow = rerouteArrow(arrow, from, to, routeFor(edge, from, to))
      put(arrow)
      ensureBound(edge.from, edge.arrowId)
      ensureBound(edge.to, edge.arrowId)
      previous.forEach((id) => unbind(id, edge.arrowId, [edge.from, edge.to]))
    }
    if (before.label !== edge.label) {
      const result = relabelArrow(arrow, labelElement(edge.arrowId), edge.label)
      put(result.arrow)
      if (result.label) {
        if (result.created) {
          add(result.label)
        } else {
          put(result.label)
        }
      }
      labelOf.set(edge.arrowId, edge.label ? (result.label?.id ?? null) : null)
    } else if (reroute) {
      const label = labelElement(edge.arrowId)
      if (label) {
        put(recentreArrowLabel(arrow, label))
      }
    }
  }

  // 6. Arrows that are bound to a node that moved but are not connections follow it at that end.
  const connectionArrows = new Set(draft.edges.map((edge) => edge.arrowId))
  for (const element of work.values()) {
    if (!isArrow(element) || element.isDeleted || connectionArrows.has(element.id)) {
      continue
    }
    const shifted = followMovedEnds(element, (id) => {
      const before = graph.nodeById.get(id)
      if (!before || !draft.nodes.has(id)) {
        return null
      }
      const a = centreOf(boxOf(before.element))
      const b = centreOf(boxOf(get(id)))
      return a.x === b.x && a.y === b.y ? null : { x: b.x - a.x, y: b.y - a.y }
    })
    if (shifted) {
      put(shifted)
    }
  }

  // 7. The next scene: everything in its old place, then the new elements in order.
  const changed = appended.length > 0 || elements.some((element) => work.get(element.id) !== element)
  if (!changed) {
    return { elements, changed: false }
  }
  const indices = indicesAfter(elements, appended.length)
  const next = elements.map((element) => work.get(element.id)!)
  appended.forEach((id, index) => {
    next.push({ ...get(id), index: indices[index] } as ExcalidrawElement)
  })
  return { elements: next, changed: true }
}

/**
 * Two arrows between the same pair, one each way, are drawn side by side
 * rather than on top of each other: each is shifted to its own right. With
 * labels, they are pushed apart far enough for the labels to clear.
 */
function pairOffset(edge: DraftEdge, edges: readonly DraftEdge[], from: ExcalidrawElement, to: ExcalidrawElement) {
  const reverse = edges.find((other) => other.from === edge.to && other.to === edge.from)
  if (!reverse) {
    return 0
  }
  const a = centreOf(boxOf(from))
  const b = centreOf(boxOf(to))
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const normal = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length }
  let offset = PAIR_OFFSET
  for (const label of [edge.label, reverse.label]) {
    if (label) {
      const size = measureText(label)
      // Half the label's extent across the arrow, plus a little air.
      offset = Math.max(offset, (Math.abs(normal.x) * size.width + Math.abs(normal.y) * size.height) / 2 + 6)
    }
  }
  return offset
}

/** Moves the bound ends of a loose arrow by however far their node moved. */
function followMovedEnds(arrow: ExcalidrawArrowElement, deltaOf: (id: string) => Point | null) {
  const startDelta = arrow.startBinding ? deltaOf(arrow.startBinding.elementId) : null
  const endDelta = arrow.endBinding ? deltaOf(arrow.endBinding.elementId) : null
  if (!startDelta && !endDelta) {
    return null
  }
  const points = arrow.points.map(([x, y]) => [x, y] as [number, number])
  if (startDelta) {
    points[0] = [points[0][0] + startDelta.x, points[0][1] + startDelta.y]
  }
  if (endDelta) {
    const last = points.length - 1
    points[last] = [points[last][0] + endDelta.x, points[last][1] + endDelta.y]
  }
  // Excalidraw keeps the first point at the origin of the arrow's own coordinates.
  const [ox, oy] = points[0]
  const normalised = points.map(([x, y]) => [x - ox, y - oy] as [number, number])
  const xs = normalised.map(([x]) => x)
  const ys = normalised.map(([, y]) => y)
  const update: Partial<Mutable<ExcalidrawArrowElement>> = {
    x: arrow.x + ox,
    y: arrow.y + oy,
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  }
  return newElementWith(arrow, { ...update, points: normalised } as never)
}

/**
 * What a new node must not land on: every visible element except the ones
 * being re-placed (and the arrows and labels that go with them). Frames are
 * left out, since a diagram inside a frame should still grow inside it.
 */
function collectObstacles(
  work: ReadonlyMap<string, ExcalidrawElement>,
  draft: Draft,
  isFloating: (id: string) => boolean,
): Obstacles {
  const moving = new Set<string>()
  for (const node of draft.nodes.values()) {
    if (isFloating(node.id)) {
      moving.add(node.id)
    }
  }
  for (const edge of draft.edges) {
    if (moving.has(edge.from) || moving.has(edge.to)) {
      moving.add(edge.arrowId)
    }
  }
  const boxes: Box[] = []
  const paths: Point[][] = []
  for (const element of work.values()) {
    if (element.isDeleted || moving.has(element.id) || element.type === 'frame' || element.type === 'magicframe') {
      continue
    }
    if (element.type === 'selection') {
      continue
    }
    if (element.type === 'text' && element.containerId) {
      const owner = work.get(element.containerId)
      // A shape's label is inside the shape's box already; an arrow's label counts on its own.
      if (!owner || owner.isDeleted || owner.type !== 'arrow' || moving.has(owner.id)) {
        continue
      }
    }
    if (element.type === 'arrow' || element.type === 'line') {
      if (
        isArrow(element) &&
        ((element.startBinding && moving.has(element.startBinding.elementId)) ||
          (element.endBinding && moving.has(element.endBinding.elementId)))
      ) {
        continue
      }
      paths.push(element.points.map(([x, y]) => ({ x: element.x + x, y: element.y + y })))
      continue
    }
    const [minX, minY, maxX, maxY] = getCommonBounds([element])
    boxes.push({ x: minX, y: minY, width: maxX - minX, height: maxY - minY })
  }
  return { boxes, paths }
}
