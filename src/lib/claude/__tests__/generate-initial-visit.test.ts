import { defaultProviderIntake, initialVisitNoteResultSchema } from '@/lib/validations/initial-visit-note'
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'

vi.mock('@/lib/claude/client', () => ({
  callClaudeTool: vi.fn(),
}))

import {
  generateInitialVisitFromData,
  regenerateSection,
  type InitialVisitInputData,
} from '@/lib/claude/generate-initial-visit'
import { callClaudeTool } from '@/lib/claude/client'
import { nsaidAvoidanceTreatmentPlanFragment } from '@/lib/clinical/prp-protocol'

const emptyInput: InitialVisitInputData = {
  patientInfo: { first_name: 'A', last_name: 'B', date_of_birth: null, gender: null },
  age: null,
  visitDate: null,
  caseDetails: { case_number: 'C1', accident_type: null, accident_date: null, accident_description: null },
  caseSummary: {
    chief_complaint: null, imaging_findings: null, prior_treatment: null,
    symptoms_timeline: null, suggested_diagnoses: null,
  },
  clinicInfo: {
    clinic_name: null, address_line1: null, address_line2: null, city: null,
    state: null, zip_code: null, phone: null, fax: null,
  },
  providerInfo: { display_name: null, credentials: null, npi_number: null },
  vitalSigns: null,
  feeEstimate: null,
  providerIntake: null,
  priorVisitData: null,
  hasApprovedDiagnosticExtractions: false,
  pmExtraction: null,
  prpTargetEvidence: null,
}

describe('generateInitialVisitFromData', () => {
  beforeEach(() => vi.clearAllMocks())

  it('calls callClaudeTool with Opus 4.6 and the initial visit tool', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(emptyInput, 'initial_visit')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.model).toBe('claude-opus-4-6')
    expect(opts.toolName).toBe('generate_initial_visit_note')
    expect(opts.maxTokens).toBe(16384)
  })

  it('includes toneHint in user message when provided', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(emptyInput, 'initial_visit', 'be concise')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.messages[0].content).toContain('be concise')
  })
})

describe('regenerateSection', () => {
  beforeEach(() => vi.clearAllMocks())

  it('wires currentContent and returns regenerated content', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: { content: 'fresh' }, rawResponse: {} })
    const result = await regenerateSection(emptyInput, 'initial_visit', 'introduction', 'OLD')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.messages[0].content).toContain('OLD')
    expect(result.data).toBe('fresh')
  })

  it('includes findingFix block in user message when provided', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: { content: 'fresh' }, rawResponse: {} })
    await regenerateSection(
      emptyInput,
      'initial_visit',
      'introduction',
      'OLD',
      null,
      undefined,
      { message: 'Diagnoses missing 7th character', rationale: 'S13.4 needs A suffix' },
    )
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.messages[0].content).toContain('QC FINDING TO ADDRESS')
    expect(opts.messages[0].content).toContain('Diagnoses missing 7th character')
    expect(opts.messages[0].content).toContain('S13.4 needs A suffix')
  })

  it('omits findingFix block when not provided', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: { content: 'fresh' }, rawResponse: {} })
    await regenerateSection(emptyInput, 'initial_visit', 'introduction', 'OLD')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.messages[0].content).not.toContain('QC FINDING TO ADDRESS')
  })
})

