import type { AssistantTurnOutcome } from './types'

/**
 * What the assistant panel shows for one document's conversation. Everything
 * here is rendered as plain text: model output and summaries never become HTML.
 */
export type ThreadEntry =
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'assistant'; text: string }
  /** The changes one or more consecutive steps made, from the turn's `actions` events. */
  | { id: number; kind: 'actions'; summaries: string[] }
  /** How a turn ended when it did not simply finish, or a note such as a fresh session. */
  | { id: number; kind: 'notice'; text: string }
  /** A failed request. `retryText` is sent again as is; `auth` adds a way into Settings. */
  | { id: number; kind: 'error'; text: string; retryText: string; auth: boolean }

export type Thread = {
  entries: ThreadEntry[]
  /** What is in the text box, kept per document like the conversation. */
  draft: string
  running: boolean
}

export const EMPTY_THREAD: Thread = { entries: [], draft: '', running: false }

/** Why a running turn was stopped from outside the panel. */
export type InterruptCause = 'switched' | 'viewing'

/** The line a turn leaves in the thread when it ends other than by finishing; null when it finished. */
export function outcomeNotice(
  outcome: AssistantTurnOutcome,
  context: { interrupted: InterruptCause | null; changed: boolean },
): string | null {
  if (context.interrupted) {
    return context.interrupted === 'viewing'
      ? 'Stopped because the drawing was switched to viewing.'
      : 'Stopped because you switched to another document.'
  }
  switch (outcome) {
    case 'done':
      return null
    case 'cancelled':
      return context.changed ? 'Stopped. Changes made so far stay on the canvas.' : 'Stopped.'
    case 'interrupted':
      return 'Stopped because the drawing is no longer open for editing.'
    case 'refusal':
      return 'The model declined this request. Try rewording it.'
    case 'max_tokens':
      return 'The reply was cut off because it ran too long. Try asking for less at once.'
    case 'step_limit':
      return 'Stopped after the most steps one request may take. Send another message to carry on.'
  }
}

export function freshSessionNotice(model: string) {
  return `Now using ${model}. This is a fresh conversation, so earlier messages are not sent.`
}

export const KEY_CHANGED_NOTICE = 'The API key changed, so this is a fresh conversation. Earlier messages are not sent.'

export const UNEXPECTED_ERROR = 'Something went wrong while changing the drawing. Try again.'

/** Requests the empty panel offers; clicking one fills the text box. */
export const EXAMPLE_REQUESTS = [
  'A landing page that links to a sign-in page, then after sign-in to the dashboard home',
  'A checkout flow with a decision for whether payment succeeded',
  'Three services that all read from one shared database',
]
