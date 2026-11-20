import { expect, test, type Page } from '@playwright/test'
import {
  errorBody,
  failedResponse,
  finalStep,
  response,
  routeOpenRouter,
  toolStep,
  type Body,
  type Reply,
} from './fixtures/assistant-replies'
import { installTauriMock } from './support'

/**
 * Drives the real OpenRouter adapter and turn loop in the browser, with
 * `page.route` standing in for openrouter.ai. Bodies follow OpenRouter's
 * Responses API reference; nothing here reaches OpenRouter.
 */

const API_KEY = 'sk-or-v1-test-0123456789-SECRET'
const MODEL = 'openai/gpt-6-luna'
const SYSTEM = 'You edit diagrams with the tools you are given.'
const TOOLS = [
  {
    name: 'add_node',
    description: 'Adds a box with a label.',
    inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false },
  },
  {
    name: 'connect',
    description: 'Draws an arrow between two nodes.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
] as const
const CONFIG = { apiKey: API_KEY, model: MODEL, system: SYSTEM, tools: TOOLS }

/** The opaque reasoning artifact each step carries, which must come back byte for byte. */
const reasoningMarker = (step: number) => `gAAAAB-encrypted-step-${step}`

function stepOf(callId: string) {
  return Number(callId.match(/\d+/)?.[0] ?? 0)
}

/** A step with tool calls, carrying its step's reasoning marker. */
function markedToolStep(calls: Array<{ id: string; name: string; input: unknown }>, text?: string) {
  return toolStep(calls, { text, reasoning: reasoningMarker(stepOf(calls[0].id)) })
}

function refusal() {
  return response([
    { id: 'msg_refusal', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'refusal', refusal: 'I can’t help with that.' }] },
  ])
}

function maxTokens() {
  return {
    ...response([
      { id: 'rs_cut', type: 'reasoning', summary: [], encrypted_content: 'gAAAAB-cut' },
      { id: 'msg_cut', type: 'message', status: 'incomplete', role: 'assistant', content: [{ type: 'output_text', text: 'I will add the fir', annotations: [] }] },
    ]),
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
  }
}

function contentFiltered() {
  return { ...response([]), status: 'incomplete', incomplete_details: { reason: 'content_filter' } }
}

/** Everything the adapter sent as history, in order. */
const history = (body: Body) => body.input as unknown[]

/** The tool results and user text at the end of a request. */
function tail(body: Body) {
  const items = body.input as Array<Record<string, unknown>>
  const found: { results: Array<{ callId: string; output: string; isError: boolean }>; userText: string | null } = {
    results: [],
    userText: null,
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.type === 'function_call_output') {
      const output = String(item.output)
      found.results.unshift({ callId: String(item.call_id), output: output.replace(/^Error: /, ''), isError: output.startsWith('Error: ') })
    } else if (item.type === 'message' && item.role === 'user' && found.userText === null && !found.results.length) {
      found.userText = String(item.content)
    } else {
      break
    }
  }
  return found
}

function checkRequest(body: Body) {
  expect(body).toMatchObject({
    model: MODEL,
    instructions: SYSTEM,
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoning: { effort: 'low' },
    max_output_tokens: 25000,
    cache_control: { type: 'ephemeral' },
  })
  expect(body.session_id).toEqual(expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/))
  expect(body.stream).toBeFalsy()
  expect(body.previous_response_id).toBeUndefined()
  expect(body.tool_choice).toBeUndefined()
  // Nothing in the body says who is asking.
  expect(body.user).toBeUndefined()
  expect(body.metadata).toBeUndefined()
  expect(body.tools).toEqual(
    TOOLS.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: true })),
  )
}

const ok = (body: unknown): Reply => ({ body })
/** `x-should-retry: false` stops the SDK's own retries, which would otherwise repeat a 429 or 5xx with backoff. */
const fail = (status: number, message: string, metadata?: Record<string, unknown>): Reply => ({
  status,
  body: errorBody(status, message, metadata),
  headers: { 'x-should-retry': 'false' },
})

