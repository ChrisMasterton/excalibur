import type {
  ExcalidrawArrowElement,
  ExcalidrawElement,
  ExcalidrawTextElement,
} from '@excalidraw/excalidraw/element/types'
import { distanceToBoxEdge, type Box, type Point } from './geometry'

/**
 * Reads an Excalidraw scene as a graph of nodes and connections, whether the
 * assistant drew it or a person did. Hand-drawn scenes are the reason for most
 * of the rules here: labels may be missing, arrows are often left unbound, and
 * plenty of what is on a canvas (images, frames, scribbles) is not a diagram.
 */

export type NodeShape = 'rectangle' | 'ellipse' | 'diamond' | 'text'

export type SceneNode = {
  /** The element id of the shape, or of the text for a free-standing text node. */
  id: string
  shape: NodeShape
  label: string
  element: ExcalidrawElement
  /** The bound label of a shape; null for free text and for shapes without one. */
  labelElement: ExcalidrawTextElement | null
}

export type SceneConnection = {
  arrowId: string
  from: string
  to: string
  label: string
  arrow: ExcalidrawArrowElement
  labelElement: ExcalidrawTextElement | null
}

export type SceneGraph = {
  nodes: SceneNode[]
  nodeById: Map<string, SceneNode>
  connections: SceneConnection[]
  /** Every element that is not deleted, by id. */
  live: Map<string, ExcalidrawElement>
}

/**
 * How close an unbound arrow's end must come to a box to count as touching
 * it. Matches the upper end of Excalidraw's own binding distance.
 */
const PROXIMITY = 32

const CONTAINER_TYPES = new Set(['rectangle', 'ellipse', 'diamond'])

export function isContainerShape(type: string): type is 'rectangle' | 'ellipse' | 'diamond' {
  return CONTAINER_TYPES.has(type)
}

function isText(element: ExcalidrawElement): element is ExcalidrawTextElement {
  return element.type === 'text'
}

function isArrow(element: ExcalidrawElement): element is ExcalidrawArrowElement {
  return element.type === 'arrow'
}

/** The text as the person typed it; `text` carries Excalidraw's own wrapping. */
export function textOf(element: ExcalidrawTextElement) {
  return element.originalText || element.text || ''
}

export function boxOf(element: ExcalidrawElement): Box {
  return { x: element.x, y: element.y, width: element.width, height: element.height }
}

/** Where one end of a linear element sits in scene coordinates. */
export function arrowEnd(arrow: ExcalidrawArrowElement, end: 'start' | 'end'): Point {
  const point = end === 'start' ? arrow.points[0] : arrow.points[arrow.points.length - 1]
  return { x: arrow.x + (point?.[0] ?? 0), y: arrow.y + (point?.[1] ?? 0) }
}

export function readSceneGraph(elements: readonly ExcalidrawElement[]): SceneGraph {
  const live = new Map<string, ExcalidrawElement>()
  for (const element of elements) {
    if (!element.isDeleted) {
      live.set(element.id, element)
    }
  }

  const textByOwner = new Map<string, ExcalidrawTextElement>()
  for (const element of live.values()) {
    if (isText(element) && element.containerId && live.has(element.containerId) && !textByOwner.has(element.containerId)) {
      textByOwner.set(element.containerId, element)
    }
  }

  const nodes: SceneNode[] = []
  for (const element of live.values()) {
    if (isContainerShape(element.type)) {
      const labelElement = textByOwner.get(element.id) ?? null
      nodes.push({
        id: element.id,
        shape: element.type as NodeShape,
        label: labelElement ? textOf(labelElement) : '',
        element,
        labelElement,
      })
      continue
    }
    // Text whose container is gone is free-standing as far as the reader can tell.
    if (isText(element) && !(element.containerId && live.has(element.containerId)) && textOf(element).trim()) {
      nodes.push({ id: element.id, shape: 'text', label: textOf(element), element, labelElement: null })
    }
  }
  const nodeById = new Map(nodes.map((node) => [node.id, node]))

  const resolveEnd = (arrow: ExcalidrawArrowElement, end: 'start' | 'end') => {
    const binding = end === 'start' ? arrow.startBinding : arrow.endBinding
    const bound = binding ? live.get(binding.elementId) : undefined
    if (bound) {
      if (nodeById.has(bound.id)) {
        return bound.id
      }
      if (isText(bound) && bound.containerId && nodeById.has(bound.containerId)) {
        return bound.containerId
      }
      // Bound to something that is not a node (an image, a frame): it says so on purpose.
      return null
    }
    const point = arrowEnd(arrow, end)
    let best: string | null = null
    let bestDistance = Infinity
    for (const node of nodes) {
      const box = boxOf(node.element)
      const inside =
        point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height
      const distance = distanceToBoxEdge(point, box)
      // Arrows end near an outline, so the nearest edge wins over a big box the end merely sits inside.
      if ((inside || distance <= PROXIMITY) && distance < bestDistance) {
        best = node.id
        bestDistance = distance
      }
    }
    return best
  }

  const connections: SceneConnection[] = []
  for (const element of live.values()) {
    if (!isArrow(element) || element.points.length < 2) {
      continue
    }
    const from = resolveEnd(element, 'start')
    const to = resolveEnd(element, 'end')
    if (!from || !to || from === to) {
      continue
    }
    const labelElement = textByOwner.get(element.id) ?? null
    connections.push({
      arrowId: element.id,
      from,
      to,
      label: labelElement ? textOf(labelElement) : '',
      arrow: element,
      labelElement,
    })
  }

  return { nodes, nodeById, connections, live }
}
