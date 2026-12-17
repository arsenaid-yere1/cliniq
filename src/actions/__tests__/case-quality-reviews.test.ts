import { computeFindingHash } from '@/lib/qc/review-finding-hash'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockSupabase,
  mockTableResults,
  type MockSupabaseClient,
} from '@/test-utils/supabase-mock'

const historyMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/clinical/load-prior-episode-history', () => ({ loadPriorEpisodeHistory: historyMock }))

// ---- Mocks ----

let mockSupabase: MockSupabaseClient

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => mockSupabase),
}))

// Bypass case-status guard — tested separately.
vi.mock('@/actions/case-status', () => ({
  assertCaseNotClosed: vi.fn(async () => ({ error: null })),
}))

// Default: generator returns clean review. Individual tests override.
const generateMock = vi.fn()
vi.mock('@/lib/claude/generate-quality-review', async () => {
  const actual = await vi.importActual<typeof import('@/lib/claude/generate-quality-review')>(
    '@/lib/claude/generate-quality-review',
  )
  return {
    ...actual,
    generateQualityReviewFromData: (...args: unknown[]) => generateMock(...args),
  }
})

// ---- SUT ----

// Section-regen action mocks — fixFinding routes to these.
vi.mock('@/actions/initial-visit-notes', () => ({
  regenerateNoteSection: vi.fn(),
}))
vi.mock('@/actions/discharge-notes', () => ({
  regenerateDischargeNoteSectionAction: vi.fn(),
}))
vi.mock('@/actions/procedure-notes', () => ({
  regenerateProcedureNoteSectionAction: vi.fn(),
}))
vi.mock('@/actions/pain-follow-up-notes', () => ({
  regeneratePainFollowUpSectionAction: vi.fn(),
}))

import {
  runCaseQualityReview,
  checkQualityReviewStaleness,
  acknowledgeFinding,
  dismissFinding,
  editFinding,
  clearFindingOverride,
  verifyFinding,
  markFindingResolved,
  fixFinding,
} from '../case-quality-reviews'
import { type QualityFinding } from '@/lib/validations/case-quality-review'

const VALID_CASE_ID = '11111111-1111-4111-8111-111111111111'
const VALID_USER_ID = 'test-user-id'
const HASH = 'a'.repeat(64)

const minimalCase = {
  case_number: 'C-1',
  accident_type: 'auto',
  accident_date: '2026-01-01',
  patient: {
    first_name: 'Test',
    last_name: 'Patient',
    date_of_birth: '1990-01-01',
  },
}

const activeEpisode = {
  id: '22222222-2222-4222-8222-222222222222',
  case_id: VALID_CASE_ID,
  episode_number: 1,
  status: 'active',
  opened_at: '2026-01-01T00:00:00.000Z',
  discharged_at: null,
  discharge_note_id: null,
  deleted_at: null,
}

function defaultTableResults() {
  return {
    cases: { data: minimalCase, error: null },
    care_episodes: { data: activeEpisode, error: null },
    clinical_encounters: { data: [], error: null },
    case_summaries: { data: null, error: null },
    initial_visit_notes: { data: [], error: null },
    procedure_notes: { data: [], error: null },
    discharge_notes: { data: null, error: null },
    mri_extractions: { data: null, error: null, count: 0 },
    pt_extractions: { data: null, error: null, count: 0 },
    pain_management_extractions: { data: null, error: null, count: 0 },
    chiro_extractions: { data: null, error: null, count: 0 },
    orthopedic_extractions: { data: null, error: null, count: 0 },
    ct_scan_extractions: { data: null, error: null, count: 0 },
    x_ray_extractions: { data: null, error: null, count: 0 },
    vital_signs: { data: [], error: null },
    case_quality_reviews: { data: { id: 'review-1', finding_overrides: {} }, error: null },
  } as Record<string, { data: unknown; error: unknown; count?: number }>
}

