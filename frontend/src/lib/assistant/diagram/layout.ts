import dagre from '@dagrejs/dagre'
import {
  boxAround,
  boxesOverlap,
  centreOf,
  inflate,
  segmentHitsBox,
  unionOf,
  type Box,
  type Point,
} from './geometry'

/**
 * Decides where nodes go. The model never supplies coordinates, so this is
 * the whole of placement: a layered layout (dagre) when there is nothing to
 * fit around, and otherwise putting each new node beside what it connects to,
 * in the direction the drawing already flows, in the first free spot.
 */

/** Flow direction, as dagre spells it. */
export type Direction = 'LR' | 'TB' | 'RL' | 'BT'

export type LayoutNode = {
  id: string
  width: number
  height: number
  /** Where it is now; null for a node that has not been placed yet. */
  box: Box | null
  /** Placed by this pass (made this turn, or everything under arrange). Others stay put. */
  floating: boolean
}

export type LayoutEdge = { from: string; to: string; labelWidth: number; labelHeight: number }

export type Obstacles = {
  boxes: Box[]
  /** Polylines of arrows and lines already on the canvas, in scene coordinates. */
  paths: Point[][]
}

export type LayoutRequest = {
  nodes: LayoutNode[]
  edges: LayoutEdge[]
  obstacles: Obstacles
  /** Lay out every node, ignoring where the fixed ones are (arrange_diagram). */
  arrange: Direction | null
  /** A direction to use instead of inferring one (set once a turn has arranged). */
  direction: Direction | null
  /** Where a diagram with nothing to fit around is centred. */
  anchor: Point
}

const RANK_GAP = 90
const SIBLING_GAP = 50
/** Extra room kept clear around a candidate spot, so new nodes do not crowd old ones. */
const CLEARANCE = 24
/** Space between a label and the nodes on either side of its arrow. */
const LABEL_ROOM = 40
const BLOCK_GAP = 100
const MAX_SIDE_STEPS = 24

/** A frame of reference that turns any direction into "along" (u) and "across" (v). */
type Frame = {
  toFlow(point: Point): Point
  fromFlow(point: Point): Point
  /** Size along and across the flow. */
  extent(width: number, height: number): { along: number; across: number }
}

function frameFor(direction: Direction): Frame {
  switch (direction) {
    case 'LR':
      return {
        toFlow: (p) => ({ x: p.x, y: p.y }),
        fromFlow: (p) => ({ x: p.x, y: p.y }),
        extent: (w, h) => ({ along: w, across: h }),
      }
    case 'RL':
      return {
        toFlow: (p) => ({ x: -p.x, y: p.y }),
        fromFlow: (p) => ({ x: -p.x, y: p.y }),
        extent: (w, h) => ({ along: w, across: h }),
      }
    case 'TB':
      return {
        toFlow: (p) => ({ x: p.y, y: p.x }),
        fromFlow: (p) => ({ x: p.y, y: p.x }),
        extent: (w, h) => ({ along: h, across: w }),
      }
    case 'BT':
      return {
        toFlow: (p) => ({ x: -p.y, y: p.x }),
        fromFlow: (p) => ({ x: p.y, y: -p.x }),
        extent: (w, h) => ({ along: h, across: w }),
      }
  }
}

function isHorizontal(direction: Direction) {
  return direction === 'LR' || direction === 'RL'
}

/**
 * The way most existing arrows point, by vote; left to right when nothing
 * has been drawn to infer it from.
 */
export function inferDirection(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): Direction {
  const boxes = new Map(nodes.filter((node) => !node.floating && node.box).map((node) => [node.id, node.box!]))
  const votes: Record<Direction, number> = { LR: 0, RL: 0, TB: 0, BT: 0 }
  for (const edge of edges) {
    const from = boxes.get(edge.from)
    const to = boxes.get(edge.to)
    if (!from || !to) {
      continue
    }
    const a = centreOf(from)
    const b = centreOf(to)
    const dx = b.x - a.x
    const dy = b.y - a.y
    if (Math.abs(dx) >= Math.abs(dy)) {
      votes[dx >= 0 ? 'LR' : 'RL'] += 1
    } else {
      votes[dy >= 0 ? 'TB' : 'BT'] += 1
    }
  }
  return (['LR', 'TB', 'RL', 'BT'] as const).reduce((best, next) => (votes[next] > votes[best] ? next : best), 'LR')
}

/** Room along the flow that an edge's label needs between its two nodes. */
function labelAlong(edge: LayoutEdge, direction: Direction) {
  if (!edge.labelWidth) {
    return 0
  }
  return (isHorizontal(direction) ? edge.labelWidth : edge.labelHeight) + LABEL_ROOM
}

