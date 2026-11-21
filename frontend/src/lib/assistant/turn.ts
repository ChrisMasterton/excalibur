import {
  AssistantError,
  type AssistantTurnEvent,
  type AssistantTurnHost,
  type AssistantTurnOutcome,
  type ModelStep,
  type ProviderSession,
} from './types'

const DEFAULT_MAX_STEPS = 8

/**
 * Drives one user request: send it, apply each step's tool calls to the
 * document, send the results back, until the model stops calling tools.
 *
 * Cancelling is an outcome, not a failure, so the panel can treat it like any
 * other ending; every other `AssistantError` is rethrown for the panel to show.
 * Whatever the outcome, the session stays usable: calls left unanswered here
 * are closed out by the session on the next user message.
 */
export async function runAssistantTurn(options: {
  session: ProviderSession
  host: AssistantTurnHost
  userText: string
  signal: AbortSignal
  onEvent: (event: AssistantTurnEvent) => void
  /** Default 8. */
  maxSteps?: number
}): Promise<AssistantTurnOutcome> {
  const { session, host, userText, signal, onEvent } = options
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS

  try {
    if (signal.aborted) return 'cancelled'
    // The model sees the diagram as it was when the user asked, followed by the ask.
    const diagram = await host.describeDiagram()
    if (signal.aborted) return 'cancelled'
    let step: ModelStep = await session.sendUserMessage(`${diagram}\n\n${userText}`, signal)

    for (let count = 1; ; count += 1) {
      if (signal.aborted) return 'cancelled'
      if (step.text) onEvent({ type: 'text', text: step.text })
      if (step.ended) return step.ended
      if (!step.toolCalls.length) return 'done'

      const applied = await host.applyToolCalls(step.toolCalls)
      // The editor no longer holds this turn's document, or the turn was stopped
      // while the calls were applied; nothing more may be sent for it.
      if (!applied) return signal.aborted ? 'cancelled' : 'interrupted'
      if (applied.summaries.length) onEvent({ type: 'actions', summaries: applied.summaries })
      // The calls already changed the document, so the model is not asked for more.
      if (count >= maxSteps) return 'step_limit'
      if (signal.aborted) return 'cancelled'

      step = await session.sendToolResults(applied.results, signal)
    }
  } catch (error) {
    if ((error instanceof AssistantError && error.kind === 'aborted') || signal.aborted) return 'cancelled'
    throw error
  }
}