describe('runCaseQualityReview', () => {
  beforeEach(() => {
    mockSupabase = createMockSupabase()
    generateMock.mockReset()
    generateMock.mockResolvedValue({
      servingModel: 'claude-opus-4-7',
      data: { findings: [], summary: null, overall_assessment: 'clean' },
      rawResponse: { ok: true },
    })
  })

  it('rejects when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: null })
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBe('Not authenticated')
  })

  it('returns error when case fetch fails', async () => {
    mockTableResults(mockSupabase, {
      ...defaultTableResults(),
      cases: { data: null, error: { message: 'not found' } },
    })
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBe('Failed to fetch case details')
  })

  it.each(['claude-opus-4-7','claude-opus-5-5','claude-sonnet-4-6',undefined,'unknown'])('checks the serving model %s on completion', async servingModel => {
    generateMock.mockResolvedValueOnce({servingModel, data:{findings:[], summary:null, overall_assessment:'clean'}})
    mockTableResults(mockSupabase, defaultTableResults())
    // Insert returns a record id
    const inserts: Array<unknown> = []
    mockSupabase.from.mockImplementation((table: string) => {
      const builder = (mockSupabase as unknown as { _builder: ReturnType<typeof createMockSupabase>['_builder'] })._builder
      // Re-create a fresh builder so .insert chain returns the new id
      void builder
      // Fallback to the table-default but capture insert payloads
      const tableDefaults = defaultTableResults()
      const data = tableDefaults[table]?.data ?? null
      const error = tableDefaults[table]?.error ?? null
      const count = tableDefaults[table]?.count
      const localBuilder = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn((payload: unknown) => {
          inserts.push({ table, payload })
          return localBuilder
        }),
        update: vi.fn().mockReturnThis(),
        delete: vi.fn().mockReturnThis(),
        upsert: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue(
          table === 'case_quality_reviews'
            ? { data: { id: 'review-1' }, error: null }
            : { data, error, count },
        ),
        maybeSingle: vi.fn().mockResolvedValue({ data, error, count }),
        then: (resolve: (value: { data: unknown; error: unknown; count?: number }) => void) => {
          resolve({ data, error, count })
          return localBuilder
        },
      }
      return localBuilder
    })

    const result = await runCaseQualityReview(VALID_CASE_ID)
    const updates = mockSupabase.from.mock.results.flatMap(r => r.value.update.mock.calls.map(([value]: unknown[]) => value))
    if (!servingModel || servingModel === 'unknown') {
      expect(result.error).toContain('serving model')
      expect(updates).toContainEqual(expect.objectContaining({generation_status:'failed'}))
      return
    }
    expect(updates).toContainEqual(expect.objectContaining({generation_status:'completed',ai_model:servingModel}))
    expect(result.error).toBeUndefined()
    expect(generateMock).toHaveBeenCalledTimes(1)
    // Confirm the processing-row insert went to case_quality_reviews
    const reviewInsert = inserts.find(
      (i) => (i as { table: string }).table === 'case_quality_reviews',
    ) as { payload: Record<string, unknown> } | undefined
    expect(reviewInsert).toBeDefined()
    expect(reviewInsert!.payload.generation_status).toBe('processing')
    expect(reviewInsert!.payload.case_id).toBe(VALID_CASE_ID)
    expect(reviewInsert!.payload.created_by_user_id).toBe(VALID_USER_ID)
  })

  it.each(['timeout','invalid attribution','conflict','insert failure','success'])('retains the last completed review until atomic publication: %s', async scenario => {
    const prior = {id:'prior',generation_status:'completed',updated_at:'2026-01-01',finding_overrides:{}}
    mockTableResults(mockSupabase,{...defaultTableResults(),case_quality_reviews:{data:prior,error:null}})
    if(scenario==='timeout') generateMock.mockResolvedValueOnce({error:'timeout'})
    if(scenario==='invalid attribution') generateMock.mockResolvedValueOnce({data:{findings:[]}})
    mockSupabase.rpc.mockResolvedValue({
      data: scenario==='conflict'?{conflict:true}:{id:'new'},
      error:scenario==='insert failure'?{message:'failed'}:null,
    })
    const result=await runCaseQualityReview(VALID_CASE_ID)
    for(const call of mockSupabase.from.mock.results){
      expect(call.value.update).not.toHaveBeenCalled()
      expect(call.value.insert).not.toHaveBeenCalled()
    }
    if(scenario==='timeout'||scenario==='invalid attribution') expect(mockSupabase.rpc).not.toHaveBeenCalled()
    else expect(mockSupabase.rpc).toHaveBeenCalledWith('quality_review_run',expect.objectContaining({
      p_action:'replace_legacy',p_payload:expect.objectContaining({
        expected_review_id:prior.id,expected_updated_at:prior.updated_at,ai_model:'claude-opus-4-7',
      })
    }))
    if(scenario==='success') expect(result.data?.id).toBe('new')
    else expect(result.error).toBeTruthy()
  })

  it('writes generation_status=failed when generator errors', async () => {
    generateMock.mockResolvedValueOnce({ error: 'API timeout', rawResponse: null })
    mockTableResults(mockSupabase, defaultTableResults())
    // Need insert to succeed so the failure-update path runs.
    mockSupabase.from.mockImplementation((table: string) => {
      const tableDefaults = defaultTableResults()
      const data = tableDefaults[table]?.data ?? null
      const error = tableDefaults[table]?.error ?? null
      const count = tableDefaults[table]?.count
      const localBuilder = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        delete: vi.fn().mockReturnThis(),
        upsert: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue(
          table === 'case_quality_reviews'
            ? { data: { id: 'review-1' }, error: null }
            : { data, error, count },
        ),
        maybeSingle: vi.fn().mockResolvedValue({ data, error, count }),
        then: (resolve: (value: { data: unknown; error: unknown; count?: number }) => void) => {
          resolve({ data, error, count })
          return localBuilder
        },
      }
      return localBuilder
    })

    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBe('API timeout')
  })

  it('passes separate historical context to legacy QC and preserves the pain-evaluation origin', async () => {
    const history = { cutoff_date: '2026-02-01', episodes: [], coverage: { complete: false, limitations: ['Previous discharge reopened'] } }
    historyMock.mockResolvedValue({ history, fingerprint: 'v1' })
    mockTableResults(mockSupabase, {
      ...defaultTableResults(), care_episodes: { data: { ...activeEpisode, episode_number: 2 }, error: null },
      initial_visit_notes: { data: [{ id: 'current-eval', visit_type: 'pain_evaluation_visit', visit_date: '2026-02-01' }], error: null },
    })
    expect((await runCaseQualityReview(VALID_CASE_ID)).error).toBeUndefined()
    expect(generateMock.mock.calls[0][0]).toMatchObject({ priorEpisodeHistory: history, painManagementStart: true, initialVisitNote: null })
    expect(historyMock).toHaveBeenLastCalledWith(mockSupabase, VALID_CASE_ID, activeEpisode.id, '2026-02-01')
  })

  it('preserves published legacy review when history cannot be loaded', async () => {
    historyMock.mockRejectedValue(new Error('History unavailable'))
    mockTableResults(mockSupabase, {
      ...defaultTableResults(), care_episodes: { data: { ...activeEpisode, episode_number: 2 }, error: null },
      initial_visit_notes: { data: [{ id: 'current-eval', visit_type: 'pain_evaluation_visit', visit_date: '2026-02-01' }], error: null },
    })
    expect((await runCaseQualityReview(VALID_CASE_ID)).error).toBe('History unavailable')
    expect(generateMock).not.toHaveBeenCalled()
    for (const result of mockSupabase.from.mock.results) {
      expect(result.value.update).not.toHaveBeenCalled()
      expect(result.value.insert).not.toHaveBeenCalled()
    }
  })

  it('returns concurrent-progress message on 23505', async () => {
    mockSupabase.from.mockImplementation((table: string) => {
      const tableDefaults = defaultTableResults()
      const data = tableDefaults[table]?.data ?? null
      const error = tableDefaults[table]?.error ?? null
      const count = tableDefaults[table]?.count
      const localBuilder = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        delete: vi.fn().mockReturnThis(),
        upsert: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue(
          table === 'case_quality_reviews'
            ? { data: null, error: { code: '23505' } }
            : { data, error, count },
        ),
        maybeSingle: vi.fn().mockResolvedValue({ data, error, count }),
        then: (resolve: (value: { data: unknown; error: unknown; count?: number }) => void) => {
          resolve({ data, error, count })
          return localBuilder
        },
      }
      return localBuilder
    })

    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toMatch(/already in progress/)
  })
})

