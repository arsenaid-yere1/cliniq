import { extractMriFromPdf } from '../extract-mri'
import { extractCtScanFromPdf } from '../extract-ct-scan'
import { extractXRayFromPdf } from '../extract-x-ray'
import { extractPtFromPdf } from '../extract-pt'
import { extractPainManagementFromPdf } from '../extract-pain-management'
import { extractChiroFromPdf } from '../extract-chiro'
import { extractOrthopedicFromPdf } from '../extract-orthopedic'
import { summarizeFollowUpIntake } from '../summarize-follow-up-intake'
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
  vi.stubEnv('PDF_EXTRACTION_HAIKU_55_ENABLED', enabled)
  vi.stubEnv('FOLLOW_UP_INTAKE_HAIKU_55_ENABLED', enabled)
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

it.each([
  ['true', 'true'],
  ['true', 'false'],
  ['false', 'true'],
  [undefined, undefined],
])('routes PDFs (%s) and intake (%s) independently', async (pdf, intake) => {
  vi.stubEnv('PDF_EXTRACTION_HAIKU_55_ENABLED', pdf)
  vi.stubEnv('FOLLOW_UP_INTAKE_HAIKU_55_ENABLED', intake)
  for (const extract of [
    extractMriFromPdf,
    extractCtScanFromPdf,
    extractXRayFromPdf,
    extractPtFromPdf,
    extractPainManagementFromPdf,
    extractChiroFromPdf,
    extractOrthopedicFromPdf,
  ])
    await extract('synthetic')
  await summarizeFollowUpIntake({
    visitDate: '2026-09-12',
    previousVisit: { date: '2026-09-09', complaint: 'Left knee pain', response: '', plan: '' },
    procedures: [],
    previousDischarge: null,
  })
  expect(vi.mocked(callClaudeTool).mock.calls.map(([o]) => o.model)).toEqual([
    ...Array(7).fill(pdf === 'true' ? 'claude-haiku-5-5' : 'claude-sonnet-4-6'),
    intake === 'true' ? 'claude-haiku-5-5' : 'claude-sonnet-4-6',
  ])
})
