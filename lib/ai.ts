import Anthropic from '@anthropic-ai/sdk'
// .mjs path on purpose: Vite/Vitest mis-resolves the bare subpath through the SDK's exports map.
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema.mjs'
import { z } from 'zod'

/**
 * Single entry point for every Claude call in the app. Routes never build
 * requests themselves: they pass a prompt + a zod schema and get typed data back.
 */

export const CLAUDE_MODEL = 'claude-sonnet-5-5'

let client: Anthropic | null = null

// How long to wait for Claude to start answering (response headers), per attempt. Four
// attempts of one call stay inside a route's 300 s limit, so a call Claude never answers
// ends in a message, not a spinner. (Several slow calls in one run can still add up past
// the limit; that needs a deadline in the route.)
const DEFAULT_TIMEOUT_MS = 45_000

// How long a started answer may stay silent. Claude keeps sending pings while it thinks,
// so this much silence means the stream is dead, however long the answer itself takes.
const DEFAULT_STALL_MS = 120_000

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * A fetch whose response body fails with a timeout error once no byte has arrived for
 * `stallMs`. The SDK's own timeout ends at the response headers, so without this a
 * stream that starts and then goes silent waits until the platform kills the route.
 */
export function fetchWithStallGuard(stallMs: number, baseFetch: Fetch = fetch): Fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init)
    if (!response.body) return response
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Anthropic.APIConnectionTimeoutError({
                  message: `Claude sent nothing for ${stallMs} ms mid-answer`,
                }),
              ),
            stallMs,
          )
        })
        try {
          const { done, value } = await Promise.race([reader.read(), stalled])
          if (done) controller.close()
          else controller.enqueue(value)
        } catch (error) {
          // Frees the connection; the read error itself is what the caller must see.
          reader.cancel(error).catch(() => {})
          throw error
        } finally {
          clearTimeout(timer)
        }
      },
      cancel: (reason) => reader.cancel(reason),
    })
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

function getClient(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('Missing ANTHROPIC_API_KEY environment variable')
  }
  // The SDK retries 408/409/429/5xx and connection errors with backoff itself.
  client ??= new Anthropic({
    maxRetries: 3,
    timeout: Number(process.env.ANTHROPIC_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
    fetch: fetchWithStallGuard(Number(process.env.ANTHROPIC_STALL_MS) || DEFAULT_STALL_MS),
  })
  return client
}

type Effort = 'low' | 'medium' | 'high'

interface StructuredRequest<T extends z.ZodTypeAny> {
  system: string
  messages: Anthropic.Beta.BetaMessageParam[]
  schema: T
  /** Defaults to medium for every route (Sonnet 5.5's own default is high). */
  effort?: Effort
  maxTokens?: number
}

const jsonSchemaCache = new WeakMap<z.ZodTypeAny, Record<string, unknown>>()

function toOutputSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  let cached = jsonSchemaCache.get(schema)
  if (!cached) {
    // io: 'input' describes what Claude must send, i.e. what schema.parse() accepts.
    const raw: Record<string, unknown> = z.toJSONSchema(schema, {
      target: 'draft-7',
      io: 'input',
      reused: 'inline',
    })
    delete raw.$schema
    // Moves constraints structured outputs can't enforce (minLength, minItems>1,
    // ...) into descriptions; the zod parse below still enforces them.
    cached = transformJSONSchema(raw)
    jsonSchemaCache.set(schema, cached)
  }
  return cached
}

/**
 * Calls Claude with structured outputs and validates the result against the
 * zod schema (so `.trim()`, `.default()` and `.min()` still apply).
 */
export async function generateStructured<T extends z.ZodTypeAny>({
  system,
  messages,
  schema,
  effort = 'medium',
  maxTokens = 32000,
}: StructuredRequest<T>): Promise<z.infer<T>> {
  // Streaming keeps long generations clear of HTTP timeouts.
  const response = await getClient()
    .beta.messages.stream({
      model: CLAUDE_MODEL,
      // If a safety classifier declines, the API retries on a suitable model
      // inside the same call instead of failing the user's generation.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages,
      output_config: {
        effort,
        format: { type: 'json_schema', schema: toOutputSchema(schema) },
      },
    })
    .finalMessage()

  if (response.stop_reason === 'refusal') {
    throw new Error('The AI declined to process this page')
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('AI response was cut off before it finished')
  }

  const text = response.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('')
  if (!text) {
    throw new Error('No response from Claude')
  }

  // Model-output problems must not surface as the caller's request ZodError.
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('AI returned malformed JSON')
  }
  const result = schema.safeParse(json)
  if (!result.success) {
    throw new Error('AI returned an unexpected format')
  }
  return result.data
}

/**
 * Rate-limit details from a Claude 429, for Sentry context and the client.
 */
export function extractRateLimitInfo(error: unknown): {
  limit?: number
  remaining?: number
  resetTime?: string
} {
  if (!(error instanceof Anthropic.APIError) || !error.headers) return {}
  const get = (name: string) => error.headers?.get(name) ?? undefined
  const limit = get('anthropic-ratelimit-requests-limit')
  const remaining = get('anthropic-ratelimit-requests-remaining')
  return {
    limit: limit ? parseInt(limit, 10) : undefined,
    remaining: remaining ? parseInt(remaining, 10) : undefined,
    resetTime: get('anthropic-ratelimit-requests-reset'),
  }
}

export function isRateLimitError(error: unknown): boolean {
  return error instanceof Anthropic.RateLimitError
}

/** What a user sees when Claude is down; nothing they set up is lost. */
export const AI_UNAVAILABLE_MESSAGE =
  'The AI writer is not reachable right now. Your page and settings are saved, so try again in a few minutes.'

// What an `error` event inside a started answer says when Claude itself is failing.
const STREAM_OUTAGE_TYPES = new Set(['overloaded_error', 'api_error', 'timeout_error'])

/**
 * Claude could not be reached or failed on its side (5xx, overloaded, timeout,
 * connection, or our key refused), after the SDK's own retries. An answer can also
 * fail after it started: then the SDK reports an error event without a status, or,
 * when the connection drops, a plain AnthropicError around fetch's TypeError.
 */
export function isAiUnavailableError(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError) return true
  if (!(error instanceof Anthropic.APIError)) {
    return error instanceof Anthropic.AnthropicError && error.cause instanceof TypeError
  }
  if (error.status === undefined) return STREAM_OUTAGE_TYPES.has(error.type ?? '')
  const status = error.status
  return status >= 500 || status === 401 || status === 403
}