describe('gatherSourceData — painManagementStart flag', () => {
  // Each test stubs initial_visit_notes with different visit_type rows and
  // asserts the generator received the expected painManagementStart value.
  // Generator is mocked, so we inspect generateMock.mock.calls[0][0].

  function runFromTableSetup(initialVisitRows: Array<{
    id: string
    visit_type: string
    visit_date: string | null
    status: string
    diagnoses: string | null
    chief_complaint: string | null
    physical_exam: string | null
    treatment_plan: string | null
    medical_necessity?: string | null
    prognosis: string | null
    raw_ai_response: unknown
  }>) {
    const tables = defaultTableResults()
    tables.initial_visit_notes = { data: initialVisitRows, error: null }
    mockSupabase.from.mockImplementation((table: string) => {
      const data = tables[table]?.data ?? null
      const error = tables[table]?.error ?? null
      const count = tables[table]?.count
      const localBuilder = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        delete: vi.fn().mockReturnThis(),
        upsert: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue(
          table === 'case_quality_reviews'
            ? { data: { id: 'review-1' }, error: null }
            : { data, error, count },
        ),
        maybeSingle: vi.fn().mockResolvedValue({ data, error, count }),
        then: (resolve: (value: { data: unknown; error: unknown; count?: number }) => void) => {
          resolve({ data, error, count })
          return localBuilder
        },
      }
      return localBuilder
    })
  }

  function makeIvRow(visitType: 'initial_visit' | 'pain_evaluation_visit') {
    return {
      id: `${visitType}-id`,
      visit_type: visitType,
      visit_date: '2026-02-01',
      status: 'finalized',
      diagnoses: null,
      chief_complaint: null,
      physical_exam: null,
      treatment_plan: null,
      medical_necessity: null,
      prognosis: null,
      raw_ai_response: null,
    }
  }

  beforeEach(() => {
    mockSupabase = createMockSupabase()
    generateMock.mockReset()
    generateMock.mockResolvedValue({
      servingModel: 'claude-opus-4-7',
      data: { findings: [], summary: null, overall_assessment: 'clean' },
      rawResponse: { ok: true },
    })
  })

  it('painManagementStart=true when only pain_evaluation_visit row present', async () => {
    runFromTableSetup([makeIvRow('pain_evaluation_visit')])
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBeUndefined()
    expect(generateMock).toHaveBeenCalledTimes(1)
    const inputData = generateMock.mock.calls[0][0] as {
      painManagementStart: boolean
      initialVisitNote: unknown
      painEvaluationNote: unknown
    }
    expect(inputData.painManagementStart).toBe(true)
    expect(inputData.initialVisitNote).toBeNull()
    expect(inputData.painEvaluationNote).not.toBeNull()
  })

  it('painManagementStart=false when only initial_visit row present', async () => {
    runFromTableSetup([makeIvRow('initial_visit')])
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBeUndefined()
    const inputData = generateMock.mock.calls[0][0] as {
      painManagementStart: boolean
      initialVisitNote: unknown
      painEvaluationNote: unknown
    }
    expect(inputData.painManagementStart).toBe(false)
    expect(inputData.initialVisitNote).not.toBeNull()
    expect(inputData.painEvaluationNote).toBeNull()
  })

  it('painManagementStart=false when both visit rows present', async () => {
    runFromTableSetup([
      makeIvRow('initial_visit'),
      makeIvRow('pain_evaluation_visit'),
    ])
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBeUndefined()
    const inputData = generateMock.mock.calls[0][0] as {
      painManagementStart: boolean
    }
    expect(inputData.painManagementStart).toBe(false)
  })

  it('painManagementStart=false when neither visit row present', async () => {
    runFromTableSetup([])
    const result = await runCaseQualityReview(VALID_CASE_ID)
    expect(result.error).toBeUndefined()
    const inputData = generateMock.mock.calls[0][0] as {
      painManagementStart: boolean
      initialVisitNote: unknown
      painEvaluationNote: unknown
    }
    expect(inputData.painManagementStart).toBe(false)
    expect(inputData.initialVisitNote).toBeNull()
    expect(inputData.painEvaluationNote).toBeNull()
  })
})