/** Dagre's layered layout; returns node centres, in dagre's own coordinates. */
function layered(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], direction: Direction) {
  const graph = new dagre.graphlib.Graph()
  graph.setGraph({ rankdir: direction, nodesep: SIBLING_GAP, ranksep: RANK_GAP, edgesep: 20, marginx: 0, marginy: 0 })
  graph.setDefaultEdgeLabel(() => ({}))
  // Keys follow insertion order rather than element ids, so the same graph always lays out the same way.
  const keyOf = new Map(nodes.map((node, index) => [node.id, `k${index}`]))
  nodes.forEach((node) => graph.setNode(keyOf.get(node.id)!, { width: node.width, height: node.height }))
  for (const edge of edges) {
    const from = keyOf.get(edge.from)
    const to = keyOf.get(edge.to)
    if (from && to && from !== to) {
      graph.setEdge(from, to, { width: edge.labelWidth, height: edge.labelHeight, labelpos: 'c' })
    }
  }
  dagre.layout(graph)
  const centres = new Map<string, Point>()
  for (const node of nodes) {
    const placed = graph.node(keyOf.get(node.id)!)
    centres.set(node.id, { x: placed.x ?? 0, y: placed.y ?? 0 })
  }
  return centres
}

/** Lays `nodes` out as one block, with the block's centre at `centre`. Returns top-left corners. */
function layoutBlock(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], direction: Direction, centre: Point) {
  const centres = layered(nodes, edges, direction)
  const boxes = nodes.map((node) => boxAround(centres.get(node.id)!, node.width, node.height))
  const bounds = unionOf(boxes)!
  const shift = { x: centre.x - (bounds.x + bounds.width / 2), y: centre.y - (bounds.y + bounds.height / 2) }
  const placed = new Map<string, Box>()
  nodes.forEach((node, index) => {
    const box = boxes[index]
    placed.set(node.id, { ...box, x: box.x + shift.x, y: box.y + shift.y })
  })
  return placed
}

function shiftBlock(block: Map<string, Box>, dx: number, dy: number) {
  for (const [id, box] of block) {
    block.set(id, { ...box, x: box.x + dx, y: box.y + dy })
  }
}

function hitsObstacles(box: Box, obstacles: Obstacles) {
  const padded = inflate(box, CLEARANCE)
  if (obstacles.boxes.some((other) => boxesOverlap(padded, other))) {
    return true
  }
  const near = inflate(box, CLEARANCE / 2)
  return obstacles.paths.some((path) => path.some((point, index) => index > 0 && segmentHitsBox(path[index - 1], point, near)))
}

/**
 * Puts a block that connects to nothing on the canvas just past the existing
 * content: below it when the flow runs sideways, to its right when it runs
 * down, starting level with the content's leading edge.
 */
function placeBlockOutside(block: Map<string, Box>, obstacles: Obstacles, direction: Direction) {
  const content = unionOf(obstacles.boxes)
  const bounds = unionOf([...block.values()])
  if (!content || !bounds) {
    return
  }
  if (isHorizontal(direction)) {
    shiftBlock(block, content.x - bounds.x, content.y + content.height + BLOCK_GAP - bounds.y)
  } else {
    shiftBlock(block, content.x + content.width + BLOCK_GAP - bounds.x, content.y - bounds.y)
  }
}

/** Splits `nodes` into groups connected by `edges`, keeping the input order. */
function components(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]) {
  const ids = new Set(nodes.map((node) => node.id))
  const neighbours = new Map<string, string[]>(nodes.map((node) => [node.id, []]))
  for (const edge of edges) {
    if (ids.has(edge.from) && ids.has(edge.to)) {
      neighbours.get(edge.from)!.push(edge.to)
      neighbours.get(edge.to)!.push(edge.from)
    }
  }
  const seen = new Set<string>()
  const groups: LayoutNode[][] = []
  for (const node of nodes) {
    if (seen.has(node.id)) {
      continue
    }
    const group = new Set<string>([node.id])
    const queue = [node.id]
    seen.add(node.id)
    while (queue.length) {
      for (const next of neighbours.get(queue.shift()!)!) {
        if (!seen.has(next)) {
          seen.add(next)
          group.add(next)
          queue.push(next)
        }
      }
    }
    groups.push(nodes.filter((candidate) => group.has(candidate.id)))
  }
  return groups
}

/**
 * Where a node goes when it joins what is already placed: after its
 * predecessors along the flow (or before its successors), level with them
 * across it, then stepped sideways until nothing is in the way.
 */
