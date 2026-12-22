import { describe, it, expect, vi, beforeEach } from 'vitest'
import { must } from './_helpers/must'
import type { ScrapeStreamEvent } from '@/lib/types/scrape-progress'

// Mock heavy dependencies before importing the route

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}))

const getCachedScrapeDataMock = vi.fn()
const setCachedScrapeDataMock = vi.fn()
vi.mock('@/lib/utils/scraper-cache', () => ({
  getCachedScrapeData: (...args: unknown[]) => getCachedScrapeDataMock(...args),
  setCachedScrapeData: (...args: unknown[]) => setCachedScrapeDataMock(...args),
}))

const extractTextMock = vi.fn()
vi.mock('@/lib/utils/scraper', () => ({
  extractTextFromHTML: (...args: unknown[]) => extractTextMock(...args),
}))

const extractMetadataMock = vi.fn()
vi.mock('@/lib/utils/metadata-extractor', () => ({
  extractMetadata: (...args: unknown[]) => extractMetadataMock(...args),
}))

const scrapeWithPlaywrightMock = vi.fn()
const shouldUseDynamicScrapingMock = vi.fn()
vi.mock('@/lib/utils/playwright-scraper', () => ({
  scrapeWithPlaywright: (...args: unknown[]) => scrapeWithPlaywrightMock(...args),
  shouldUseDynamicScraping: (...args: unknown[]) => shouldUseDynamicScrapingMock(...args),
}))

const analyzeLandingPageMock = vi.fn()
vi.mock('@/lib/utils/analyzer', () => ({
  analyzeLandingPage: (...args: unknown[]) => analyzeLandingPageMock(...args),
}))

const checkRateLimitMock = vi.fn()
vi.mock('@/lib/utils/rate-limit', () => ({
  scrapeLandingRateLimit: null,
  scrapeLandingIpRateLimit: 'scrape-ip-limiter',
  checkRateLimit: (...args: unknown[]) => checkRateLimitMock(...args),
  checkUserAndIpRateLimit: (...args: unknown[]) => checkRateLimitMock(...args),
  getRateLimitHeaders: () => ({}),
}))

vi.mock('@/lib/utils/get-client-ip', () => ({
  getClientIp: () => '127.0.0.1',
}))

const getUserMock = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: () => getUserMock(),
    },
  }),
}))

// Import after all vi.mock calls
import { POST } from '@/app/api/scrape-landing/stream/route'

async function readStreamEvents(response: Response): Promise<ScrapeStreamEvent[]> {
  if (!response.body) return []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events: ScrapeStreamEvent[] = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (let idx = buffer.indexOf('\n'); idx !== -1; idx = buffer.indexOf('\n')) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) events.push(JSON.parse(line) as ScrapeStreamEvent)
    }
  }
  return events
}