type Harness = {
  createProviderSession: typeof import('../src/lib/assistant/providers/index').createProviderSession
  runAssistantTurn: typeof import('../src/lib/assistant/turn').runAssistantTurn
  AssistantError: typeof import('../src/lib/assistant/types').AssistantError
}

declare global {
  interface Window {
    __assistant?: Harness
  }
}

async function installHarness(page: Page) {
  await page.evaluate(async () => {
    // Built at runtime so the test transpiler leaves the browser-side import alone.
    const load = (path: string) => (new Function('path', 'return import(path)') as (path: string) => Promise<Record<string, unknown>>)(path)
    const [providers, turn, types] = await Promise.all([
      load('/src/lib/assistant/providers/index.ts'),
      load('/src/lib/assistant/turn.ts'),
      load('/src/lib/assistant/types.ts'),
    ])
    // The adapter loads up front. `optimizeDeps.include` in vite.config.ts means
    // its SDK does not make Vite re-optimise and reload the page, even on a cold cache.
    await load('/src/lib/assistant/providers/openrouter.ts')
    window.__assistant = { ...providers, ...turn, ...types } as unknown as Harness
  })
}

test.beforeEach(async ({ page }) => {
  await installTauriMock(page)
  await page.goto('/')
  await installHarness(page)
})

test('a two-step turn sends results back and replays history unchanged', async ({ page }) => {
  const mock = await routeOpenRouter(page, [
    ok(markedToolStep(
      [
        { id: 'call_1a', name: 'add_node', input: { label: 'Start' } },
        { id: 'call_1b', name: 'add_node', input: { label: 'End' } },
      ],
      'Adding two boxes.',
    )),
    ok(finalStep('Start and End are on the canvas.')),
  ])

  const result = await page.evaluate(async (config) => {
    const { createProviderSession, runAssistantTurn } = window.__assistant!
    const session = await createProviderSession(structuredClone(config) as never)
    const events: unknown[] = []
    const applied: unknown[] = []
    const outcome = await runAssistantTurn({
      session,
      host: {
        describeDiagram: () => 'Diagram: empty',
        applyToolCalls: (calls) => {
          applied.push(calls)
          return {
            results: calls.map((call) => ({ callId: call.id, output: `Added ${(call.input as { label: string }).label}`, isError: false })),
            summaries: calls.map((call) => `Added “${(call.input as { label: string }).label}”`),
          }
        },
      },
      userText: 'Draw a start and an end.',
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    })
    return { outcome, events, applied }
  }, CONFIG)

  expect(result.outcome).toBe('done')
  expect(result.events).toEqual([
    { type: 'text', text: 'Adding two boxes.' },
    { type: 'actions', summaries: ['Added “Start”', 'Added “End”'] },
    { type: 'text', text: 'Start and End are on the canvas.' },
  ])
  expect(result.applied).toEqual([
    [
      { id: 'call_1a', name: 'add_node', input: { label: 'Start' } },
      { id: 'call_1b', name: 'add_node', input: { label: 'End' } },
    ],
  ])

  expect(mock.bodies).toHaveLength(2)
  for (const body of mock.bodies) checkRequest(body)
  expect(history(mock.bodies[0])).toHaveLength(1)
  expect(tail(mock.bodies[0])).toEqual({ results: [], userText: 'Diagram: empty\n\nDraw a start and an end.' })
  expect(tail(mock.bodies[1])).toEqual({
    results: [
      { callId: 'call_1a', output: 'Added Start', isError: false },
      { callId: 'call_1b', output: 'Added End', isError: false },
    ],
    userText: null,
  })
  // Append-only: the second request starts with the first one's history, then the model's output as it came.
  const second = history(mock.bodies[1])
  expect(second.slice(0, 1)).toEqual(history(mock.bodies[0]))
  expect(JSON.stringify(second)).toContain(reasoningMarker(1))
  const firstReply = markedToolStep(
    [
      { id: 'call_1a', name: 'add_node', input: { label: 'Start' } },
      { id: 'call_1b', name: 'add_node', input: { label: 'End' } },
    ],
    'Adding two boxes.',
  )
  expect(second.slice(1, 1 + firstReply.output.length)).toEqual(firstReply.output)
  // One conversation, one sticky-routing key.
  expect(mock.bodies[1].session_id).toBe(mock.bodies[0].session_id)
})

