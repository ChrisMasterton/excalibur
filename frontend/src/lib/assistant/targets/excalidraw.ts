import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import { commitTurn, pushTurnStep, revealTurn, viewportCenter } from '../canvas'
import type { AssistantTarget, AssistantTargetSession, EditorOwner } from '../types'

/** The engine (and dagre with it) loads on first use, like the provider adapter. */
const loadEngine = () => import('../diagram')

/**
 * The assistant on the live Excalidraw canvas. Each step goes onto the canvas
 * as it lands, outside undo history; finishing the turn records everything as
 * one undo step and brings it into view.
 */
export function createExcalidrawTarget(
  canvas: ExcalidrawImperativeAPI,
  getCanvasOwner: () => EditorOwner,
): AssistantTarget {
  return {
    getOwner: getCanvasOwner,
    async load() {
      const engine = await loadEngine()
      return {
        system: engine.DIAGRAM_SYSTEM_PROMPT,
        tools: engine.DIAGRAM_TOOLS,
        createSession(): AssistantTargetSession {
          const diagram = engine.createDiagramSession()
          return {
            ready: () => diagram.ready(),
            beginTurn(guard) {
              const before = [...canvas.getSceneElementsIncludingDeleted()]
              const wasEmpty = !before.some((element) => !element.isDeleted)
              const turn = diagram.beginTurn()
              let changed = false
              return {
                describeDiagram: () => diagram.describe(canvas.getSceneElementsIncludingDeleted()),
                applyToolCalls(calls) {
                  if (!guard.mayChange()) {
                    return null
                  }
                  const result = turn.apply(canvas.getSceneElementsIncludingDeleted(), calls, {
                    viewportCenter: viewportCenter(canvas.getAppState()),
                  })
                  if (result.changed) {
                    pushTurnStep(canvas, result.elements)
                    changed = true
                  }
                  return { results: result.results, summaries: result.summaries }
                },
                changed: () => changed,
                finish({ reveal }) {
                  // What the turn drew is one undo step, as long as the scene is still here.
                  if (!changed || !guard.holds()) {
                    return
                  }
                  commitTurn(canvas, before)
                  if (reveal) {
                    revealTurn(canvas, before, wasEmpty)
                  }
                },
              }
            },
          }
        },
      }
    },
  }
}
