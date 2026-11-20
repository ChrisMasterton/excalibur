import { randomElementId } from './ids'
import type { Direction } from './layout'
import type { NodeShape, SceneGraph } from './scene'
import type { ToolCall } from './tools'

/**
 * The model's calls applied to a plain description of the diagram (which
 * nodes and arrows exist, and their labels), before any element is touched.
 * Keeping this step free of geometry is what lets each call be checked and
 * undone on its own: a call that fails simply leaves the draft it was given.
 */

export type DraftNode = { id: string; shape: NodeShape; label: string; isNew: boolean }
export type DraftEdge = { arrowId: string; from: string; to: string; label: string; isNew: boolean }

export type Draft = {
  /** Keyed by element id, in scene order and then in the order calls added them. */
  nodes: Map<string, DraftNode>
  edges: DraftEdge[]
  arrange: Direction | null
}

/** The ids the model knows nodes by, kept for the whole conversation. */
export type AliasBook = {
  elementFor(alias: string): string | undefined
  aliasFor(elementId: string): string | undefined
}

export type OperationOutcome =
  | { ok: true; output: string; summary: string | null; newAlias?: { alias: string; elementId: string } }
  | { ok: false; error: string }

export function draftFromGraph(graph: SceneGraph): Draft {
  return {
    nodes: new Map(
      graph.nodes.map((node) => [node.id, { id: node.id, shape: node.shape, label: node.label, isNew: false }]),
    ),
    edges: graph.connections.map((connection) => ({
      arrowId: connection.arrowId,
      from: connection.from,
      to: connection.to,
      label: connection.label,
      isNew: false,
    })),
    arrange: null,
  }
}

export function cloneDraft(draft: Draft): Draft {
  return {
    nodes: new Map([...draft.nodes].map(([id, node]) => [id, { ...node }])),
    edges: draft.edges.map((edge) => ({ ...edge })),
    arrange: draft.arrange,
  }
}

/** How a node is named to the person: by its label, as they see it. */
export function displayName(node: Pick<DraftNode, 'label' | 'shape'>) {
  const label = node.label.replace(/\s+/g, ' ').trim()
  return label ? `“${label}”` : `an unlabelled ${node.shape}`
}

const ARRANGE_DIRECTIONS: Record<string, { direction: Direction; words: string }> = {
  'left-to-right': { direction: 'LR', words: 'left to right' },
  'top-to-bottom': { direction: 'TB', words: 'top to bottom' },
}

