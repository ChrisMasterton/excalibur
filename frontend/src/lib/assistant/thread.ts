import type { DiagramKind } from '../../types'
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

/** The words the thread uses for each kind of document. */
const NOUNS: Record<DiagramKind, { document: string; place: string }> = {
  excalidraw: { document: 'drawing', place: 'on the canvas' },
  mermaid: { document: 'diagram', place: 'in the diagram' },
}

/** The line a turn leaves in the thread when it ends other than by finishing; null when it finished. */
export function outcomeNotice(
  outcome: AssistantTurnOutcome,
  context: { interrupted: InterruptCause | null; changed: boolean; kind: DiagramKind },
): string | null {
  const { document, place } = NOUNS[context.kind]
  if (context.interrupted) {
    return context.interrupted === 'viewing'
      ? `Stopped because the ${document} was switched to viewing.`
      : 'Stopped because you switched to another document.'
  }
  switch (outcome) {
    case 'done':
      return null
    case 'cancelled':
      return context.changed ? `Stopped. Changes made so far stay ${place}.` : 'Stopped.'
    case 'interrupted':
      return `Stopped because the ${document} is no longer open for editing.`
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

export function unexpectedError(kind: DiagramKind) {
  return `Something went wrong while changing the ${NOUNS[kind].document}. Try again.`
}

/** What the empty panel says for each kind of document, and the requests it offers; clicking one fills the text box. */
export const EMPTY_STATE: Record<DiagramKind, { intro: string; examples: string[] }> = {
  excalidraw: {
    intro: 'Describe a diagram and the assistant draws it on this canvas. Follow-up messages change the same drawing.',
    examples: [
      'A landing page that links to a sign-in page, then after sign-in to the dashboard home',
      'A checkout flow with a decision for whether payment succeeded',
      'Three services that all read from one shared database',
    ],
  },
  mermaid: {
    intro: 'Describe a diagram and the assistant writes its Mermaid source here. Follow-up messages change the same diagram.',
    examples: [
      'A sequence diagram for signing in with an expired session',
      'An ER diagram for customers, their orders and the products on each order',
      'A state diagram for a pull request, from draft through review to merged or closed',
    ],
  },
}
