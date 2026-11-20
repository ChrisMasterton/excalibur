import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai'
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsNonStreaming,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseReasoningItem,
} from 'openai/resources/responses/responses'
import { AssistantError, type AssistantToolResult, type ModelStep, type ProviderSession, type ProviderSessionConfig } from '../types'
import { abortedError, answerPendingCalls, cancelledResults, parseToolInput, providerError, throwIfAborted } from './shared'

const BASE_URL = 'https://openrouter.ai/api/v1'

/**
 * Requests are non-streaming and their replies are a sentence and a few small
 * tool calls, so two minutes is generous; the SDK's own default is ten.
 */
const REQUEST_TIMEOUT_MS = 120_000

/** The SDK retries 408, 429, 5xx and dropped connections with backoff; two retries keeps a stuck turn short. */
const MAX_RETRIES = 2

/** OpenAI's reasoning guide suggests reserving about 25k for reasoning plus output; unused tokens are not billed. */
const MAX_OUTPUT_TOKENS = 25_000

/** Body fields OpenRouter adds to the Responses API. The SDK sends fields it does not know as they are. */
interface OpenRouterResponseParams extends ResponseCreateParamsNonStreaming {
  /** The sticky-routing key: every request carrying it goes to the same provider endpoint, whose prompt cache then hits. */
  session_id: string
  /** Automatic caching for models that only cache when asked (Claude); the breakpoint follows the end of the conversation. */
  cache_control: { type: 'ephemeral' }
}

/** A failed response names the precise cause here, outside the lossy native `error.code`. */
interface OpenRouterResponse extends Response {
  error_type?: string | null
}

/** OpenRouter's typed `error_type` values, by the HTTP status each one stands for; anything else counts as a 500. */
const ERROR_TYPE_STATUS: Record<string, number> = {
  context_length_exceeded: 400,
  invalid_request: 400,
  invalid_prompt: 400,
  string_too_long: 400,
  token_limit_exceeded: 400,
  max_tokens_exceeded: 400,
  authentication: 401,
  payment_required: 402,
  permission_denied: 403,
  not_found: 404,
  payload_too_large: 413,
  unprocessable: 422,
  rate_limit_exceeded: 429,
  provider_unavailable: 502,
  provider_overloaded: 503,
  timeout: 504,
}

/** Declines by the model or a filter around it; they end the turn like a refusal in the output. */
const REFUSAL_ERROR_TYPES = new Set(['refusal', 'content_policy_violation'])

const withDetail = (lead: string, detail: string | null) => `${lead}${detail ? `: ${detail}` : '.'}`

/** What the user reads for each failure. */
const errorMessages = {
  auth: 'The API key was rejected. Check it in Settings.',
  credits: 'Your OpenRouter account or key is out of credits. Add credits on openrouter.ai, then try again.',
  declined: (detail: string | null) => withDetail('OpenRouter declined the request', detail),
  modelNotFound: 'OpenRouter does not know the chosen model. Check the model id in Settings.',
  timeout: 'OpenRouter took too long to answer. Try again.',
  network: 'Could not reach OpenRouter. Check your internet connection and try again.',
  rateLimit: 'OpenRouter is rate limiting this key. Wait a moment and try again.',
  providerDown: 'The chosen model’s provider is down or overloaded right now. Try again in a minute, or choose another model in Settings.',
  server: 'OpenRouter had a problem answering. Try again.',
  badRequest: (detail: string | null) => withDetail('OpenRouter rejected the request', detail),
}

/**
 * One table for HTTP errors and for failed `200` responses. `detail` is
 * OpenRouter's own message, shown where it tells the user something they can
 * act on (a budget, a guardrail, a bad parameter).
 */
function failure(status: number, detail: string | null, apiKey: string): AssistantError {
  switch (status) {
    case 401:
      return providerError('auth', errorMessages.auth, apiKey)
    // Out of credits is fixed on openrouter.ai, not in Settings, so it does not offer the way into Settings.
    case 402:
      return providerError('bad_request', errorMessages.credits, apiKey)
    case 403:
      return providerError('bad_request', errorMessages.declined(detail), apiKey)
    case 404:
      return providerError('bad_request', errorMessages.modelNotFound, apiKey)
    case 408:
    case 504:
      return providerError('network', errorMessages.timeout, apiKey)
    case 429:
      return providerError('rate_limit', errorMessages.rateLimit, apiKey)
    case 502:
    case 503:
      return providerError('server', errorMessages.providerDown, apiKey)
  }
  return status >= 500
    ? providerError('server', errorMessages.server, apiKey)
    : providerError('bad_request', errorMessages.badRequest(detail), apiKey)
}

/** Most specific class first: the timeout is a connection error, and every class here is an `APIError`. */
function toAssistantError(error: unknown, signal: AbortSignal, apiKey: string): AssistantError {
  if (error instanceof AssistantError) return error
  if (error instanceof APIUserAbortError || signal.aborted) return abortedError()
  if (error instanceof APIConnectionTimeoutError) return providerError('network', errorMessages.timeout, apiKey)
  if (error instanceof APIConnectionError) return providerError('network', errorMessages.network, apiKey)
  if (error instanceof APIError && typeof error.status === 'number') return failure(error.status, apiDetail(error), apiKey)
  return providerError('server', errorMessages.server, apiKey)
}