function buildRequest(body: unknown): Request {
  return new Request('http://localhost/api/scrape-landing/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const validAnalysis = {
  valueProp: 'a',
  targetAudience: 'b',
  primaryCTA: 'c',
  toneFingerprint: 'd',
  objections: [],
  proofPoints: [],
  angles: ['x'],
  opportunities: [],
}

describe('POST /api/scrape-landing/stream', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // Default to an authenticated user so the route's auth gate doesn't
    // short-circuit every test; specific tests can override to test 401.
    getUserMock.mockReset().mockResolvedValue({ data: { user: { id: 'user-123' } } })
    getCachedScrapeDataMock.mockReset().mockResolvedValue({ fromCache: false, data: null })
    setCachedScrapeDataMock.mockReset().mockResolvedValue(true)
    extractTextMock.mockReset().mockReturnValue({
      content: '<p>Page</p>',
      wordCount: 42,
      extractionMethod: 'static',
    })
    extractMetadataMock.mockReset().mockReturnValue({
      title: 'Title',
      description: 'Desc',
      ogTitle: 'OG Title',
      ogSiteName: 'Example',
    })
    shouldUseDynamicScrapingMock.mockReset().mockReturnValue(false)
    scrapeWithPlaywrightMock.mockReset()
    analyzeLandingPageMock.mockReset().mockResolvedValue(validAnalysis)
    checkRateLimitMock.mockReset().mockResolvedValue({
      success: true,
      limit: 20,
      remaining: 19,
      reset: 0,
    })

    // Mock global fetch for HTML retrieval
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('<html><head><title>Test</title></head><body>Hi</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    )
  })

  it('returns 400 for invalid body', async () => {
    const response = await POST(buildRequest({ url: 'not-a-url' }) as never)
    expect(response.status).toBe(400)
    expect(response.headers.get('Content-Type')).toContain('application/json')
  })

  it('returns 401 when the caller has no Supabase session', async () => {
    getUserMock.mockResolvedValueOnce({ data: { user: null } })
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(response.status).toBe(401)
    expect(response.headers.get('Content-Type')).toContain('application/json')
  })

  it('returns 429 when rate limit exceeded (not a stream)', async () => {
    checkRateLimitMock.mockResolvedValue({
      success: false,
      limit: 20,
      remaining: 0,
      reset: 100,
    })

    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(response.status).toBe(429)
    expect(response.headers.get('Content-Type')).toContain('application/json')
  })

  it('applies the per-IP limit on top of the per-user one', async () => {
    await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      null,
      'scrape-ip-limiter',
      'user-123',
      '127.0.0.1',
    )
  })

  it('happy path emits expected events in order', async () => {
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/x-ndjson')

    const events = await readStreamEvents(response)
    const types = events.map((e) => e.type)
    const stages = events
      .filter((e): e is Extract<ScrapeStreamEvent, { type: 'stage' }> => e.type === 'stage')
      .map((e) => e.stageId)

    expect(types[types.length - 1]).toBe('complete')
    expect(stages).toEqual(['connecting', 'fetching', 'extracting', 'analyzing', 'synthesizing'])
  })

  it('includes analysis in complete event when analyzer succeeds', async () => {
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    const events = await readStreamEvents(response)
    const completeEvent = events.find((e) => e.type === 'complete')
    expect(completeEvent?.type).toBe('complete')
    if (completeEvent?.type === 'complete') {
      expect(completeEvent.data.analysis?.valueProp).toBe('a')
    }
  })

  it('complete event still fires when analyzer throws (analysis undefined)', async () => {
    analyzeLandingPageMock.mockRejectedValue(new Error('AI exploded'))
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    const events = await readStreamEvents(response)
    const completeEvent = events.find((e) => e.type === 'complete')
    expect(completeEvent).toBeDefined()
    if (completeEvent?.type === 'complete') {
      expect(completeEvent.data.analysis).toBeUndefined()
    }
    // No error event
    expect(events.find((e) => e.type === 'error')).toBeUndefined()
  })

  it('cache hit path: skips fetching, emits extracting with cached:true', async () => {
    getCachedScrapeDataMock.mockResolvedValue({
      fromCache: true,
      data: {
        content: '<p>Cached</p>',
        metadata: { title: 'Cached', ogTitle: 'Cached OG' },
        url: 'https://example.com',
        wordCount: 10,
        extractionMethod: 'static',
      },
      ttl: 3600,
    })

    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    const events = await readStreamEvents(response)
    const stages = events
      .filter((e): e is Extract<ScrapeStreamEvent, { type: 'stage' }> => e.type === 'stage')
      .map((e) => e.stageId)

    expect(stages).not.toContain('fetching')
    expect(stages).toEqual(['connecting', 'extracting', 'analyzing', 'synthesizing'])

    const extractingEvent = must(
      events.find(
        (e): e is Extract<ScrapeStreamEvent, { type: 'stage' }> =>
          e.type === 'stage' && e.stageId === 'extracting',
      ),
    )
    expect(extractingEvent.context?.cached).toBe(true)

    expect(global.fetch).not.toHaveBeenCalled()
  })

  async function errorMessageFor(): Promise<string> {
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    const events = await readStreamEvents(response)
    expect(events.find((e) => e.type === 'complete')).toBeUndefined()
    const errorEvent = events.find((e) => e.type === 'error')
    if (errorEvent?.type !== 'error') throw new Error('no error event')
    return errorEvent.message
  }

  it('emits a friendly error event when the site answers with a 5xx', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('', { status: 500, statusText: 'Internal Server Error' }),
    )

    const message = await errorMessageFor()
    expect(message).toMatch(/having trouble/i)
    expect(message).not.toMatch(/500|Internal Server Error|Failed to fetch/)
  })

  it('says the site blocked us on a 403', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('', { status: 403, statusText: 'Forbidden' }),
    )
    const message = await errorMessageFor()
    expect(message).toMatch(/blocked/i)
    expect(message).not.toMatch(/403|Forbidden/)
  })

  it('says the page was not found on a 404', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('', { status: 404, statusText: 'Not Found' }),
    )
    const message = await errorMessageFor()
    expect(message).toMatch(/couldn't find that page/i)
    expect(message).not.toMatch(/404/)
  })

  it('says the site took too long when the fetch is aborted', async () => {
    vi.spyOn(global, 'fetch').mockRejectedValue(
      new DOMException('This operation was aborted', 'AbortError'),
    )
    const message = await errorMessageFor()
    expect(message).toMatch(/took too long/i)
    expect(message).not.toMatch(/aborted/i)
  })

  it('says it could not reach the site on a refused connection', async () => {
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 93.184.215.14:443'), {
        code: 'ECONNREFUSED',
      }),
    })
    vi.spyOn(global, 'fetch').mockRejectedValue(refused)
    const message = await errorMessageFor()
    expect(message).toMatch(/couldn't reach/i)
    expect(message).not.toMatch(/fetch failed|ECONNREFUSED/)
  })

  it('never forwards an unknown internal error message', async () => {
    getCachedScrapeDataMock.mockRejectedValue(new Error('redis: WRONGPASS secret-host:6379'))
    const message = await errorMessageFor()
    expect(message).not.toMatch(/redis|WRONGPASS|secret-host/)
    expect(message.length).toBeGreaterThan(10)
  })

  it('still reports the raw error to Sentry', async () => {
    const Sentry = await import('@sentry/nextjs')
    vi.mocked(Sentry.captureException).mockClear()
    const raw = new DOMException('This operation was aborted', 'AbortError')
    vi.spyOn(global, 'fetch').mockRejectedValue(raw)
    await errorMessageFor()
    expect(Sentry.captureException).toHaveBeenCalledWith(raw, expect.anything())
  })

  it('maps a Playwright load failure status too', async () => {
    scrapeWithPlaywrightMock.mockRejectedValue(
      new Error('Dynamic scraping failed: Failed to load page: 403 Forbidden'),
    )
    const response = await POST(
      buildRequest({ url: 'https://example.com', useDynamic: true }) as never,
    )
    const events = await readStreamEvents(response)
    const errorEvent = events.find((e) => e.type === 'error')
    if (errorEvent?.type !== 'error') throw new Error('no error event')
    expect(errorEvent.message).toMatch(/blocked/i)
    expect(errorEvent.message).not.toMatch(/Dynamic scraping|403/)
  })

  it('falls back from dynamic to static when Playwright throws', async () => {
    shouldUseDynamicScrapingMock.mockReturnValue(true)
    scrapeWithPlaywrightMock.mockRejectedValue(new Error('browser crashed'))

    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    const events = await readStreamEvents(response)
    expect(events.find((e) => e.type === 'complete')).toBeDefined()
  })

  it('logs the visitor URL as data, never as the format string', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    shouldUseDynamicScrapingMock.mockReturnValue(true)
    scrapeWithPlaywrightMock.mockRejectedValue(new Error('browser crashed'))
    await readStreamEvents(await POST(buildRequest({ url: 'https://example.com/%s' }) as never))
    for (const [format] of warn.mock.calls) expect(String(format)).not.toContain('example.com')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('%s'),
      'https://example.com/%s',
      expect.any(Error),
    )
  })

  it('uses Playwright directly when useDynamic=true is requested', async () => {
    scrapeWithPlaywrightMock.mockResolvedValue({
      content: '<p>Dyn</p>',
      metadata: { title: 'Dyn' },
      wordCount: 5,
      extractionMethod: 'dynamic',
      finalUrl: 'https://example.com',
      loadTime: 500,
    })

    const response = await POST(
      buildRequest({ url: 'https://example.com', useDynamic: true }) as never,
    )
    const events = await readStreamEvents(response)
    expect(events.find((e) => e.type === 'complete')).toBeDefined()
    expect(scrapeWithPlaywrightMock).toHaveBeenCalledWith('https://example.com')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('sets Cache-Control: no-cache on the stream response', async () => {
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(response.headers.get('Cache-Control')).toContain('no-cache')
  })

  it('sets X-Content-Type-Options: nosniff on the stream response', async () => {
    const response = await POST(buildRequest({ url: 'https://example.com' }) as never)
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })
})