describe('NUMERIC-ANCHOR for pain evaluation visit', () => {
  beforeEach(() => vi.clearAllMocks())

  async function capturePrompt(input: InitialVisitInputData): Promise<string> {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(input, 'pain_evaluation_visit')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    return opts.system as string
  }

  it('system prompt contains NUMERIC-ANCHOR clause referencing priorVisitData.vitalSigns', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('NUMERIC-ANCHOR (MANDATORY when priorVisitData.vitalSigns.pain_score_max is non-null)')
    expect(system).toContain('Pain has [decreased / remained similar / increased]')
    expect(system).toContain('priorVisitData.vitalSigns supplies the prior endpoint only')
  })

  it('NUMERIC-ANCHOR falls back to qualitative when vitalSigns is null', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('When priorVisitData.vitalSigns is null or pain_score_max is null, do NOT invent a numeric prior pain value')
    expect(system).toContain('qualitative comparative language tied to priorVisitData.chief_complaint narrative')
  })

  it('pain-eval treatment plan uses the canonical two-week NSAID window', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain(nsaidAvoidanceTreatmentPlanFragment())
    expect(system).not.toMatch(/NSAIDs?[^\n]{0,60}\b7(?:-| )days?\b/i)
  })

  it('pain-eval target selection is limited to eligible evidence candidates', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('An anatomic abnormality alone is not a treatment target')
    expect(system).toContain('Select only candidate IDs where eligible=true')
    expect(system).toContain('Never create a region, level, location, laterality, target structure, or pathology')
    expect(system).toContain('guidance_method="ultrasound"')
    expect(system).toContain('[[PRP_TARGET_RECOMMENDATIONS]]')
    expect(system).not.toContain('C4-5, C5-6, C6-7')
  })

  it('requires structured target selections in the tool contract', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(emptyInput, 'pain_evaluation_visit')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    expect(opts.tools[0].input_schema.required).toContain('prp_target_recommendations')
    expect(opts.tools[0].input_schema.properties.prp_target_recommendations.items.properties.guidance_method.enum)
      .toEqual(['ultrasound'])
  })

  async function captureFirstVisitPrompt(input: InitialVisitInputData): Promise<string> {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(input, 'initial_visit')
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    return opts.system as string
  }

  it('first-visit prompt contains DIAGNOSTIC-SUPPORT RULE (M54.5 + M79.1 + no-radiculopathy)', async () => {
    const system = await captureFirstVisitPrompt(emptyInput)
    expect(system).toContain('DIAGNOSTIC-SUPPORT RULE (MANDATORY)')
    expect(system).toContain('M54.5 specificity — NEVER emit the parent M54.5')
    expect(system).toContain('Default → M54.50 (Low back pain, unspecified)')
    expect(system).toContain('M79.1 Myalgia — redundancy guard')
    expect(system).toContain('do NOT emit M54.12, M54.17, M50.1X, or M51.1X at the first visit')
  })

  it('first-visit prompt requires an empty structured PRP target list', async () => {
    const system = await captureFirstVisitPrompt(emptyInput)
    expect(system).toContain('Return prp_target_recommendations as an empty array')
  })

  it('first-visit lumbar catalog lists M54.50/M54.51/M54.59 not the parent M54.5', async () => {
    const system = await captureFirstVisitPrompt(emptyInput)
    expect(system).toContain('M54.50 (Low back pain, unspecified) / M54.51 (Vertebrogenic low back pain) / M54.59 (Other low back pain)')
  })

  it('first-visit reference example uses M54.50 and omits M79.1', async () => {
    const system = await captureFirstVisitPrompt(emptyInput)
    expect(system).toContain('M54.50 – Low back pain, unspecified')
    const referenceLine = system.split('\n').find((l) => l.startsWith('Reference:') && l.includes('S13.4XXA'))
    expect(referenceLine).toBeDefined()
    expect(referenceLine).not.toContain('M79.1')
  })

  it('pain-eval prompt contains DIAGNOSTIC-SUPPORT RULE with radiculopathy gate', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('DIAGNOSTIC-SUPPORT RULE (MANDATORY)')
    expect(system).toMatch(/Radiculopathy codes \(M54\.12, M54\.17, M50\.1X, M51\.1X/)
    expect(system).toContain('MRI signal of nerve-root contact alone is NOT sufficient')
    expect(system).toContain('subjective radiation alone is NOT sufficient')
    expect(system).toContain('positive Spurling maneuver')
    expect(system).toContain('SLR positive AND reproducing radicular leg symptoms')
    expect(system).toContain('A positive SLR is a LUMBAR test and does NOT support a cervical radiculopathy code')
  })

  it('pain-eval prompt includes myelopathy guard with UMN signs + M50.20 downgrade', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('Myelopathy codes (M50.00/.01/.02')
    expect(system).toContain('upper-motor-neuron signs')
    expect(system).toContain('hyperreflexia, clonus, Hoffmann sign, Babinski sign, spastic gait, bowel/bladder dysfunction')
    expect(system).toContain('replace M50.00/.01/.02 with M50.20')
  })

  it('pain-eval prompt references pmExtraction provenance tags', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('pmExtraction.diagnoses')
    expect(system).toContain('imaging_support')
    expect(system).toContain('exam_support')
    expect(system).toContain('source_quote')
  })

  it('pain-eval prompt instructs radicular-symptoms prose for downgraded radic codes', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('"radicular symptoms"')
    expect(system).toContain('"possible nerve root irritation"')
    expect(system).toContain('NEVER as "radiculopathy" or "nerve root compression"')
  })

  it('pain-eval prompt contains radiculopathy downgrade table', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('replace M54.12/M50.1X with M50.20 + keep M54.2')
    expect(system).toContain('replace M54.17/M51.17 with M51.37')
    expect(system).toContain('replace M51.16 with M51.36')
  })

  it('pain-eval prompt contains M79.1 redundancy guard', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('M79.1 Myalgia — redundancy guard')
    expect(system).toContain('OMIT M79.1 whenever a region pain/strain code already covers')
    expect(system).toContain('diffuse muscle pain beyond axial spine tenderness')
  })

  it('pain-eval prompt contains M54.5 specificity rule with subcodes', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('M54.5 specificity — NEVER emit the parent M54.5')
    expect(system).toContain('M54.50 (Low back pain, unspecified)')
    expect(system).toContain('M54.51 (Vertebrogenic low back pain)')
    expect(system).toContain('M54.59 (Other low back pain)')
  })

  it('pain-eval prompt contains suggested_diagnoses confidence handling', async () => {
    const system = await capturePrompt(emptyInput)
    expect(system).toContain('suggested_diagnoses confidence handling')
    expect(system).toContain('OMIT "low"-confidence entries unless independent imaging + exam evidence')
  })

  it('threads priorVisitData.vitalSigns into user payload when present', async () => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
    await generateInitialVisitFromData(
      {
        ...emptyInput,
        priorVisitData: {
          chief_complaint: 'neck pain',
          physical_exam: null,
          imaging_findings: null,
          medical_necessity: null,
          diagnoses: null,
          treatment_plan: null,
          prognosis: null,
          provider_intake: null,
          visit_date: '2026-03-01',
          finalized_at: '2026-03-01T12:00:00Z',
          vitalSigns: { recorded_at: '2026-03-01T10:00:00Z', pain_score_min: 7, pain_score_max: 8 },
        },
      },
      'pain_evaluation_visit',
    )
    const opts = (callClaudeTool as unknown as Mock).mock.calls[0][0]
    const payload = opts.messages[0].content as string
    expect(payload).toContain('"vitalSigns"')
    expect(payload).toContain('"pain_score_max": 8')
    expect(payload).toContain('"pain_score_min": 7')
  })
})


