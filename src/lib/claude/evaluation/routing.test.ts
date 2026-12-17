import { afterEach, it, expect, vi } from 'vitest'
import { callClaudeTool } from '../client'
import { generateInitialVisitFromData, regenerateSection } from '../generate-initial-visit'
import { generateDischargeNoteFromData, regenerateDischargeNoteSection } from '../generate-discharge-note'
import { generateProcedureNoteFromData, regenerateProcedureNoteSection } from '../generate-procedure-note'
import { generatePainFollowUp } from '../generate-pain-follow-up'
import { generateCaseSummaryFromData } from '../generate-summary'
import { generateImagingOrders, generateChiropracticOrder } from '../generate-clinical-orders'

vi.mock('../client', () => ({ callClaudeTool: vi.fn(async () => ({ error: 'routing only' })) }))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it.each(['true', 'false'])('keeps generation routes independent of Opus 5.5 flag %s', async (enabled) => {
  vi.stubEnv('QUALITY_REVIEW_OPUS_55_ENABLED', enabled)
  // Only the request builder runs. No clinical data is sent or parsed.
  const input = { procedureRecord: { procedure_type: 'prp' } } as never
  for (const visit of ['initial_visit', 'pain_evaluation_visit'] as const) {
    await generateInitialVisitFromData(input, visit)
    await regenerateSection(input, visit, 'chief_complaint', 'old')
  }
  await generateProcedureNoteFromData(input)
  await regenerateProcedureNoteSection(input, 'subjective', 'old')
  await generateDischargeNoteFromData(input)
  await regenerateDischargeNoteSection(input, 'subjective', 'old')
  await generatePainFollowUp(input)
  await generatePainFollowUp(input, { section: 'subjective', message: 'correct', rationale: null })
  await generateCaseSummaryFromData(input)
  await generateImagingOrders(input)
  await generateChiropracticOrder(input)
  expect(vi.mocked(callClaudeTool).mock.calls.map(([o]) => o.model)).toEqual([
    ...Array(11).fill('claude-opus-4-6'),
    'claude-sonnet-4-6',
    'claude-sonnet-4-6',
  ])
})