test('the key goes only in Authorization, and no attribution headers are sent', async ({ page }) => {
  const mock = await routeOpenRouter(page, [ok(finalStep('Hello.'))])
  await page.evaluate(async (config) => {
    const session = await window.__assistant!.createProviderSession(structuredClone(config) as never)
    await session.sendUserMessage('Hello', new AbortController().signal)
  }, CONFIG)

  expect(mock.headers).toHaveLength(1)
  const headers = mock.headers[0]
  expect(headers.authorization).toBe(`Bearer ${API_KEY}`)
  expect(headers['http-referer']).toBeUndefined()
  expect(headers['x-title']).toBeUndefined()
  expect(headers['x-openrouter-title']).toBeUndefined()
  const elsewhere = Object.entries(headers).filter(([name, value]) => name !== 'authorization' && value.includes(API_KEY))
  expect(elsewhere).toEqual([])
  expect(JSON.stringify(mock.bodies[0])).not.toContain(API_KEY)
})

test('each session has its own random session id', async ({ page }) => {
  const mock = await routeOpenRouter(page, [ok(finalStep('Hello.'))])
  await page.evaluate(async (config) => {
    const { createProviderSession } = window.__assistant!
    const first = await createProviderSession(structuredClone(config) as never)
    await first.sendUserMessage('One', new AbortController().signal)
    await first.sendUserMessage('Two', new AbortController().signal)
    const second = await createProviderSession(structuredClone(config) as never)
    await second.sendUserMessage('Three', new AbortController().signal)
  }, CONFIG)

  expect(mock.bodies).toHaveLength(3)
  for (const body of mock.bodies) checkRequest(body)
  expect(mock.bodies[1].session_id).toBe(mock.bodies[0].session_id)
  expect(mock.bodies[2].session_id).not.toBe(mock.bodies[0].session_id)
})

test('malformed tool input reaches the caller as null', async ({ page }) => {
  await routeOpenRouter(page, [
    ok(markedToolStep([
      { id: 'call_1a', name: 'add_node', input: '{"label": "Sta' },
      { id: 'call_1b', name: 'add_node', input: { label: 'Fine' } },
    ])),
  ])
  const calls = await page.evaluate(async (config) => {
    const session = await window.__assistant!.createProviderSession(structuredClone(config) as never)
    const step = await session.sendUserMessage('Draw something', new AbortController().signal)
    return step.toolCalls
  }, CONFIG)
  expect(calls).toEqual([
    { id: 'call_1a', name: 'add_node', input: null },
    { id: 'call_1b', name: 'add_node', input: { label: 'Fine' } },
  ])
})

/** Sends "Hello" once per reply and collects how each attempt ended. */
async function attempts(page: Page, count: number) {
  return page.evaluate(
    async ({ config, count }) => {
      const { createProviderSession, AssistantError } = window.__assistant!
      const session = await createProviderSession(structuredClone(config) as never)
      const outcomes: Array<{ kind: string; message: string; isAssistantError: boolean } | { ended: string | null; text: string }> = []
      for (let attempt = 0; attempt < count; attempt += 1) {
        try {
          const step = await session.sendUserMessage('Hello', new AbortController().signal)
          outcomes.push({ ended: step.ended ?? null, text: step.text })
        } catch (error) {
          const typed = error as InstanceType<typeof AssistantError>
          outcomes.push({ kind: typed.kind, message: typed.message, isAssistantError: error instanceof AssistantError })
        }
      }
      return outcomes
    },
    { config: CONFIG, count },
  )
}

