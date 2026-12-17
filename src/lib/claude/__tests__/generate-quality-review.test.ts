import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReviewSnapshot } from '@/lib/qc/review-types'
const {call, countTokens} = vi.hoisted(() => ({call:vi.fn(),countTokens:vi.fn()}))
vi.mock('../client',() => ({callClaudeTool:call,anthropic:{messages:{countTokens}}}))
import { generateGroundedQualityReview } from '../generate-quality-review'
const noteId = '11111111-1111-4111-8111-111111111111'
const encounterId = '22222222-2222-4222-8222-222222222222'
const snapshot: ReviewSnapshot = {version:'qc-v3',case_id:'case',episode_id:'episode',episode_status:'active',coverage:{complete:true,limitations:[]},versions:[],notes:[{id:noteId,step:'pain_follow_up',episode_id:'episode',encounter_id:encounterId,procedure_id:null,status:'draft',date:'2026-01-01',sections:{assessment:'Left pain',subjective:'Right pain'},context:{},decision:{state:'absent',decision:null,details:null,reviewed_plan:null,visit_date:null}}],sources:[{id:`pain_follow_up_notes:${noteId}`,type:'pain_follow_up_notes',scope:'episode',date:null,fields:{assessment:'Left pain',subjective:'Right pain'}}]}
function finding() {return {rule_id:'anatomy_consistency',entity_key:'',severity:'warning',score:9,step:'pain_follow_up',note_id:noteId,encounter_id:encounterId,procedure_id:null,section_key:'assessment',message:'Side conflict',rationale:null,suggested_tone_hint:null,evidence:[{source_id:`pain_follow_up_notes:${noteId}`,field:'assessment',quote:'Left pain',missing:false},{source_id:`pain_follow_up_notes:${noteId}`,field:'subjective',quote:'Right pain',missing:false}]}}
beforeEach(() => {call.mockReset();countTokens.mockReset().mockResolvedValue({input_tokens:1000})})
describe('grounded model contract', () => {
  it('serializes saved context and validates references inside the retry parser',async () => {
    call.mockImplementation(async options => {
      expect(options.system).toContain('Follow-ups are optional')
      expect(options.messages[0].content).toContain('Left pain')
      expect(options.messages[0].content).not.toContain('versions')
      const result = options.parse({findings:[finding()],coverage_limited:false})
      expect(result.success).toBe(true)
      expect(result.data.findings[0].score).toBe(6)
      expect(options.parse({findings:[{...finding(),section_key:'invalid'}],coverage_limited:false}).success).toBe(false)
      return {data:result.data}
    })
    await generateGroundedQualityReview(snapshot)
  })
  it('does not silently accept invented evidence or incomplete output',async () => {
    call.mockImplementation(async options => {
      const f = finding();f.evidence[0].quote = 'Invented'
      expect(options.parse({findings:[f],coverage_limited:false}).success).toBe(false)
      expect(options.parse({findings:[]}).success).toBe(false)
      return {error:'Invalid output'}
    })
    expect((await generateGroundedQualityReview(snapshot)).error).toBe('Invalid output')
  })
  it('marks the finding cap as limited even if the model claims complete coverage',async () => {
    call.mockImplementation(async options => {
      const parsed = options.parse({findings:Array.from({length:25},finding),coverage_limited:false})
      expect(parsed.data.coverage_limited).toBe(true)
      return {data:parsed.data}
    })
    await generateGroundedQualityReview(snapshot)
  })
  it('counts the exact compact request for both models before generation', async () => {
    const large = structuredClone(snapshot)
    const text = 'Clinical narrative. '.repeat(15_000)
    large.notes[0].sections.subjective = text
    large.sources[0].fields.subjective = text
    countTokens.mockResolvedValue({input_tokens:80_000})
    call.mockImplementation(async options => {
      expect(countTokens).toHaveBeenCalledTimes(2)
      for (const model of [options.model,options.fallbackModel]) {
        expect(countTokens).toHaveBeenCalledWith({model,system:options.system,tools:options.tools,tool_choice:options.toolChoice,messages:options.messages},{timeout:30_000,maxRetries:1})
      }
      const payload = JSON.parse(options.messages[0].content)
      expect(payload.sources[0].fields.subjective).toBe(text)
      expect(payload.notes[0].source_id).toBe(large.sources[0].id)
      expect(payload.notes[0].sections).toBeUndefined()
      expect(Buffer.byteLength(options.messages[0].content)).toBeGreaterThan(240_000)
      return {data:{findings:[],coverage_limited:false}}
    })
    expect((await generateGroundedQualityReview(large)).error).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
  })
  it.each([[900_001,1000],[1000,900_001]])('rejects over-capacity primary/fallback counts %s/%s without generating', async (primary,fallback) => {
    countTokens.mockResolvedValueOnce({input_tokens:primary}).mockResolvedValueOnce({input_tokens:fallback})
    expect((await generateGroundedQualityReview(snapshot)).error).toContain('900,001 input tokens')
    expect(call).not.toHaveBeenCalled()
  })
  it('allows the token budget boundary with output and retry headroom reserved', async () => {
    countTokens.mockResolvedValue({input_tokens:900_000})
    call.mockResolvedValue({data:{findings:[],coverage_limited:false}})
    expect((await generateGroundedQualityReview(snapshot)).error).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
  })
  it('fails explicitly when capacity cannot be checked', async () => {
    countTokens.mockRejectedValue(new Error('Unavailable'))
    expect((await generateGroundedQualityReview(snapshot)).error).toContain('Unable to check Quality Review capacity')
    expect(call).not.toHaveBeenCalled()
  })
  it.each([NaN,undefined,-1])('rejects invalid token counts %s', async count => {
    countTokens.mockResolvedValue({input_tokens:count})
    expect((await generateGroundedQualityReview(snapshot)).error).toContain('Unable to check Quality Review capacity')
    expect(call).not.toHaveBeenCalled()
  })
})

