import { instrument, type Arm } from './paired-runner'
import { callClaudeTool, anthropic } from '../client'
import { mockToolUseResponse } from '@/test-utils/anthropic-mock'
import { expect, it, vi } from 'vitest'
import { Budget, candidate, cost, haiku, sonnet } from './cost'
import { validTool, compare, type Trial } from './scoring'
import type { ClaudeAttempt } from '../client'
import { chart, matchesReports } from './expected-facts'
import { intakeFixtures } from './intake-fixtures'

const usage = {
  input_tokens: 99_998,
  output_tokens: 200,
  cache_read_input_tokens: 1,
  cache_creation_input_tokens: 1,
}
const event: ClaudeAttempt = {
  requested: haiku,
  served: haiku,
  elapsedMs: 10,
  repair: false,
  fallback: false,
  outcome: 'accepted',
  toolCount: 1,
  tool: 'correct',
  stop: 'tool_use',
  usage,
}

it('charges both buckets and switches the entire Haiku request above 100k', () => {
  expect(cost(haiku, usage)).toBeCloseTo(0.010099935, 10)
  expect(cost(haiku, { ...usage, input_tokens: 99_999 })).toBeCloseTo(0.050500175, 10)
  expect(cost(candidate, usage)).toBeCloseTo(0.4039972, 10)
})
it('settles every reservation and latches on unknown or excessive usage', () => {
  const budget = new Budget(0.02)
  budget.reserve(haiku, 100000, 1000)
  budget.settle(event)
  expect(budget.spent).toBe(cost(haiku, usage))
  expect(() => budget.reserve(haiku, 100000, 1000)).toThrow()
  expect(() => budget.reserve(haiku, 1, 1)).toThrow()
  const other = new Budget(1)
  other.reserve(haiku, 1, 1)
  other.settle({ ...event, usage: undefined })
  expect(other.stopped).toBe(true)
  for (const n of [0, -1, NaN, Infinity]) expect(() => new Budget(n)).toThrow()
})
it('disqualifies fallback, missing, wrong or multiple tool calls', () => {
  expect(validTool(event, 'correct', haiku)).toBe(true)
  for (const patch of [
    { toolCount: 0 },
    { toolCount: 2 },
    { tool: 'other' },
    { fallback: true },
    { served: sonnet },
  ]) {
    expect(validTool({ ...event, ...patch }, 'correct', haiku)).toBe(false)
  }
})

it('matches every required report by date and region independently of order', () => {
  const { regions } = chart('mri', 1)
  const reports = regions.map((r) => ({ body_region: r.name, mri_date: r.date })).reverse()
  expect(matchesReports({ reports }, regions)).toBe(true)
  expect(matchesReports(reports.slice(1), regions)).toBe(false)
  expect(matchesReports([{ ...reports[0], mri_date: null }, reports[1]], regions)).toBe(false)
})

it('keeps twenty distinct intake inputs and an empty no-call case', async () => {
  const fixtures = intakeFixtures()
  expect(new Set(fixtures.map((f) => JSON.stringify(f.source))).size).toBe(21)
  expect(await fixtures.find((f) => f.empty)!.invoke()).toEqual({
    data: { chiefComplaint: '', intervalHistory: '' },
  })
})

const baseline: Trial = {
  fixture: 'test',
  inputHash: '1',
  promptHash: '2',
  category: 'pt',
  subgroup: 'text',
  key: 'a',
  model: sonnet,
  candidate: false,
  repetition: 1,
  valid: true,
  required: ['0', '1', '2'],
  elapsedMs: 90,
  attempts: [{ ...event, served: sonnet, requested: sonnet }],
}
const rows: Trial[] = [baseline, { ...baseline, key: 'b', candidate: true, model: haiku, attempts: [event] }]
const correct = { missed: [], unsupported: [], critical: false, accepted: true, resolved: true }
it('accepts equivalent paraphrases adjudicated against the same facts', () => {
  expect(compare(rows, { a: correct, b: correct }, false).decision).toBe('eligible')
  expect(compare(rows, { a: correct }, false).decision).toBe('inconclusive')
})
it.each(['reversed side', 'wrong units', 'false reassurance'])('blocks adjudicated %s', (error) => {
  expect(
    compare(rows, { a: correct, b: { ...correct, missed: ['0'], unsupported: [error] } }, false).decision,
  ).toBe('failed')
})