describe('checkQualityReviewStaleness', () => {
  beforeEach(() => {
    mockSupabase = createMockSupabase()
  })

  it('returns isStale=false when no row exists', async () => {
    mockTableResults(mockSupabase, {
      ...defaultTableResults(),
      case_quality_reviews: { data: null, error: null },
    })
    const result = await checkQualityReviewStaleness(VALID_CASE_ID)
    expect(result.data?.isStale).toBe(false)
  })
})

describe('override mutators', () => {
  beforeEach(() => {
    mockSupabase = createMockSupabase()
  })

  it('acknowledgeFinding errors when no active review', async () => {
    mockTableResults(mockSupabase, {
      case_quality_reviews: { data: null, error: null },
    })
    const result = await acknowledgeFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('No active review')
  })

  it('dismissFinding rejects invalid form payload', async () => {
    mockTableResults(mockSupabase, {
      case_quality_reviews: {
        data: { id: 'review-1', finding_overrides: {} },
        error: null,
      },
    })
    // dismissed_reason must be string|null; pass number
    const result = await dismissFinding(
      VALID_CASE_ID,
      HASH,
      { dismissed_reason: 42 } as unknown as { dismissed_reason: string | null },
    )
    expect(result.error).toBe('Invalid dismiss form data')
  })

  it('editFinding rejects empty edited_message', async () => {
    mockTableResults(mockSupabase, {
      case_quality_reviews: {
        data: { id: 'review-1', finding_overrides: {} },
        error: null,
      },
    })
    const result = await editFinding(VALID_CASE_ID, HASH, {
      edited_message: '',
      edited_rationale: null,
      edited_suggested_tone_hint: null,
    })
    expect(result.error).toBe('Invalid edit form data')
  })

  it('clearFindingOverride errors when no active review', async () => {
    mockTableResults(mockSupabase, {
      case_quality_reviews: { data: null, error: null },
    })
    const result = await clearFindingOverride(VALID_CASE_ID, HASH)
    expect(result.error).toBe('No active review')
  })
})