describe('visit decision parser integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ data: {}, rawResponse: {} })
  })
  it.each(['initial_visit', 'pain_evaluation_visit'] as const)('reserves current decisions for reviewed saves in full %s generation', async (visitType) => {
    await generateInitialVisitFromData(emptyInput, visitType)
    const opts = (callClaudeTool as unknown as Mock).mock.calls.at(-1)![0]
    const raw = Object.fromEntries(Object.keys(initialVisitNoteResultSchema.shape).map((key) => [key, key.endsWith('_recommendations') ? [] : '']))
    for (const wording of ['The treatment plan was accepted by the patient.', 'The patient is agreeable to the proposed treatment plan.', 'The patient reviewed the options and has agreed to proceed.']) {
      raw.patient_education = wording
      expect(opts.parse(raw).success).toBe(false)
    }
    raw.patient_education = 'Review home exercise at follow-up.'
    expect(opts.parse(raw).success).toBe(true)
    expect(opts.system).toContain('Understanding is a separate fact')
    expect(opts.system).toContain('The patient verbalized understanding.')
    expect(opts.system).toContain('do not contradict the source')
    expect(opts.system).not.toContain('Include an understanding statement only if explicitly documented')
  })
  it.each(['initial_visit', 'pain_evaluation_visit'] as const)('also guards %s section regeneration', async (visitType) => {
    await regenerateSection(emptyInput, visitType, 'patient_education', '')
    const opts = (callClaudeTool as unknown as Mock).mock.calls.at(-1)![0]
    expect(opts.system).toContain('The patient verbalized understanding.')
    expect(opts.system).toContain('in the same paragraph')
    for (const content of ['The treatment plan was accepted by the patient.', 'The patient is agreeable to the proposed treatment plan.', 'The patient reviewed the options and has agreed to proceed.']) {
      expect(opts.parse({ content }).success).toBe(false)
    }
  })
})

describe('section diagnostics identity', () => {
  it.each(['past_medical_history', 'imaging_findings'] as const)('maps content failures to %s', async (section) => {
    ;(callClaudeTool as unknown as Mock).mockResolvedValue({ error: 'rejected' })
    const hook = vi.fn()
    await regenerateSection(emptyInput, 'initial_visit', section, '', null, undefined, undefined, { onValidationFailure: hook })
    const opts = (callClaudeTool as unknown as Mock).mock.calls.at(-1)![0]
    expect(opts.onValidationFailure).toBe(hook)
    const parsed = opts.parse({ content: 'The patient accepted treatment.' })
    expect(parsed.error.issues[0].path).toEqual([section])
    expect(parsed.error.issues[0].params.visitDecision.sourceKey).toBe('content')
    expect(opts.parse({ content: 'Imaging results pending.' })).toEqual({ success: true, data: { content: 'Imaging results pending.' } })
  })
})