it('counts both attempts before generation, preserves the intake override and charges the repair', async () => {
  const fixture = intakeFixtures()[0]
  const arm: Arm = { fixture, model: haiku, budget: new Budget(1), attempts: [], promptHash: '' }
  const countTokens = vi.fn(async () => ({ input_tokens: 100 }))
  const client = { messages: { countTokens } } as unknown as typeof anthropic
  const stream = vi.fn(() => ({
    finalMessage: async () =>
      mockToolUseResponse({
        model: haiku,
        toolName: fixture.tool,
        input: arm.attempts.length ? { answer: 'ok' } : {},
      }),
  }))
  const { z } = await import('zod')
  const result = await callClaudeTool(
    instrument(
      {
        model: sonnet,
        system: 'synthetic',
        tools: [],
        toolName: fixture.tool,
        maxTokens: 1000,
        messages: [{ role: 'user', content: 'test' }],
        _client: { messages: { stream: stream as unknown as typeof anthropic.messages.stream } },
        parse: (raw) => z.object({ answer: z.string() }).safeParse(raw),
      },
      arm,
      client,
    ),
  )
  expect(result.data).toEqual({ answer: 'ok' })
  expect(countTokens).toHaveBeenCalledTimes(2)
  expect(countTokens).toHaveBeenCalledWith(expect.objectContaining({ model: haiku }))
  expect(stream).toHaveBeenCalledTimes(2)
  expect(arm.attempts.map((e) => e.outcome)).toEqual(['validation', 'accepted'])
  expect(arm.budget.spent).toBeCloseTo(0.00022, 8)
  expect(JSON.stringify(arm.attempts)).not.toContain('answer')
})

it('requires a valid baseline for every pair even if a failed baseline makes the candidate cheaper', () => {
  const trial = (key: string, model: typeof candidate | 'claude-opus-4-7', repetition: number): Trial => ({
    ...baseline,
    key,
    category: 'legacy',
    model,
    repetition,
    candidate: model === candidate,
    attempts: [{ ...event, requested: model, served: model }],
  })
  const first = trial('first', 'claude-opus-4-7', 1)
  const second = trial('second', 'claude-opus-4-7', 2)
  const set = [first, second, trial('new1', candidate, 1), trial('new2', candidate, 2)]
  const votes = { first: correct, second: correct, new1: correct, new2: correct }
  expect(compare(set, votes, true).decision).toBe('eligible')
  expect(
    compare(set, { ...votes, second: { ...correct, accepted: false, missed: ['1'] } }, true).decision,
  ).toBe('inconclusive')
  expect(compare(set, { ...votes, second: { ...correct, critical: true } }, true).decision).toBe('failed')
  expect(compare([...set, set[0], set[2]], votes, true).decision).toBe('inconclusive')
  second.valid = false
  second.attempts[0].outcome = 'truncated'
  expect(compare(set, votes, true)).toMatchObject({ decision: 'inconclusive', baseline: { truncations: 1 } })
  expect(compare([{ ...baseline, valid: false }, rows[1]], { a: correct, b: correct }, false).decision).toBe(
    'inconclusive',
  )
})

it('uses reachable legacy origins, dated history and complete episodes for both branches', async () => {
  const { reviewFixtures } = await import('./qc-fixtures')
  const cases = reviewFixtures()
    .filter((f) => f.category === 'legacy')
    .map((f) => f.source as import('../generate-quality-review').QualityReviewInputData)
  for (const input of cases) {
    expect(input.painManagementStart).toBe(
      input.initialVisitNote === null && input.painEvaluationNote !== null,
    )
    expect(input.painEvaluationNote).toBeTruthy()
    if (input.priorEpisodeHistory)
      expect(input.priorEpisodeHistory.cutoff_date).toBe(input.painEvaluationNote!.visit_date)
  }
  for (const branch of [true, false]) {
    const chain = cases.find((c) => c.dischargeNote && c.painManagementStart === branch)!
    expect(chain.procedureNotes[0].procedure_date! > chain.painEvaluationNote!.visit_date!).toBe(true)
    expect(chain.painFollowUpNotes?.[0].status).toBe('finalized')
    expect(chain.dischargeNote!.visit_date! > chain.procedureNotes[0].procedure_date!).toBe(true)
  }
})