/** Runs one validated call against the draft, changing it in place on success. */
export function runOperation(draft: Draft, call: ToolCall, aliases: AliasBook): OperationOutcome {
  const knownIds = () => {
    const ids = [...draft.nodes.keys()].map((id) => aliases.aliasFor(id)).filter((alias): alias is string => !!alias)
    if (!ids.length) {
      return 'The diagram has no nodes you can refer to yet.'
    }
    const shown = ids.slice(0, 40).map((id) => `"${id}"`).join(', ')
    return `The diagram's ids are ${shown}${ids.length > 40 ? ', …' : ''}.`
  }
  const resolve = (alias: string): DraftNode | string => {
    const elementId = aliases.elementFor(alias)
    if (!elementId) {
      return `There is no node with id "${alias}". ${knownIds()}`
    }
    const node = draft.nodes.get(elementId)
    if (!node) {
      return `The node "${alias}" is no longer in the diagram; it may have been deleted. ${knownIds()}`
    }
    return node
  }

  switch (call.name) {
    case 'add_node': {
      const { id, label, shape } = call.input
      const existing = aliases.elementFor(id)
      const holder = existing ? draft.nodes.get(existing) : undefined
      if (holder) {
        return {
          ok: false,
          error: `The id "${id}" is already used by ${displayName(holder)}. Choose a different id for the new node.`,
        }
      }
      const elementId = randomElementId()
      draft.nodes.set(elementId, { id: elementId, shape, label, isNew: true })
      return {
        ok: true,
        output: `Added "${id}".`,
        summary: `Added ${displayName({ label, shape })}`,
        newAlias: { alias: id, elementId },
      }
    }

    case 'rename_node': {
      const node = resolve(call.input.id)
      if (typeof node === 'string') {
        return { ok: false, error: node }
      }
      const { label } = call.input
      if (node.shape === 'text' && !label) {
        return {
          ok: false,
          error: `"${call.input.id}" is a free-standing text, so it can't be left without a label. Use remove_node to delete it instead.`,
        }
      }
      if (node.label === label) {
        return { ok: true, output: `"${call.input.id}" already has that label.`, summary: null }
      }
      const before = displayName(node)
      node.label = label
      return {
        ok: true,
        output: label ? `Renamed "${call.input.id}".` : `Cleared the label of "${call.input.id}".`,
        summary: label ? `Renamed ${before} to ${displayName(node)}` : `Cleared the label of ${before}`,
      }
    }

    case 'connect': {
      const from = resolve(call.input.from)
      if (typeof from === 'string') {
        return { ok: false, error: from }
      }
      const to = resolve(call.input.to)
      if (typeof to === 'string') {
        return { ok: false, error: to }
      }
      if (from.id === to.id) {
        return {
          ok: false,
          error: `connect needs two different nodes; "${call.input.from}" can't be connected to itself.`,
        }
      }
      const { label } = call.input
      const pair = `"${call.input.from}" → "${call.input.to}"`
      const link = `${displayName(from)} → ${displayName(to)}`
      const existing = draft.edges.find((edge) => edge.from === from.id && edge.to === to.id)
      if (existing) {
        if (existing.label === label) {
          return { ok: true, output: `${pair} is already connected.`, summary: null }
        }
        existing.label = label
        return {
          ok: true,
          output: `${pair} was already connected; updated its label.`,
          summary: label ? `Labelled ${link} “${label}”` : `Cleared the label on ${link}`,
        }
      }
      draft.edges.push({ arrowId: randomElementId(), from: from.id, to: to.id, label, isNew: true })
      return {
        ok: true,
        output: `Connected ${pair}.`,
        summary: `Linked ${link}${label ? ` (“${label}”)` : ''}`,
      }
    }

    case 'disconnect': {
      const from = resolve(call.input.from)
      if (typeof from === 'string') {
        return { ok: false, error: from }
      }
      const to = resolve(call.input.to)
      if (typeof to === 'string') {
        return { ok: false, error: to }
      }
      const pair = `"${call.input.from}" → "${call.input.to}"`
      const matches = draft.edges.filter((edge) => edge.from === from.id && edge.to === to.id)
      if (!matches.length) {
        const reverse = draft.edges.some((edge) => edge.from === to.id && edge.to === from.id)
        return {
          ok: false,
          error: reverse
            ? `There is no arrow ${pair}, but there is one the other way, from "${call.input.to}" to "${call.input.from}".`
            : `There is no arrow ${pair} to remove.`,
        }
      }
      draft.edges = draft.edges.filter((edge) => !matches.includes(edge))
      return {
        ok: true,
        output: `Removed the arrow ${pair}.`,
        summary: `Unlinked ${displayName(from)} → ${displayName(to)}`,
      }
    }

    case 'remove_node': {
      const node = resolve(call.input.id)
      if (typeof node === 'string') {
        return { ok: false, error: node }
      }
      const touching = draft.edges.filter((edge) => edge.from === node.id || edge.to === node.id)
      draft.nodes.delete(node.id)
      draft.edges = draft.edges.filter((edge) => !touching.includes(edge))
      const count = touching.length
      return {
        ok: true,
        output: `Removed "${call.input.id}"${count ? ` and its ${count} ${count === 1 ? 'arrow' : 'arrows'}` : ''}.`,
        summary: `Removed ${displayName(node)}`,
      }
    }

    case 'arrange_diagram': {
      const { direction, words } = ARRANGE_DIRECTIONS[call.input.direction]
      if (!draft.nodes.size) {
        return { ok: true, output: 'The diagram is empty, so there is nothing to arrange.', summary: null }
      }
      draft.arrange = direction
      return { ok: true, output: `Arranged the diagram ${words}.`, summary: `Rearranged the diagram ${words}` }
    }
  }
}
