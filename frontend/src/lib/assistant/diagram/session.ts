import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import { ensureExcalidrawFontsLoaded } from '../../textRefit'
import type {
  AssistantToolCall,
  AssistantToolResult,
  DiagramApplyContext,
  DiagramApplyResult,
  DiagramSession,
  DiagramTurn,
  ScenePoint,
} from '../types'
import type { Direction } from './layout'
import { materialize } from './materialize'
import { cloneDraft, draftFromGraph, runOperation, type AliasBook } from './operations'
import { readSceneGraph } from './scene'
import { parseToolCall } from './tools'

/**
 * Starts a diagram conversation: the alias book the model's ids live in, and
 * the turns that apply its calls.
 *
 * Precondition: `apply` measures labels synchronously with the browser's
 * canvas, which only gives the right widths once the Excalidraw fonts have
 * loaded. Creating the session starts loading them; `ready()` resolves when
 * they are in, so callers await it before each turn. Labels measured too
 * early come out a little narrower than their text, which Excalidraw's
 * "refit text" action repairs.
 */
export function createDiagramSession(): DiagramSession {
  const fonts = ensureExcalidrawFontsLoaded()

  const elementByAlias = new Map<string, string>()
  const aliasByElement = new Map<string, string>()
  let counter = 0

  const aliases: AliasBook = {
    elementFor: (alias) => elementByAlias.get(alias),
    aliasFor: (elementId) => aliasByElement.get(elementId),
  }

  const bind = (alias: string, elementId: string) => {
    const previous = elementByAlias.get(alias)
    if (previous) {
      aliasByElement.delete(previous)
    }
    elementByAlias.set(alias, elementId)
    aliasByElement.set(elementId, alias)
  }

  /** Existing nodes are known as n1, n2, … from the first time the model sees them, for good. */
  const aliasFor = (elementId: string) => {
    const known = aliasByElement.get(elementId)
    if (known) {
      return known
    }
    let alias: string
    do {
      counter += 1
      alias = `n${counter}`
    } while (elementByAlias.has(alias))
    bind(alias, elementId)
    return alias
  }

  return {
    ready: () => fonts,

    describe(elements) {
      const graph = readSceneGraph(elements)
      const nodes = graph.nodes.map((node) => ({ id: aliasFor(node.id), label: node.label, shape: node.shape }))
      const seen = new Set<string>()
      const connections: Array<{ from: string; to: string; label: string }> = []
      for (const connection of graph.connections) {
        const key = `${connection.from}\u0000${connection.to}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        connections.push({ from: aliasFor(connection.from), to: aliasFor(connection.to), label: connection.label })
      }
      return `<diagram>\n${JSON.stringify({ nodes, connections })}\n</diagram>`
    },

    beginTurn(): DiagramTurn {
      /** Nodes this turn made, in the order it made them; they stay movable until the turn ends. */
      const created: string[] = []
      let anchor: ScenePoint | null = null
      let direction: Direction | null = null

      return {
        apply(
          elements: readonly ExcalidrawElement[],
          calls: readonly AssistantToolCall[],
          context: DiagramApplyContext,
        ): DiagramApplyResult {
          anchor ??= context.viewportCenter
          const graph = readSceneGraph(elements)
          let draft = draftFromGraph(graph)
          const results: AssistantToolResult[] = []
          const summaries: string[] = []
          let succeeded = false

          for (const call of calls) {
            const parsed = parseToolCall(call.name, call.input)
            if (!parsed.ok) {
              results.push({ callId: call.id, output: parsed.error, isError: true })
              continue
            }
            // Each call works on its own copy, so a failure leaves the draft as that call found it.
            const attempt = cloneDraft(draft)
            const outcome = runOperation(attempt, parsed.call, aliases)
            if (!outcome.ok) {
              results.push({ callId: call.id, output: outcome.error, isError: true })
              continue
            }
            draft = attempt
            succeeded = true
            if (outcome.newAlias) {
              bind(outcome.newAlias.alias, outcome.newAlias.elementId)
            }
            results.push({ callId: call.id, output: outcome.output, isError: false })
            if (outcome.summary) {
              summaries.push(outcome.summary)
            }
          }

          if (!succeeded) {
            return { elements, results, summaries, changed: false }
          }
          if (draft.arrange) {
            direction = draft.arrange
          }
          const floating = new Set(created.filter((id) => draft.nodes.has(id)))
          const next = materialize({ elements, graph, draft, floating, direction, anchor })
          for (const node of draft.nodes.values()) {
            if (node.isNew) {
              created.push(node.id)
            }
          }
          return { elements: next.elements, results, summaries, changed: next.changed }
        },
      }
    },
  }
}