describe('verifyFinding', () => {
  beforeEach(() => {
    mockSupabase = createMockSupabase()
  })

  it('errors when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: null })
    const result = await verifyFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('Not authenticated')
  })

  it('errors when no active review', async () => {
    mockTableResults(mockSupabase, {
      care_episodes: { data: activeEpisode, error: null },
      case_quality_reviews: { data: null, error: null },
    })
    const result = await verifyFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('No active review')
  })
})

describe('markFindingResolved', () => {
  beforeEach(() => {
    mockSupabase = createMockSupabase()
  })

  it('errors when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: null })
    const result = await markFindingResolved(VALID_CASE_ID, HASH)
    expect(result.error).toBe('Not authenticated')
  })

  it('errors when no active review', async () => {
    mockTableResults(mockSupabase, {
      case_quality_reviews: { data: null, error: null },
    })
    const result = await markFindingResolved(VALID_CASE_ID, HASH)
    expect(result.error).toBe('No active review')
  })
})

describe('fixFinding', () => {
  const VALID_NOTE_ID = '11111111-1111-4111-8111-111111111111'
  const VALID_PROC_ID = '22222222-2222-4222-8222-222222222222'

  function makeAiFinding(overrides: Partial<QualityFinding> = {}): QualityFinding {
    return {
      severity: 'warning',
      step: 'discharge',
      note_id: VALID_NOTE_ID,
      procedure_id: null,
      section_key: 'subjective',
      message: 'Pain trajectory drift',
      rationale: 'subjective cites 4/10 but trajectory shows 5/10',
      suggested_tone_hint: null,
      score: 5,
      ...overrides,
    }
  }

  beforeEach(() => {
    mockSupabase = createMockSupabase()
  })

  function mockFixTables(
    tables: Record<string, { data: unknown; error: unknown; count?: number }>,
  ) {
    mockTableResults(mockSupabase, {
      care_episodes: { data: activeEpisode, error: null },
      initial_visit_notes: { data: { id: VALID_NOTE_ID, encounter_id: null }, error: null },
      discharge_notes: { data: { id: VALID_NOTE_ID, encounter_id: null }, error: null },
      procedure_notes: { data: { id: VALID_NOTE_ID, procedure_id: VALID_PROC_ID }, error: null },
      pain_follow_up_notes: { data: { id: VALID_NOTE_ID, encounter_id: VALID_PROC_ID }, error: null },
      ...tables,
    })
  }

  it('errors when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: null })
    const result = await fixFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('Not authenticated')
  })

  it('errors when no active review', async () => {
    mockFixTables({
      case_quality_reviews: { data: null, error: null },
    })
    const result = await fixFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('No active review')
  })

  it('errors when finding hash not in current review', async () => {
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [], finding_overrides: {} },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, HASH)
    expect(result.error).toBe('Finding not found in current review')
  })

  it('rejects ineligible cross_step finding', async () => {
    const finding = makeAiFinding({
      step: 'cross_step',
      note_id: null,
      section_key: null,
    })
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [finding], finding_overrides: {} },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, hash)
    expect(result.error).toMatch(/cross-step/i)
  })

  it('rejects ineligible deterministic synthetic-section finding', async () => {
    const finding = makeAiFinding({
      section_key: '_qc_external_cause_chain',
    })
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [finding], finding_overrides: {} },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, hash)
    expect(result.error).toMatch(/deterministic/i)
  })

  it('rejects procedure finding missing procedure_id', async () => {
    const finding = makeAiFinding({
      step: 'procedure',
      note_id: VALID_NOTE_ID,
      procedure_id: null,
    })
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [finding], finding_overrides: {} },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, hash)
    expect(result.error).toMatch(/procedure_id/i)
  })

  it('rejects concurrent fix already in progress', async () => {
    const finding = makeAiFinding()
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: {
          id: 'review-1',
          findings: [finding],
          finding_overrides: {
            [hash]: {
              status: 'fix_in_progress',
              dismissed_reason: null,
              edited_message: null,
              edited_rationale: null,
              edited_suggested_tone_hint: null,
              actor_user_id: VALID_USER_ID,
              set_at: '2026-05-07T00:00:00Z',
              resolved_at: null,
              resolution_source: null,
              fix_attempted_at: '2026-05-07T00:00:00Z',
              fix_section_regenerated: 'subjective',
              fix_recheck_result: null,
            },
          },
        },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, hash)
    expect(result.error).toMatch(/already in progress/)
  })

  it('accepts eligible procedure finding (validates dispatch path runs)', async () => {
    // Dispatch reaches regenerateProcedureNoteSectionAction mock which is
    // configured to error so we exercise the failure-cleanup path without
    // mocking the full recheck downstream.
    const { regenerateProcedureNoteSectionAction } = await import(
      '@/actions/procedure-notes'
    )
    ;(regenerateProcedureNoteSectionAction as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      error: 'No draft note found',
    })

    const finding = makeAiFinding({
      step: 'procedure',
      note_id: VALID_NOTE_ID,
      procedure_id: VALID_PROC_ID,
      section_key: 'subjective',
    })
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [finding], finding_overrides: {} },
        error: null,
      },
    })
    const result = await fixFinding(VALID_CASE_ID, hash)
    expect(result.error).toBe('No draft note found')
    expect(regenerateProcedureNoteSectionAction).toHaveBeenCalledWith(
      VALID_PROC_ID,
      VALID_CASE_ID,
      'subjective',
      { message: finding.message, rationale: finding.rationale },
    )
  })

  it.each(['fix', 'verify'])('rejects persisted historical targets before %s mutation', async operation => {
    const { regenerateNoteSection } = await import('@/actions/initial-visit-notes')
    vi.mocked(regenerateNoteSection).mockClear()
    const finding = makeAiFinding({ step: 'pain_evaluation', section_key: 'prognosis' })
    mockFixTables({
      initial_visit_notes: { data: { id: 'different-current-note', encounter_id: null }, error: null },
      case_quality_reviews: { data: { id: 'review', findings: [finding], finding_overrides: {} }, error: null },
    })
    const result = await (operation === 'fix' ? fixFinding : verifyFinding)(VALID_CASE_ID, computeFindingHash(finding))
    expect(result.error).toContain('current episode note')
    expect(regenerateNoteSection).not.toHaveBeenCalled()
    for (const result of mockSupabase.from.mock.results) expect(result.value.update).not.toHaveBeenCalled()
  })

  it.each([1, 2])('keeps legacy evaluation fixes in Episode %i when V3 is disabled', async episodeNumber => {
    vi.stubEnv('QUALITY_REVIEW_V3_ENABLED', 'false')
    try {
      const { regenerateNoteSection } = await import('@/actions/initial-visit-notes')
      vi.mocked(regenerateNoteSection).mockResolvedValue({ error: 'Synthetic regeneration stopped' })
      const episodeId = `episode-${episodeNumber}`
      const finding = makeAiFinding({ step: 'pain_evaluation', section_key: 'prognosis' })
      mockFixTables({
        care_episodes: { data: { ...activeEpisode, id: episodeId, episode_number: episodeNumber }, error: null },
        case_quality_reviews: { data: { id: 'review', findings: [finding], finding_overrides: {} }, error: null },
      })
      expect((await fixFinding(VALID_CASE_ID, computeFindingHash(finding))).error).toBe('Synthetic regeneration stopped')
      expect(regenerateNoteSection).toHaveBeenLastCalledWith(
        VALID_CASE_ID, 'pain_evaluation_visit', 'prognosis',
        { message: finding.message, rationale: finding.rationale }, undefined, undefined, episodeId,
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('dispatches encounter-scoped follow-up findings to the follow-up regenerator', async () => {
    const { regeneratePainFollowUpSectionAction } = await import(
      '@/actions/pain-follow-up-notes'
    )
    ;(regeneratePainFollowUpSectionAction as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      error: 'No draft follow-up note found',
    })
    const finding = makeAiFinding({
      step: 'pain_follow_up',
      encounter_id: VALID_PROC_ID,
      procedure_id: null,
      section_key: 'telehealth_observations',
    })
    const hash = computeFindingHash(finding)
    mockFixTables({
      case_quality_reviews: {
        data: { id: 'review-1', findings: [finding], finding_overrides: {} },
        error: null,
      },
    })

    const result = await fixFinding(VALID_CASE_ID, hash)

    expect(result.error).toBe('No draft follow-up note found')
    expect(regeneratePainFollowUpSectionAction).toHaveBeenCalledWith(
      VALID_CASE_ID,
      VALID_PROC_ID,
      'telehealth_observations',
      { message: finding.message, rationale: finding.rationale },
    )
  })
})