test('HTTP and network failures map to error kinds and leave history untouched', async ({ page }) => {
  const mock = await routeOpenRouter(page, [
    fail(401, 'No auth credentials found'),
    fail(429, 'Rate limit exceeded'),
    fail(400, `Invalid request parameters, and here is your key ${API_KEY}`),
    'drop',
    'drop',
    'drop',
    ok(finalStep('Hello.')),
  ])
  const outcomes = await attempts(page, 5)

  expect(outcomes.slice(0, 4)).toEqual([
    { kind: 'auth', message: 'The API key was rejected. Check it in Settings.', isAssistantError: true },
    { kind: 'rate_limit', message: 'OpenRouter is rate limiting this key. Wait a moment and try again.', isAssistantError: true },
    { kind: 'bad_request', message: expect.stringContaining('Invalid request parameters'), isAssistantError: true },
    { kind: 'network', message: 'Could not reach OpenRouter. Check your internet connection and try again.', isAssistantError: true },
  ])
  for (const outcome of outcomes) expect(JSON.stringify(outcome)).not.toContain(API_KEY)
  expect(outcomes[4]).toEqual({ ended: null, text: 'Hello.' })
  // 401, 429 and 400 once each, the dropped connection three times (two SDK retries), then the success.
  expect(mock.bodies).toHaveLength(7)
  // None of the failures was committed: the last request still holds a single user message.
  expect(history(mock.bodies[6])).toEqual(history(mock.bodies[0]))
})

test('OpenRouter’s own statuses read as what to do next', async ({ page }) => {
  const budget = 'Budget limit exceeded (weekly limit). Contact your org admin. $52.00 of $50.00 used; resets 2026-10-12T00:00:00.000Z.'
  const mock = await routeOpenRouter(page, [
    fail(402, 'Insufficient credits. Add more using https://openrouter.ai/credits'),
    fail(403, budget, { limit_source: 'openrouter_guardrail_budget', limit_usd: 50, spend_usd: 52 }),
    fail(404, 'No endpoints found for openai/gpt-6-luna.'),
    fail(408, 'Operation timed out. Please try again later.'),
    fail(502, 'Provider returned error'),
    fail(503, 'Service temporarily unavailable'),
    fail(500, 'Internal Server Error'),
    fail(504, 'Gateway timeout'),
    fail(422, 'Invalid argument'),
    ok(finalStep('Hello.')),
  ])
  const outcomes = await attempts(page, 10)

  const down = 'The chosen model’s provider is down or overloaded right now. Try again in a minute, or choose another model in Settings.'
  expect(outcomes).toEqual([
    {
      kind: 'bad_request',
      message: 'Your OpenRouter account or key is out of credits. Add credits on openrouter.ai, then try again.',
      isAssistantError: true,
    },
    { kind: 'bad_request', message: `OpenRouter declined the request: ${budget}`, isAssistantError: true },
    { kind: 'bad_request', message: 'OpenRouter does not know the chosen model. Check the model id in Settings.', isAssistantError: true },
    { kind: 'network', message: 'OpenRouter took too long to answer. Try again.', isAssistantError: true },
    { kind: 'server', message: down, isAssistantError: true },
    { kind: 'server', message: down, isAssistantError: true },
    { kind: 'server', message: 'OpenRouter had a problem answering. Try again.', isAssistantError: true },
    { kind: 'network', message: 'OpenRouter took too long to answer. Try again.', isAssistantError: true },
    { kind: 'bad_request', message: 'OpenRouter rejected the request: Invalid argument', isAssistantError: true },
    { ended: null, text: 'Hello.' },
  ])
  expect(mock.bodies).toHaveLength(10)
  expect(history(mock.bodies[9])).toEqual(history(mock.bodies[0]))
})

