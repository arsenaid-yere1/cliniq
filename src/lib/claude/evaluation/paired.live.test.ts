import { expect, it, vi } from 'vitest'
import type { CallClaudeToolOptions } from '../client'
import { instrument, runPairs, type Arm, type Fixture } from './paired-runner'

// Always start from the baseline request before instrument selects each paired arm.
vi.mock('../extraction-config', () => ({
  pdfExtractionModel: () => 'claude-sonnet-4-6',
  followUpIntakeModel: () => 'claude-sonnet-4-6',
}))
let current: Arm | undefined
vi.mock('../../qc/review-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../qc/review-config')>()),
  qualityReviewModel: () => current?.model,
}))
vi.mock('../client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../client')>()
  return {
    ...real,
    callClaudeTool<T>(options: CallClaudeToolOptions<T>) {
      if (!current) throw Error('No paired arm')
      return real.callClaudeTool(instrument(options, current, real.anthropic))
    },
  }
})

it.skipIf(process.env.RUN_MODEL_PAIRS !== '1')(
  'evaluates synthetic fixtures only',
  async () => {
    const fixtures: Fixture[] =
      process.env.MODEL_EVAL_SUITE === 'haiku'
        ? [
            ...(await (await import('./pdf-fixtures')).pdfFixtures(process.env.MODEL_EVAL_REFERENCE_DIR)),
            ...(await import('./intake-fixtures')).intakeFixtures(),
          ]
        : (await import('./qc-fixtures')).reviewFixtures()
    await runPairs(fixtures, (arm) => {
      current = arm
    })
  },
  6 * 60 * 60 * 1000,
)

// Exercise the exact partial mocks without API access, including the legacy
// alias import, the grounded preflight, and the shorter intake timeout.
it('intercepts production calls before token counting and preserves stream options', async () => {
  const { anthropic } = await import('../client')
  const { mockToolUseResponse } = await import('@/test-utils/anthropic-mock')
  const { Budget, haiku, candidate } = await import('./cost')
  const { reviewFixtures } = await import('./qc-fixtures')
  const { intakeFixtures } = await import('./intake-fixtures')
  const count = vi
    .spyOn(anthropic.messages, 'countTokens')
    .mockImplementation(
      () => Promise.resolve({ input_tokens: 75 }) as ReturnType<typeof anthropic.messages.countTokens>,
    )
  const stream = vi.spyOn(anthropic.messages, 'stream')
  const qc = reviewFixtures()
  try {
    for (const fixture of [intakeFixtures()[0], qc[0], qc[1]]) {
      const model = fixture.category === 'intake' ? haiku : candidate
      current = { fixture, model, attempts: [], promptHash: '', budget: new Budget(1) }
      const input =
        model === haiku
          ? { chiefComplaint: 'Left knee pain.', intervalHistory: '' }
          : { findings: [], coverage_limited: false, summary: null, overall_assessment: 'clean' }
      stream.mockReturnValue({
        finalMessage: async () => mockToolUseResponse({ model, toolName: fixture.tool, input }),
      } as ReturnType<typeof anthropic.messages.stream>)
      count.mockClear()
      const result = await fixture.invoke()
      expect(result.error).toBeUndefined()
      expect(current.attempts).toHaveLength(1)
      expect(count.mock.calls.map(([params]) => params.model)).toEqual(
        fixture.category === 'grounded' ? [model, 'claude-sonnet-4-6', model] : [model],
      )
      expect(stream.mock.lastCall?.[0].model).toBe(model)
      if (model === haiku) expect(stream.mock.lastCall?.[1]).toMatchObject({ timeout: 10000, maxRetries: 0 })
    }
  } finally {
    current = undefined
    vi.restoreAllMocks()
  }
})
