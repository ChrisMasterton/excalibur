/**
 * Contracts shared by the three parts of the diagram assistant:
 *
 *  - the diagram engine: reads a scene as a graph, applies the model's tool
 *    calls to it and lays new nodes out (no React, no network);
 *  - the provider layer: talks to OpenRouter and keeps the conversation
 *    history in the API's own shape (no React, no canvas);
 *  - the UI: the panel, the settings and the wiring to the live canvas.
 *
 * Each part depends on this file and not on the others' internals.
 */
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'

/**
 * A tool the model may call. Schemas stay strict-mode friendly whichever model
 * serves the request: every property is required and nothing extra is allowed,
 * so an "optional" value is spelled as an empty string rather than a missing key.
 */
export type AssistantToolDefinition = {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required: string[]
    additionalProperties: false
  }
}

/** One call the model made. `input` is already JSON-parsed, and is `null` when it could not be parsed. */
export type AssistantToolCall = {
  id: string
  name: string
  input: unknown
}

export type AssistantToolResult = {
  callId: string
  /** What the model reads back: a short confirmation, or why the call failed. */
  output: string
  isError: boolean
}

/** What the model produced in one request. No tool calls means the turn is over. */
export type ModelStep = {
  /** Text meant for the user; empty when the model only called tools. */
  text: string
  toolCalls: AssistantToolCall[]
  /** Set when the model stopped for a reason other than finishing; `toolCalls` is then empty. */
  ended?: 'refusal' | 'max_tokens'
}

export type AssistantErrorKind = 'auth' | 'rate_limit' | 'network' | 'bad_request' | 'server' | 'aborted'

/** The one error type the provider layer throws; `message` is safe to show to the user. */
export class AssistantError extends Error {
  readonly kind: AssistantErrorKind

  constructor(kind: AssistantErrorKind, message: string) {
    super(message)
    this.name = 'AssistantError'
    this.kind = kind
  }
}

export type ProviderSessionConfig = {
  apiKey: string
  model: string
  system: string
  tools: AssistantToolDefinition[]
}

/**
 * One conversation with one model. The session owns the history in the
 * API's native shape (including any reasoning blocks that must be sent
 * back untouched) and only ever appends to it.
 *
 * A request that fails or is aborted must leave the history as it was, so the
 * same call can be retried. If the previous step's tool calls were never
 * answered (the turn was cancelled), the next `sendUserMessage` closes them
 * out with a "cancelled" error result first, so the model never sees an
 * unanswered call.
 *
 * Both methods reject with an `AssistantError`.
 */
export interface ProviderSession {
  sendUserMessage(text: string, signal: AbortSignal): Promise<ModelStep>
  /** Answers every tool call of the previous step, in the same order. */
  sendToolResults(results: AssistantToolResult[], signal: AbortSignal): Promise<ModelStep>
}

export type ScenePoint = { x: number; y: number }

export type DiagramApplyContext = {
  /** Scene coordinates of the middle of what the user is looking at; where a first node goes. */
  viewportCenter: ScenePoint
}

export type DiagramApplyResult = {
  /** The whole next scene, deleted elements included. The input array itself when nothing changed. */
  elements: readonly ExcalidrawElement[]
  /** One per call, in call order. */
  results: AssistantToolResult[]
  /** A line for the user per change that succeeded, e.g. `Added “Landing page”`. */
  summaries: string[]
  changed: boolean
}

/**
 * One user request. Nodes created during a turn stay movable until it ends, so
 * a node added in one step can still be placed properly once a later step
 * connects it; everything that existed before the turn keeps its position.
 */
export interface DiagramTurn {
  apply(
    elements: readonly ExcalidrawElement[],
    calls: readonly AssistantToolCall[],
    context: DiagramApplyContext,
  ): DiagramApplyResult
}

/** Lives as long as the conversation, so the ids the model was shown keep meaning the same nodes. */
export interface DiagramSession {
  /**
   * Resolves once labels can be measured properly (the Excalidraw fonts have
   * loaded). Await it before each turn; `apply` itself cannot wait.
   */
  ready(): Promise<void>
  /** The current diagram as text for the model (the format is explained by the system prompt). */
  describe(elements: readonly ExcalidrawElement[]): string
  beginTurn(): DiagramTurn
}

export type AssistantTurnEvent =
  | { type: 'text'; text: string }
  | { type: 'actions'; summaries: string[] }

export type AssistantTurnOutcome =
  /** The model finished normally. */
  | 'done'
  /** The caller's signal was aborted. */
  | 'cancelled'
  /** The canvas stopped being available mid-turn (the host returned null). */
  | 'interrupted'
  | 'refusal'
  | 'max_tokens'
  /** The model was still calling tools after the step limit. */
  | 'step_limit'

/** How the turn loop reaches the canvas, without knowing anything about Excalidraw or React. */
export type AssistantTurnHost = {
  /** Read once, at the start of the turn. */
  describeDiagram(): string
  /** Runs one step's tool calls. Returns null when the canvas no longer holds the document the turn started on. */
  applyToolCalls(
    calls: readonly AssistantToolCall[],
  ): { results: AssistantToolResult[]; summaries: string[] } | null
}