test('a 200 with a failed response maps its error_type through the same table', async ({ page }) => {
  const mock = await routeOpenRouter(page, [
    ok(failedResponse('payment_required', 'Insufficient credits')),
    ok(failedResponse('authentication', 'Invalid credentials')),
    ok(failedResponse('rate_limit_exceeded', 'Rate limit exceeded', 'rate_limit_exceeded')),
    ok(failedResponse('provider_overloaded', 'Overloaded')),
    ok(failedResponse('timeout', 'Upstream timed out')),
    ok(failedResponse('permission_denied', 'Request blocked by your guardrail')),
    ok(failedResponse('invalid_request', 'tools[0] is not supported by this model', 'invalid_prompt')),
    ok(failedResponse('server', 'Internal server error')),
    ok(failedResponse('refusal', 'The model refused to respond.', 'invalid_prompt')),
    ok(failedResponse('content_policy_violation', 'Flagged by a content filter.', 'image_content_policy_violation')),
    ok(finalStep('Hello.')),
  ])
  const outcomes = await attempts(page, 11)

  expect(outcomes).toEqual([
    {
      kind: 'bad_request',
      message: 'Your OpenRouter account or key is out of credits. Add credits on openrouter.ai, then try again.',
      isAssistantError: true,
    },
    { kind: 'auth', message: 'The API key was rejected. Check it in Settings.', isAssistantError: true },
    { kind: 'rate_limit', message: 'OpenRouter is rate limiting this key. Wait a moment and try again.', isAssistantError: true },
    {
      kind: 'server',
      message: 'The chosen model’s provider is down or overloaded right now. Try again in a minute, or choose another model in Settings.',
      isAssistantError: true,
    },
    { kind: 'network', message: 'OpenRouter took too long to answer. Try again.', isAssistantError: true },
    { kind: 'bad_request', message: 'OpenRouter declined the request: Request blocked by your guardrail', isAssistantError: true },
    { kind: 'bad_request', message: 'OpenRouter rejected the request: tools[0] is not supported by this model', isAssistantError: true },
    { kind: 'server', message: 'OpenRouter had a problem answering. Try again.', isAssistantError: true },
    { ended: 'refusal', text: '' },
    { ended: 'refusal', text: '' },
    { ended: null, text: 'Hello.' },
  ])
  // A failed response is never committed, refusals included.
  expect(mock.bodies).toHaveLength(11)
  expect(history(mock.bodies[10])).toEqual(history(mock.bodies[0]))
})

test('an abort mid-request rejects as aborted and the same call can be retried', async ({ page }) => {
  const mock = await routeOpenRouter(page, ['hang', 'hang', ok(finalStep('Done.'))])
  const result = await page.evaluate(async (config) => {
    const { createProviderSession, runAssistantTurn } = window.__assistant!
    const session = await createProviderSession(structuredClone(config) as never)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    let kind = ''
    try {
      await session.sendUserMessage('Hello', controller.signal)
    } catch (error) {
      kind = (error as { kind: string }).kind
    }
    // Through the loop, a cancel is an outcome rather than a throw.
    const loopController = new AbortController()
    setTimeout(() => loopController.abort(), 300)
    const host = { describeDiagram: () => 'Diagram: empty', applyToolCalls: () => ({ results: [], summaries: [] }) }
    const outcome = await runAssistantTurn({ session, host, userText: 'Hello', signal: loopController.signal, onEvent: () => {} })
    const retried = await session.sendUserMessage('Hello', new AbortController().signal)
    return { kind, outcome, text: retried.text }
  }, CONFIG)

  expect(result).toEqual({ kind: 'aborted', outcome: 'cancelled', text: 'Done.' })
  expect(mock.bodies).toHaveLength(3)
  expect(mock.bodies[2]).toEqual(mock.bodies[0])
})

