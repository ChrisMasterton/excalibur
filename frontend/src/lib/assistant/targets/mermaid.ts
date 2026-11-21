import type { AssistantTarget, AssistantTargetSession, EditorOwner } from '../types'

/** What the assistant needs from the one live Mermaid editor (`useMermaidDocument`). */
export type MermaidEditorAccess = {
  /** Which tab the editor holds, and which load of it. */
  getOwner(): EditorOwner
  /** The text as of now, typing included even before React has rendered it. */
  getText(): string
  /**
   * Changes the text the way typing does: dirty state, the tab's cache, the
   * title and the preview all follow. Passing the value the previous write
   * returned folds this change into that write's undo step, as long as
   * nothing else has changed the text since; otherwise it is a step of its own.
   */
  writeText(text: string, join: number | null): number
}

const loadEngine = () => import('../mermaid')

/** How often a step is worked out again because the user kept typing while it was being checked. */
const MAX_ATTEMPTS = 3

const BUSY_RESULT =
  'The user was editing the source while this change was being checked, so it was not applied. The next message shows the source as it is then.'

/**
 * The assistant in the Mermaid editor. Every step is checked against the text
 * the editor holds when it lands, and all of a turn's changes share one undo
 * step, so there is nothing left to commit when it finishes.
 */
export function createMermaidTarget(editor: MermaidEditorAccess): AssistantTarget {
  return {
    getOwner: () => editor.getOwner(),
    async load() {
      const engine = await loadEngine()
      const validate = engine.mermaidParseError
      return {
        system: engine.MERMAID_SYSTEM_PROMPT,
        tools: engine.MERMAID_TOOLS,
        createSession(): AssistantTargetSession {
          return {
            ready: () => Promise.resolve(),
            beginTurn(guard) {
              /** What the turn's last write returned, so the next one joins its undo step. */
              let join: number | null = null
              let changed = false
              return {
                describeDiagram: () => engine.describeMermaid(editor.getText(), validate),
                async applyToolCalls(calls) {
                  for (let attempt = 1; ; attempt += 1) {
                    if (!guard.mayChange()) {
                      return null
                    }
                    const base = editor.getText()
                    const result = await engine.applyMermaidCalls(base, calls, validate)
                    if (!guard.mayChange()) {
                      return null
                    }
                    if (editor.getText() !== base) {
                      // The user typed while the change was parsed. It is worked out
                      // again on their text, so the turn never writes over it.
                      if (attempt < MAX_ATTEMPTS) {
                        continue
                      }
                      return { results: calls.map((call) => ({ callId: call.id, output: BUSY_RESULT, isError: true })), summaries: [] }
                    }
                    if (result.changed) {
                      join = editor.writeText(result.source, join)
                      changed = true
                    }
                    return { results: result.results, summaries: result.summaries }
                  }
                },
                changed: () => changed,
                // Each write already landed in the turn's one undo step, and the preview follows the text.
                finish: () => {},
              }
            },
          }
        },
      }
    },
  }
}