function placeBeside(
  node: LayoutNode,
  edges: readonly LayoutEdge[],
  placed: Map<string, Box>,
  obstacles: Obstacles,
  direction: Direction,
) {
  const frame = frameFor(direction)
  const size = frame.extent(node.width, node.height)
  const flowBox = (box: Box) => {
    const c = frame.toFlow(centreOf(box))
    const e = frame.extent(box.width, box.height)
    return { u: c.x, v: c.y, along: e.along, across: e.across }
  }

  const afterTargets: number[] = []
  const beforeTargets: number[] = []
  const across: number[] = []
  for (const edge of edges) {
    if (edge.to === node.id && placed.has(edge.from)) {
      const p = flowBox(placed.get(edge.from)!)
      afterTargets.push(p.u + p.along / 2 + Math.max(RANK_GAP, labelAlong(edge, direction)) + size.along / 2)
      across.push(p.v)
    }
    if (edge.from === node.id && placed.has(edge.to)) {
      const s = flowBox(placed.get(edge.to)!)
      beforeTargets.push(s.u - s.along / 2 - Math.max(RANK_GAP, labelAlong(edge, direction)) - size.along / 2)
      across.push(s.v)
    }
  }

  let u: number
  if (afterTargets.length && beforeTargets.length) {
    u = (Math.max(...afterTargets) + Math.min(...beforeTargets)) / 2
  } else if (afterTargets.length) {
    u = Math.max(...afterTargets)
  } else {
    u = Math.min(...beforeTargets)
  }
  const v = across.reduce((sum, value) => sum + value, 0) / across.length
  const step = size.across + SIBLING_GAP

  const candidateAt = (alongShift: number, sideSteps: number) => {
    const centre = frame.fromFlow({ x: u + alongShift, y: v + sideSteps * step })
    return boxAround(centre, node.width, node.height)
  }
  // Try the spot itself, then alternate sides one step further out; if a whole
  // column is blocked, move one rank further along and try again.
  for (let rank = 0; rank < 4; rank += 1) {
    const alongShift = rank * (size.along + RANK_GAP)
    for (let index = 0; index <= MAX_SIDE_STEPS * 2; index += 1) {
      const sideSteps = index === 0 ? 0 : index % 2 === 1 ? (index + 1) / 2 : -index / 2
      const candidate = candidateAt(alongShift, sideSteps)
      if (!hitsObstacles(candidate, obstacles)) {
        return candidate
      }
    }
  }
  return candidateAt(0, MAX_SIDE_STEPS + 1)
}

/**
 * Positions for every node this pass is allowed to move, as boxes. Nodes not
 * in the result stay where they are.
 */
export function layoutDiagram(request: LayoutRequest): Map<string, Box> {
  const { nodes, edges, obstacles } = request
  const floating = nodes.filter((node) => node.floating || request.arrange)
  if (!floating.length) {
    return new Map()
  }

  if (request.arrange) {
    const current = unionOf(nodes.filter((node) => node.box && !node.floating).map((node) => node.box!))
    const centre = current ? centreOf(current) : request.anchor
    return layoutBlock(nodes, edges, request.arrange, centre)
  }

  const fixed = nodes.filter((node) => !node.floating && node.box)
  const direction = request.direction ?? inferDirection(nodes, edges)
  const blockObstacles: Obstacles = { boxes: [...obstacles.boxes], paths: [...obstacles.paths] }

  if (!fixed.length) {
    const block = layoutBlock(floating, edges, direction, request.anchor)
    if ([...block.values()].some((box) => hitsObstacles(box, obstacles))) {
      placeBlockOutside(block, obstacles, direction)
    }
    return block
  }

  // Grow outwards from what is already there, one node at a time, in the order they were made.
  const placed = new Map<string, Box>(fixed.map((node) => [node.id, node.box!]))
  const result = new Map<string, Box>()
  const pending = [...floating]
  const touchesPlaced = (node: LayoutNode) =>
    edges.some((edge) => (edge.to === node.id && placed.has(edge.from)) || (edge.from === node.id && placed.has(edge.to)))

  for (;;) {
    const index = pending.findIndex(touchesPlaced)
    if (index === -1) {
      break
    }
    const [node] = pending.splice(index, 1)
    const box = placeBeside(node, edges, placed, blockObstacles, direction)
    placed.set(node.id, box)
    result.set(node.id, box)
    blockObstacles.boxes.push(box)
    // Its arrows will be drawn centre to centre; keep later nodes off them.
    for (const edge of edges) {
      const other = edge.from === node.id ? edge.to : edge.to === node.id ? edge.from : null
      if (other && placed.has(other) && other !== node.id) {
        blockObstacles.paths.push([centreOf(box), centreOf(placed.get(other)!)])
      }
    }
  }

  // Whatever is left connects to nothing that is placed: lay each group out on its own, outside the drawing.
  for (const group of components(pending, edges)) {
    const block = layoutBlock(group, edges, direction, { x: 0, y: 0 })
    placeBlockOutside(block, blockObstacles, direction)
    for (const [id, box] of block) {
      result.set(id, box)
      blockObstacles.boxes.push(box)
    }
  }
  return result
}