test('a cancelled turn’s unanswered calls are closed out before the next message', async ({ page }) => {
  const mock = await routeOpenRouter(page, [
    ok(markedToolStep([
      { id: 'call_1a', name: 'add_node', input: { label: 'A' } },
      { id: 'call_1b', name: 'connect', input: { from: 'A', to: 'B' } },
    ])),
    ok(finalStep('Okay.')),
  ])
  const outcomes = await page.evaluate(async (config) => {
    const { createProviderSession, runAssistantTurn } = window.__assistant!
    const session = await createProviderSession(structuredClone(config) as never)
    const controller = new AbortController()
    const host = {
      describeDiagram: () => 'Diagram: empty',
      // The user presses Stop while the first step is being applied.
      applyToolCalls: () => {
        controller.abort()
        return { results: [], summaries: [] }
      },
    }
    const first = await runAssistantTurn({ session, host, userText: 'Draw A and B', signal: controller.signal, onEvent: () => {} })
    const second = await runAssistantTurn({
      session,
      host: { ...host, describeDiagram: () => 'Diagram: A' },
      userText: 'Never mind',
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    return [first, second]
  }, CONFIG)

  expect(outcomes).toEqual(['cancelled', 'done'])
  expect(mock.bodies).toHaveLength(2)
  const last = tail(mock.bodies[1])
  expect(last.userText).toBe('Diagram: A\n\nNever mind')
  expect(last.results.map((result) => [result.callId, result.isError])).toEqual([
    ['call_1a', true],
    ['call_1b', true],
  ])
  for (const result of last.results) expect(result.output).toMatch(/^Cancelled/)
  expect(JSON.stringify(history(mock.bodies[1]))).toContain(reasoningMarker(1))
})

test('refusal and max_tokens end the turn without committing the reply', async ({ page }) => {
  const mock = await routeOpenRouter(page, [
    ok(refusal()),
    ok(contentFiltered()),
    ok(maxTokens()),
    ok(finalStep('Here you go.')),
  ])
  const outcomes = await page.evaluate(async (config) => {
    const { createProviderSession, runAssistantTurn } = window.__assistant!
    const session = await createProviderSession(structuredClone(config) as never)
    const host = { describeDiagram: () => 'Diagram: empty', applyToolCalls: () => ({ results: [], summaries: [] }) }
    const events: unknown[] = []
    const run = (userText: string) =>
      runAssistantTurn({ session, host, userText, signal: new AbortController().signal, onEvent: (event) => events.push(event) })
    return { outcomes: [await run('declined ask'), await run('filtered ask'), await run('long ask'), await run('carry on')], events }
  }, CONFIG)

  expect(outcomes.outcomes).toEqual(['refusal', 'refusal', 'max_tokens', 'done'])
  expect(outcomes.events).toEqual([{ type: 'text', text: 'Here you go.' }])
  // Declined messages are dropped; the truncated turn keeps the user's words but not the cut-off reply.
  const sent = JSON.stringify(history(mock.bodies[3]))
  expect(sent).not.toContain('declined ask')
  expect(sent).not.toContain('filtered ask')
  expect(sent).toContain('long ask')
  expect(sent).not.toContain('I will add the fir')
  expect(sent).not.toContain('gAAAAB-cut')
  expect(history(mock.bodies[3])).toHaveLength(2)
})

test('the loop stops with interrupted or step_limit and sends nothing more', async ({ page }) => {
  const step = (n: number) => ok(markedToolStep([{ id: `call_${n}a`, name: 'add_node', input: { label: `N${n}` } }]))
  const mock = await routeOpenRouter(page, [step(1), step(2), step(3), ok(finalStep('Done.'))])
  const result = await page.evaluate(async (config) => {
    const { createProviderSession, runAssistantTurn } = window.__assistant!
    const okHost = (applied: string[]) => ({
      describeDiagram: () => 'Diagram: empty',
      applyToolCalls: (calls: readonly { id: string }[]) => {
        applied.push(...calls.map((call) => call.id))
        return { results: calls.map((call) => ({ callId: call.id, output: 'ok', isError: false })), summaries: [] }
      },
    })
    const signal = new AbortController().signal

    const gone = await createProviderSession(structuredClone(config) as never)
    const interrupted = await runAssistantTurn({
      session: gone,
      host: { describeDiagram: () => 'Diagram: empty', applyToolCalls: () => null },
      userText: 'Draw',
      signal,
      onEvent: () => {},
    })

    const session = await createProviderSession(structuredClone(config) as never)
    const applied: string[] = []
    const limited = await runAssistantTurn({ session, host: okHost(applied), userText: 'Draw lots', signal, maxSteps: 2, onEvent: () => {} })
    const after = await runAssistantTurn({ session, host: okHost(applied), userText: 'Thanks', signal, onEvent: () => {} })
    return { interrupted, limited, after, applied }
  }, CONFIG)

  expect(result).toEqual({ interrupted: 'interrupted', limited: 'step_limit', after: 'done', applied: ['call_2a', 'call_3a'] })
  // One request for the interrupted turn, two for the limited one, one for the follow-up.
  expect(mock.bodies).toHaveLength(4)
  // The step-limited turn's last calls were never reported, so the follow-up closes them out.
  const last = tail(mock.bodies[3])
  expect(last.results).toEqual([{ callId: 'call_3a', output: expect.stringMatching(/^Cancelled/), isError: true }])
  expect(last.userText).toBe('Diagram: empty\n\nThanks')
})