describe('explicit current exam contract', () => {
  beforeEach(() => vi.clearAllMocks())
  it.each(['initial_visit', 'pain_evaluation_visit'] as const)('retains scoped current findings for %s generation and regeneration', async visitType => {
    const exam = {
      general_appearance: null,
      regions: [
        { region: 'Left knee', palpation_findings: 'Tenderness at Left knee', muscle_spasm: null, additional_findings: 'Active flexion at Left knee: 45 degrees; Lachman test, Left: Negative — firm endpoint' },
        { region: 'Right knee', palpation_findings: '', muscle_spasm: false, additional_findings: 'Lachman test, Right: Not performed — declined' },
        { region: 'Cervical', palpation_findings: '', muscle_spasm: true, additional_findings: 'Spurling test, Left: Unable to complete — positioning' },
      ],
      neurological_notes: 'Light-touch sensation intact in Left hand; Light-touch sensation reduced in Right thumb; Plantar response, Left: flexor',
    }
    const input = { ...emptyInput, providerIntake: { ...defaultProviderIntake, exam_findings: exam } }
    vi.mocked(callClaudeTool).mockResolvedValue({ data: { content: 'fresh' }, rawResponse: {} } as never)
    await generateInitialVisitFromData(input, visitType)
    await regenerateSection(input, visitType, 'physical_exam', 'old normal examination')
    for (const [opts] of vi.mocked(callClaudeTool).mock.calls) {
      const request = JSON.stringify(opts)
      for (const row of exam.regions) {
        expect(request).toContain(row.additional_findings)
      }
      expect(request).toContain('null or missing = not assessed/not documented')
      expect(request).toContain('false = explicitly absent')
      expect(request).toContain('true = explicitly present')
      expect(request).toContain('Blank/null appearance does not mean normal')
      expect(request).toContain('including limbs and thoracic regions')
      expect(request).toContain('never a negative test')
      expect(request).toContain('plantar/Babinski responses')
      expect(request).not.toContain('AFFECTED SPINE REGION')
      expect(request).not.toContain('DO NOT include orthopedic testing')
      expect(request).not.toContain('Do NOT mention Babinski')
      expect(request).not.toContain('Upper and lower extremities demonstrate normal motor strength bilaterally')
      const messages = opts.messages.map(message => String(message.content)).join('\n')
      expect(messages).toContain('"muscle_spasm": null')
      expect(messages).toContain('"muscle_spasm": false')
      expect(messages).toContain('"muscle_spasm": true')
      expect(messages).toContain(exam.neurological_notes)
    }
  })
})

describe('previous episode prompt contract', () => {
  beforeEach(() => vi.clearAllMocks())
  it('supplies untruncated dated history to full and section generation with recurrence safeguards', async () => {
    const { historicalEpisode } = await import('@/test-utils/prior-episode-history')
    const { projectPriorEpisodeHistory } = await import('@/lib/clinical/prior-episode-history')
    const priorEpisodeHistory = projectPriorEpisodeHistory('case', 2, '2026-01-05', [historicalEpisode()]).history
    const input = { ...emptyInput, priorEpisodeHistory }
    vi.mocked(callClaudeTool).mockResolvedValue({ data: { content: 'fresh' } } as never)
    await generateInitialVisitFromData(input, 'pain_evaluation_visit')
    await regenerateSection(input, 'pain_evaluation_visit', 'post_accident_history', 'old')
    await regenerateSection(input, 'pain_evaluation_visit', 'post_accident_history', 'Difficulty squatting.', null, {}, { message: 'Remove unsupported activity.', rationale: null })
    for (const [options] of vi.mocked(callClaudeTool).mock.calls) {
      expect(options.system).toContain('one paragraph, up to three short sentences')
      expect(options.system).toContain('Existing generated prose alone cannot establish an activity limitation')
      expect(options.system).not.toContain('Describe the continuum of care')
      expect(options.messages[0].content).toContain('Recovered; discharged')
      expect(options.messages[0].content).toContain('"source_id": "dis1"')
      expect(options.system).toContain('Successful discharge followed by recurrence is possible')
      expect(options.system).toContain('Historical findings or recommendations cannot establish current findings')
      expect(options.system).not.toContain('no prior Initial Visit exists on this case')
      expect(options.system).not.toContain('State that conservative treatment to date')
    }
    const options = vi.mocked(callClaudeTool).mock.calls[1][0]
    expect(options.parse({ content: 'At the previous visit on January 1, the patient accepted treatment.' }).success).toBe(true)
    expect(options.parse({ content: 'The patient accepted treatment today.' }).success).toBe(false)
  })
})
