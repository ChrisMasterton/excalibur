import type { Page, Route } from '@playwright/test'

/**
 * Response bodies for OpenRouter's Responses API, and a `page.route` stand-in
 * that serves them. Bodies follow the API reference; nothing here reaches
 * OpenRouter.
 */

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/responses'

export type Body = Record<string, unknown>
export type ReplyBody = { status?: number; body?: unknown; headers?: Record<string, string> }
/**
 * `drop` resets the connection; `hang` never answers (the page aborts the fetch);
 * `hold` answers once the promise settles, which lets a test act mid-request.
 */
export type Reply = ReplyBody | 'drop' | 'hang' | { hold: Promise<ReplyBody> }

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  // Without this the browser hides `x-should-retry` and `retry-after` from the SDK.
  'access-control-expose-headers': '*',
}

export function message(text: string, phase: string) {
  return { id: `msg_${text.length}`, type: 'message', status: 'completed', role: 'assistant', phase, content: [{ type: 'output_text', text, annotations: [] }] }
}

export function response(output: unknown[]) {
  return {
    id: 'resp_test',
    object: 'response',
    created_at: 1763500000,
    completed_at: 1763500002,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: 25000,
    metadata: null,
    model: 'openai/gpt-6-luna',
    output,
    parallel_tool_calls: true,
    presence_penalty: null,
    frequency_penalty: null,
    reasoning: { effort: 'low', summary: null },
    store: false,
    temperature: 1,
    tool_choice: 'auto',
    tools: [],
    top_p: 1,
    usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 960 },
  }
}

/** A `200` whose generation failed: the precise cause is the top-level `error_type`. */
export function failedResponse(errorType: string, text: string, code = 'server_error') {
  return { ...response([]), status: 'failed', completed_at: null, error: { code, message: text }, error_type: errorType }
}

/** OpenRouter's error envelope for a non-200 status. */
export function errorBody(status: number, text: string, metadata?: Record<string, unknown>) {
  return { error: { code: status, message: text, ...(metadata ? { metadata } : {}) } }
}

export type MockToolCall = { id: string; name: string; input: unknown }

/** A step with function calls. An `input` given as a string is sent verbatim, so it can be malformed. */
export function toolStep(calls: readonly MockToolCall[], options: { text?: string; reasoning?: string } = {}) {
  return response([
    { id: `rs_${calls[0].id}`, type: 'reasoning', summary: [], encrypted_content: options.reasoning ?? `gAAAAB-${calls[0].id}` },
    ...(options.text ? [message(options.text, 'commentary')] : []),
    ...calls.map((call) => ({
      id: `fc_${call.id}`,
      type: 'function_call',
      status: 'completed',
      call_id: call.id,
      name: call.name,
      arguments: typeof call.input === 'string' ? call.input : JSON.stringify(call.input),
    })),
  ])
}

export function finalStep(text: string) {
  return response([
    { id: 'rs_final', type: 'reasoning', summary: [], encrypted_content: 'gAAAAB-final' },
    message(text, 'final_answer'),
  ])
}

/** Serves `replies` in order (the last one repeats) and records each request's JSON body and headers. */
export async function routeOpenRouter(page: Page, replies: Reply[]) {
  const bodies: Body[] = []
  const headers: Array<Record<string, string>> = []
  await page.route(OPENROUTER_URL, async (route: Route) => {
    const request = route.request()
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS })
      return
    }
    bodies.push(request.postDataJSON() as Body)
    headers.push(await request.allHeaders())
    let reply = replies.length > 1 ? replies.shift()! : replies[0]
    if (reply === 'drop') {
      await route.abort('connectionreset')
      return
    }
    if (reply === 'hang') {
      // Never answered; the page aborts the fetch, which makes a late fulfil throw.
      return
    }
    if ('hold' in reply) {
      reply = await reply.hold
    }
    try {
      await route.fulfill({
        status: reply.status ?? 200,
        headers: { ...CORS, 'content-type': 'application/json', ...reply.headers },
        body: JSON.stringify(reply.body),
      })
    } catch {
      // The page gave up on this request while it was held.
    }
  })
  return { bodies, headers }
}
