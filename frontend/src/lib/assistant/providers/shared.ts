import { AssistantError, type AssistantErrorKind, type AssistantToolResult } from '../types'

/**
 * What the model reads for a call whose result never went back (the user
 * cancelled, or the turn hit its step limit). The call may or may not have
 * run, so this points at the diagram description that leads the next user
 * message instead of claiming nothing changed.
 */
const CANCELLED_OUTPUT =
  'Cancelled: the request ended before this result was reported. The diagram in the next message shows what actually changed.'

/** Tool arguments are model output; a parse failure is handed on as `null` for the engine to report. */
export function parseToolInput(input: unknown): unknown {
  if (typeof input !== 'string') {
    return input && typeof input === 'object' ? input : null
  }
  try {
    const parsed: unknown = JSON.parse(input)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Lines the caller's results up with the calls still waiting, in the calls'
 * order, so the model always sees exactly one answer per call even if the
 * caller dropped or reordered one.
 */
export function answerPendingCalls(pending: readonly string[], results: readonly AssistantToolResult[]): AssistantToolResult[] {
  if (!pending.length) {
    throw new AssistantError('bad_request', 'There are no tool calls waiting for results.')
  }
  const byId = new Map(results.map((result) => [result.callId, result]))
  return pending.map((callId) => byId.get(callId) ?? { callId, output: 'The app did not run this call.', isError: true })
}

export function cancelledResults(pending: readonly string[]): AssistantToolResult[] {
  return pending.map((callId) => ({ callId, output: CANCELLED_OUTPUT, isError: true }))
}

export function abortedError() {
  return new AssistantError('aborted', 'The request was cancelled.')
}

/** Throws the abort error when the caller gave up, so a late reply is never committed to history. */
export function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw abortedError()
  }
}

/**
 * Builds the one error type the layer throws. OpenRouter's own error text is
 * passed through where it names the cause; the key is scrubbed from it anyway
 * in case a provider ever echoes a credential back.
 */
export function providerError(kind: AssistantErrorKind, message: string, apiKey: string) {
  const key = apiKey.trim()
  return new AssistantError(kind, key ? message.split(key).join('[redacted]') : message)
}