describe('legacy historical source target boundary', () => {
  it('allows current targets but rejects historical IDs and wrong encounter/procedure tuples', async () => {
    const { generateQualityReviewFromData } = await import('../generate-quality-review')
    const input = {
      caseDetails: { case_number: 'C' }, patientInfo: {}, caseSummary: null, initialVisitNote: null,
      painEvaluationNote: { id: noteId, encounter_id: encounterId }, painManagementStart: true,
      procedureNotes: [], dischargeNote: null,
      priorEpisodeHistory: { cutoff_date: '2026-01-01', episodes: [{ episode_id: 'old', episode_number: 1, facts: [{ source_id: '33333333-3333-4333-8333-333333333333' }] }], coverage: { complete: true, limitations: [] } },
    } as unknown as import('../generate-quality-review').QualityReviewInputData
    call.mockImplementation(async options => {
      expect(options.system).toContain('historical evidence only')
      const { evidence, rule_id, entity_key, ...base } = finding()
      void evidence; void rule_id; void entity_key
      const current = { ...base, step: 'pain_evaluation', section_key: 'chief_complaint' }
      const result = (f: unknown) => options.parse({ findings: [f], summary: null, overall_assessment: 'minor_issues' })
      expect(result(current).success).toBe(true)
      expect(result({ ...current, note_id: input.priorEpisodeHistory!.episodes[0].facts[0].source_id }).success).toBe(false)
      expect(result({ ...current, encounter_id: noteId }).success).toBe(false)
      expect(result({ ...current, procedure_id: noteId }).success).toBe(false)
      return { data: { findings: [], summary: null, overall_assessment: 'clean' } }
    })
    await generateQualityReviewFromData(input)
  })
})

describe('independent review flags',()=>{
  it.each([['true','true'],['false','true'],['true','false'],['false','false']])('V3=%s Opus55=%s',async(v3,enabled)=>{
    vi.stubEnv('QUALITY_REVIEW_V3_ENABLED',v3)
    vi.stubEnv('QUALITY_REVIEW_OPUS_55_ENABLED',enabled)
    try {
      const {qualityReviewV3Enabled} = await import('../../qc/review-config')
      const {reviewFixtures} = await import('../evaluation/qc-fixtures')
      const model = enabled==='true'?'claude-opus-5-5':'claude-opus-4-7'
      expect(qualityReviewV3Enabled()).toBe(v3==='true')
      call.mockResolvedValue({error:'routing only'})
      const fixtures = reviewFixtures()
      for (const type of ['grounded','legacy']) await fixtures.find(f=>f.category===type)!.invoke()
      expect(call).toHaveBeenCalledTimes(2)
      for (const [opts] of call.mock.calls) {
        expect(opts).toMatchObject({model,includeServingModel:true,toolChoice:{type:'auto'},maxTokens:16000,fallbackModel:'claude-sonnet-4-6'})
        expect(opts.thinking).toBeUndefined()
      }
      expect(countTokens.mock.calls.map(([o])=>o.model)).toEqual([model,'claude-sonnet-4-6'])
    } finally {vi.unstubAllEnvs()}
  })
})
