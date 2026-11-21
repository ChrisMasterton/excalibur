/**
 * Contracts shared by the three parts of the diagram assistant:
 *
 *  - the engines, one per kind of document: the Excalidraw engine reads a
 *    scene as a graph, applies the model's tool calls to it and lays new nodes
 *    out; the Mermaid engine applies them to the source text and checks that
 *    the result parses (no React, no network);
 *  - the provider layer: talks to OpenRouter and keeps the conversation
 *    history in the API's own shape (no React, no editor);
 *  - the UI: the panel, the settings and the wiring to the live editors,
 *    which reaches each kind of document through an `AssistantTarget`.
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
 * One user request to the Excalidraw engine. Nodes created during a turn stay
 * movable until it ends, so a node added in one step can still be placed
 * properly once a later step connects it; everything that existed before the
 * turn keeps its position.
 */
export interface DiagramTurn {
  apply(
    elements: readonly ExcalidrawElement[],
    calls: readonly AssistantToolCall[],
    context: DiagramApplyContext,
  ): DiagramApplyResult
}

/**
 * The Excalidraw engine's side of a conversation. Lives as long as the
 * conversation, so the ids the model was shown keep meaning the same nodes.
 */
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
  /** The editor stopped being available mid-turn (the host returned null). */
  | 'interrupted'
  | 'refusal'
  | 'max_tokens'
  /** The model was still calling tools after the step limit. */
  | 'step_limit'

/** What one step's tool calls did. */
export type AssistantStepResult = {
  /** One per call, in call order. */
  results: AssistantToolResult[]
  /** A line for the user per change that succeeded. */
  summaries: string[]
}

/** How the turn loop reaches the editor, without knowing which editor it is or anything about React. */
export type AssistantTurnHost = {
  /** Read once, at the start of the turn. */
  describeDiagram(): string | Promise<string>
  /**
   * Runs one step's tool calls. Resolves to null when the editor no longer
   * holds the document the turn started on, open for editing. A host that has
   * to wait (to validate a change, say) checks that again after waiting.
   */
  applyToolCalls(
    calls: readonly AssistantToolCall[],
  ): AssistantStepResult | null | Promise<AssistantStepResult | null>
}

/** The Mermaid engine's answer to one step: the source after every call that succeeded. */
export type MermaidApplyResult = AssistantStepResult & {
  /** The input itself when nothing changed. */
  source: string
  changed: boolean
}

/** Which load of which document an editor holds. Work that spans awaits compares it before touching the editor. */
export type EditorOwner = { documentId: string | null; load: number }

/** What a running turn asks the conversation's owner before it touches the editor. */
export type AssistantTurnGuard = {
  /** The editor still holds the load of the document the turn started on, in whatever mode. */
  holds(): boolean
  /** …and the turn may still change it: not stopped, open for editing, its workspace on screen. */
  mayChange(): boolean
}

/** One request against one document, as the turn loop's host. */
export interface AssistantTargetTurn extends AssistantTurnHost {
  /** Whether any step so far changed the document. */
  changed(): boolean
  /**
   * Called once, however the turn ended. Leaves everything the turn changed as
   * one undo step, and brings it into view when `reveal` is set.
   */
  finish(options: { reveal: boolean }): void
}

/** The part of a conversation that belongs to the document kind, e.g. the ids the model was shown. */
export interface AssistantTargetSession {
  /** Await before each turn. */
  ready(): Promise<void>
  /** Call only while the guard's `mayChange` holds; the turn reads the document as it is now. */
  beginTurn(guard: AssistantTurnGuard): AssistantTargetTurn
}

/** What the model is told and given for one kind of document. */
export type AssistantTargetEngine = {
  system: string
  tools: AssistantToolDefinition[]
  createSession(): AssistantTargetSession
}

/**
 * One kind of document the assistant can work on, bound to its live editor.
 * The conversation code picks a target by the document's kind and otherwise
 * treats every kind alike.
 */
export interface AssistantTarget {
  /** Which document the editor holds right now. */
  getOwner(): EditorOwner
  /** The engine loads on first use, like the provider adapter. */
  load(): Promise<AssistantTargetEngine>
}