/** OpenRouter's explanation, from the parsed error body rather than the SDK's composed message. */
function apiDetail(error: APIError) {
  const body = error.error as { message?: unknown } | undefined
  return typeof body?.message === 'string' ? body.message : null
}

/** The items a function-tools-only response can contain; each is also a valid input item, so it can be replayed as is. */
type ReplayableItem = ResponseOutputMessage | ResponseReasoningItem | ResponseFunctionToolCall

function isReplayable(item: ResponseOutputItem): item is ReplayableItem {
  return item.type === 'message' || item.type === 'reasoning' || item.type === 'function_call'
}

/** Function call outputs have no error flag, so a failure says so in the text the model reads. */
function callOutputItem(result: AssistantToolResult): ResponseInputItem.FunctionCallOutput {
  return {
    type: 'function_call_output',
    call_id: result.callId,
    output: result.isError ? `Error: ${result.output}` : result.output,
  }
}

function textOf(items: readonly ReplayableItem[]) {
  return items
    .flatMap((item) => (item.type === 'message' ? item.content : []))
    .flatMap((part) => (part.type === 'output_text' && part.text.trim() ? [part.text.trim()] : []))
    .join('\n\n')
}

function endedReason(response: Response): ModelStep['ended'] | null {
  if (response.status === 'incomplete') {
    return response.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'max_tokens'
  }
  const refused = response.output.some(
    (item) => item.type === 'message' && item.content.some((part) => part.type === 'refusal'),
  )
  return refused ? 'refusal' : null
}

/**
 * OpenRouter Responses API session. The API is stateless, so the whole history
 * is replayed on every request. Reasoning items come back with
 * `encrypted_content` and are replayed unchanged next to the function calls
 * they belong to; assistant messages keep their `phase`.
 *
 * The session id is random and carries nothing about the user or the
 * document; it only ties this conversation's requests to one endpoint so its
 * prompt cache is reused. Nothing else that identifies the user or the app
 * (such as OpenRouter's attribution headers) is sent.
 */
export function createOpenRouterSession(config: ProviderSessionConfig): ProviderSession {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: BASE_URL,
    // The key is the user's own and the app is a local desktop webview.
    dangerouslyAllowBrowser: true,
    maxRetries: MAX_RETRIES,
    timeout: REQUEST_TIMEOUT_MS,
  })
  const sessionId = crypto.randomUUID()
  const tools: FunctionTool[] = config.tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: true,
  }))
  const history: ResponseInputItem[] = []
  /** `call_id`s from the last committed response that have no output yet. */
  let pending: string[] = []

  async function send(items: ResponseInputItem[], signal: AbortSignal): Promise<ModelStep> {
    throwIfAborted(signal)
    const params: OpenRouterResponseParams = {
      model: config.model,
      instructions: config.system,
      input: [...history, ...items],
      tools,
      reasoning: { effort: 'low' },
      store: false,
      // Models that only return encrypted reasoning when asked still give
      // back what the next request has to replay.
      include: ['reasoning.encrypted_content'],
      max_output_tokens: MAX_OUTPUT_TOKENS,
      session_id: sessionId,
      // A general request field, so it goes on every request; models that
      // cache on their own simply do not need it.
      cache_control: { type: 'ephemeral' },
    }
    let response: OpenRouterResponse
    try {
      response = await client.responses.create(params, { signal })
    } catch (error) {
      throw toAssistantError(error, signal, config.apiKey)
    }
    throwIfAborted(signal)

    // A provider error after OpenRouter has answered `200` arrives as a failed response.
    if (response.status === 'failed') {
      const errorType = response.error_type ?? ''
      if (REFUSAL_ERROR_TYPES.has(errorType)) {
        return { text: '', toolCalls: [], ended: 'refusal' }
      }
      throw failure(ERROR_TYPE_STATUS[errorType] ?? 500, response.error?.message ?? null, config.apiKey)
    }
    // A refusal commits nothing: dropping the declined message lets the user
    // rephrase instead of carrying it into every later request, and calls
    // still pending are closed out on the next user message, as after a
    // cancel. A truncated reply may hold a half-written call, so only the
    // request is kept; a follow-up such as "carry on" still has its context.
    const ended = endedReason(response)
    if (ended === 'refusal') {
      return { text: '', toolCalls: [], ended }
    }
    if (ended === 'max_tokens') {
      history.push(...items)
      pending = []
      return { text: '', toolCalls: [], ended }
    }

    const output = response.output.filter(isReplayable)
    history.push(...items, ...output)
    const calls = output.filter((item): item is ResponseFunctionToolCall => item.type === 'function_call')
    pending = calls.map((call) => call.call_id)
    return {
      text: textOf(output),
      toolCalls: calls.map((call) => ({ id: call.call_id, name: call.name, input: parseToolInput(call.arguments) })),
    }
  }

  return {
    sendUserMessage(text, signal) {
      const closeOut = cancelledResults(pending).map(callOutputItem)
      return send([...closeOut, { type: 'message', role: 'user', content: text }], signal)
    },
    async sendToolResults(results, signal) {
      return send(answerPendingCalls(pending, results).map(callOutputItem), signal)
    },
  }
}
