import { it, expect, vi, afterEach, beforeEach } from 'vitest'
import { z } from 'zod'
import { callClaudeTool } from '../client'
import { measureReview } from '../review-metrics'
import { createMockAnthropic, makeApiError, mockToolUseResponse } from '@/test-utils/anthropic-mock'
import { candidate, sonnet } from './cost'

const stub = createMockAnthropic()
const message = (model: string, value: unknown) =>
  mockToolUseResponse({ model, toolName: 'review', input: { value } })
const run = () =>
  measureReview('grounded', candidate, (onAttempt) =>
    callClaudeTool({
      model: candidate,
      fallbackModel: sonnet,
      onAttempt,
      includeServingModel: true,
      _client: stub,
      system: 'SECRET',
      tools: [],
      toolName: 'review',
      toolChoice: { type: 'auto' },
      messages: [],
      maxTokens: 16000,
      parse: (raw) => z.object({ value: z.string() }).safeParse(raw),
    }),
  )
beforeEach(() => {
  stub._create.mockReset()
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(Math, 'random').mockReturnValue(0)
})
afterEach(() => vi.restoreAllMocks())
it('simulates a timeout, overload, rate limit and successful fallback without weakening paid limits', async () => {
  stub._create
    .mockRejectedValueOnce(Error('timed out SECRET'))
    .mockRejectedValueOnce(makeApiError(529, 'SECRET'))
    .mockRejectedValueOnce(makeApiError(429, 'SECRET'))
    .mockResolvedValueOnce(message(sonnet, 'SECRET'))
  expect((await run()).servingModel).toBe(sonnet)
  expect(console.info).toHaveBeenCalledWith(
    '[quality-review-generation]',
    expect.objectContaining({
      primary: candidate,
      served: sonnet,
      attempts: 4,
      retries: 3,
      timeouts: 1,
      failures: 2,
      fallback: true,
      unmeteredAttempts: 3,
      estimatedUsd: null,
      knownUsd: 0.0033,
      outcome: 'generated',
    }),
  )
  expect(
    JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.warn).mock.calls]),
  ).not.toContain('SECRET')
})
it('counts rejected and accepted generations in the reported cost', async () => {
  stub._create.mockResolvedValueOnce(message(candidate, 1)).mockResolvedValueOnce(message(candidate, 'ok'))
  await run()
  expect(console.info).toHaveBeenCalledWith(
    '[quality-review-generation]',
    expect.objectContaining({
      attempts: 2,
      retries: 1,
      validationFailures: 1,
      estimatedUsd: 0.0088,
      tokens: { input: 200, output: 400, cacheRead: 0, cacheWrite: 0 },
    }),
  )
})
it('reports truncations and terminal fallback failures', async () => {
  stub._create.mockResolvedValueOnce({ ...message(candidate, 'secret'), stop_reason: 'max_tokens' })
  expect((await run()).error).toContain('max_tokens')
  expect(console.info).toHaveBeenCalledWith(
    '[quality-review-generation]',
    expect.objectContaining({ truncations: 1, outcome: 'failed' }),
  )
  stub._create.mockRejectedValue(makeApiError(529))
  expect((await run()).error).toBeTruthy()
  expect(console.info).toHaveBeenCalledWith(
    '[quality-review-generation]',
    expect.objectContaining({ fallback: true, attempts: 6, outcome: 'failed' }),
  )
})
it('separates preflight rejection from billed attempts', async () => {
  await measureReview('grounded', candidate, async () => ({ error: 'SECRET' }))
  expect(console.info).toHaveBeenCalledWith(
    '[quality-review-generation]',
    expect.objectContaining({ outcome: 'preflight_failed', attempts: 0 }),
  )
})
