/**
 * Plain 2D helpers for placing nodes and aiming arrows. Everything here works
 * on numbers only, so it can be reasoned about without Excalidraw in the way.
 */

export type Point = { x: number; y: number }
export type Box = { x: number; y: number; width: number; height: number }

/** The outline an arrow end should land on. Free text is treated as its box, as Excalidraw does. */
export type Outline = Box & { type: 'rectangle' | 'ellipse' | 'diamond' | 'text'; angle: number }

export function centreOf(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

export function boxAround(centre: Point, width: number, height: number): Box {
  return { x: centre.x - width / 2, y: centre.y - height / 2, width, height }
}

export function inflate(box: Box, margin: number): Box {
  return { x: box.x - margin, y: box.y - margin, width: box.width + margin * 2, height: box.height + margin * 2 }
}

export function unionOf(boxes: readonly Box[]): Box | null {
  if (!boxes.length) {
    return null
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const box of boxes) {
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

export function boxesOverlap(a: Box, b: Box) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/** Whether the segment a→b passes through the box (Liang–Barsky clipping). */
export function segmentHitsBox(a: Point, b: Point, box: Box) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  let t0 = 0
  let t1 = 1
  const edges: Array<[number, number]> = [
    [-dx, a.x - box.x],
    [dx, box.x + box.width - a.x],
    [-dy, a.y - box.y],
    [dy, box.y + box.height - a.y],
  ]
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) {
        return false
      }
      continue
    }
    const t = q / p
    if (p < 0) {
      t0 = Math.max(t0, t)
    } else {
      t1 = Math.min(t1, t)
    }
    if (t0 > t1) {
      return false
    }
  }
  return true
}

/** How far a point is from the edge of a box: zero on it, positive both inside and out. */
export function distanceToBoxEdge(point: Point, box: Box) {
  const inside =
    point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height
  if (inside) {
    return Math.min(point.x - box.x, box.x + box.width - point.x, point.y - box.y, box.y + box.height - point.y)
  }
  const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width))
  const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height))
  return Math.hypot(dx, dy)
}

function rotate(point: Point, centre: Point, angle: number): Point {
  if (!angle) {
    return point
  }
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const dx = point.x - centre.x
  const dy = point.y - centre.y
  return { x: centre.x + dx * cos - dy * sin, y: centre.y + dx * sin + dy * cos }
}

function polygonOf(shape: Outline): Point[] {
  const { x, y, width: w, height: h } = shape
  if (shape.type === 'diamond') {
    return [
      { x: x + w / 2, y },
      { x: x + w, y: y + h / 2 },
      { x: x + w / 2, y: y + h },
      { x, y: y + h / 2 },
    ]
  }
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ]
}

/**
 * The parameter range `[enter, exit]` over which the line `a + t·(b − a)` is
 * inside the outline, or null when the line misses it. Working in `t` keeps the
 * answer independent of rotation, which is undone before clipping.
 */
export function clipLineToOutline(shape: Outline, a: Point, b: Point): [number, number] | null {
  const centre = centreOf(shape)
  const la = rotate(a, centre, -shape.angle)
  const lb = rotate(b, centre, -shape.angle)
  const d = { x: lb.x - la.x, y: lb.y - la.y }

  if (shape.type === 'ellipse') {
    const rx = shape.width / 2
    const ry = shape.height / 2
    if (rx <= 0 || ry <= 0) {
      return null
    }
    const px = (la.x - centre.x) / rx
    const py = (la.y - centre.y) / ry
    const dx = d.x / rx
    const dy = d.y / ry
    const qa = dx * dx + dy * dy
    const qb = 2 * (px * dx + py * dy)
    const qc = px * px + py * py - 1
    const disc = qb * qb - 4 * qa * qc
    if (qa === 0 || disc < 0) {
      return null
    }
    const root = Math.sqrt(disc)
    return [(-qb - root) / (2 * qa), (-qb + root) / (2 * qa)]
  }

  // Cyrus–Beck against the convex outline (a box, or a diamond's four sides).
  const polygon = polygonOf(shape)
  let enter = -Infinity
  let exit = Infinity
  for (let index = 0; index < polygon.length; index += 1) {
    const p = polygon[index]
    const q = polygon[(index + 1) % polygon.length]
    let normal = { x: q.y - p.y, y: -(q.x - p.x) }
    const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }
    if (normal.x * (mid.x - centre.x) + normal.y * (mid.y - centre.y) < 0) {
      normal = { x: -normal.x, y: -normal.y }
    }
    const num = normal.x * (p.x - la.x) + normal.y * (p.y - la.y)
    const den = normal.x * d.x + normal.y * d.y
    if (den === 0) {
      if (num < 0) {
        return null
      }
      continue
    }
    const t = num / den
    if (den < 0) {
      enter = Math.max(enter, t)
    } else {
      exit = Math.min(exit, t)
    }
  }
  return enter <= exit ? [enter, exit] : null
}

export function pointOnLine(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

const DETOUR_STEP = 30
const DETOUR_TRIES = 16

/**
 * A point to bend an arrow through when the straight line between two
 * centres would cross one of `others`, or null when the straight line is
 * clear (or no single bend clears it). The bend is searched sideways from the
 * midpoint, trying the arrow's right-hand side first so that two arrows each
 * way between the same pair bow apart rather than together.
 */
export function findDetour(a: Point, b: Point, others: readonly Box[]): Point | null {
  const clear = (p: Point, q: Point) => !others.some((box) => segmentHitsBox(p, q, box))
  if (clear(a, b)) {
    return null
  }
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const normal = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  for (let step = 1; step <= DETOUR_TRIES; step += 1) {
    for (const side of [1, -1]) {
      const via = { x: mid.x + normal.x * side * step * DETOUR_STEP, y: mid.y + normal.y * side * step * DETOUR_STEP }
      if (clear(a, via) && clear(via, b)) {
        return via
      }
    }
  }
  return null
}
