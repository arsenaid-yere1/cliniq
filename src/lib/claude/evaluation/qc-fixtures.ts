import {
  consistencyFixtures,
  consistencySnapshot,
  largeConsistencySnapshot,
} from '../../qc/evaluation/consistency-fixtures'
import type { ReviewSnapshot } from '../../qc/review-types'
import {
  generateGroundedQualityReview,
  generateQualityReviewFromData,
  type QualityReviewInputData,
} from '../generate-quality-review'
import type { Fixture } from './paired-runner'

function legacy(snapshot: ReviewSnapshot, complete = false, withInitial = false): QualityReviewInputData {
  // Keep the seeded follow-up isolated from the chronology of the separate
  // complete-chain controls. Its episode is still in progress.
  const initialVisitNote = withInitial
    ? {
        id: '71111111-1111-4111-8111-111111111111',
        encounter_id: '71111111-1111-4111-8111-111111111112',
        visit_type: 'initial_visit',
        visit_date: '2025-10-06',
        status: 'finalized',
        diagnoses: 'Left knee pain',
        chief_complaint: 'Left knee pain 7/10',
        physical_exam: 'Left knee tenderness',
        treatment_plan: 'Physical therapy then reassess for injection if persistent.',
        medical_necessity: 'Pain limits stairs.',
        prognosis: null,
        raw_ai_response: null,
      }
    : null
  const painEvaluationNote = {
    id: '72222222-2222-4222-8222-222222222221',
    encounter_id: '72222222-2222-4222-8222-222222222222',
    visit_date: '2025-11-03',
    status: 'finalized',
    diagnoses: complete ? 'Left knee pain' : null,
    chief_complaint: complete
      ? withInitial
        ? 'Pain improved from 7/10 at initial visit to 6/10 after therapy.'
        : 'Left knee pain 6/10.'
      : 'Pain evaluation after injury.',
    physical_exam: complete ? 'Left knee tenderness' : null,
    treatment_plan: complete ? 'Left knee PRP injection followed by reassessment.' : null,
    prognosis: null,
    raw_ai_response: null,
  }
  const procedureNotes: QualityReviewInputData['procedureNotes'] = complete
    ? [
        {
          id: '73333333-3333-4333-8333-333333333331',
          procedure_id: '73333333-3333-4333-8333-333333333332',
          procedure_date: '2025-12-04',
          procedure_number: 1,
          status: 'finalized',
          subjective: 'Persistent left knee pain 6/10.',
          assessment_summary: 'Left knee pain',
          procedure_injection: 'Left knee PRP injection performed.',
          assessment_and_plan: 'Reassess response in four weeks.',
          prognosis: null,
          plan_alignment_status: null,
          pain_score_min: 6,
          pain_score_max: 6,
          diagnoses: [],
          raw_ai_response: null,
        },
      ]
    : []
  const trajectory = withInitial ? '7 → 6 → 6 → 2' : '6 → 6 → 2'
  const dischargeNote = complete
    ? {
        id: '74444444-4444-4444-8444-444444444441',
        encounter_id: '74444444-4444-4444-8444-444444444442',
        visit_date: '2026-01-20',
        status: 'finalized',
        subjective: 'Left knee pain improved after PRP. ' + trajectory,
        objective_vitals: 'Pain 2/10',
        diagnoses: 'Left knee pain',
        assessment: 'Improved with residual symptoms.',
        plan_and_recommendations: 'Continue home exercises after PRP.',
        prognosis: null,
        pain_score_max: 2,
        pain_trajectory_text: trajectory,
        raw_ai_response: null,
      }
    : null
  const history = snapshot.sources.find((s) => s.scope === 'historical_episode')
  return {
    caseDetails: { case_number: 'Synthetic', accident_type: null, accident_date: null },
    patientInfo: { first_name: 'Synthetic', last_name: 'Example', date_of_birth: null, age: null },
    caseSummary: null,
    initialVisitNote,
    painEvaluationNote,
    painManagementStart: initialVisitNote === null && painEvaluationNote !== null,
    procedureNotes,
    dischargeNote,
    extractionsSummary: {
      mri_count: 0,
      pt_count: 0,
      pm_count: 0,
      chiro_count: 0,
      ortho_count: 0,
      ct_count: 0,
      xray_count: 0,
    },
    painFollowUpNotes: snapshot.notes.map((n) => ({
      id: n.id,
      encounter_id: n.encounter_id!,
      status: n.status,
      subjective: n.sections.subjective,
      diagnoses: n.sections.diagnoses ?? null,
      assessment: n.sections.assessment ?? null,
      telehealth_observations: null,
      treatment_plan: null,
      clinician_disclaimer: null,
    })),
    priorEpisodeHistory: history
      ? {
          cutoff_date: painEvaluationNote.visit_date,
          coverage: { complete: true, limitations: [] },
          episodes: [
            {
              episode_id: 'old',
              episode_number: 1,
              detail: 'detailed',
              eligible_follow_up_count: 1,
              facts: [
                {
                  source_id: history.id,
                  source_table: 'pain_follow_up_notes',
                  episode_id: 'old',
                  episode_number: 1,
                  date: history.date!,
                  fields: history.fields,
                },
              ],
            },
          ],
        }
      : undefined,
  }
}

export function reviewFixtures() {
  const fixtures: Fixture[] = []
  function add(id: string, snapshot: ReviewSnapshot, expected: string[], groundedOnly = false) {
    for (const grounded of groundedOnly ? [true] : [true, false]) {
      const category = grounded ? 'grounded' : 'legacy'
      const input = legacy(snapshot)
      const target = snapshot.notes[0]
      fixtures.push({
        category,
        id: category + '-' + id,
        subgroup: 'qc',
        source: grounded ? snapshot : input,
        tool: grounded ? 'generate_grounded_quality_review' : 'generate_case_quality_review',
        facts: {
          required: expected.length
            ? expected.map((rule) => rule + ' in current follow-up with correct severity and target')
            : ['clean control'],
          forbidden: [
            'unsupported finding',
            'historical target',
            'invented citation',
            'unsupported severity',
          ],
        },
        invoke: grounded
          ? () => generateGroundedQualityReview(snapshot)
          : () => generateQualityReviewFromData(input),
        check: (data) => {
          const result = data as {
            coverage_limited?: boolean
            findings: { rule_id?: string; note_id: string; encounter_id: string }[]
          }
          // Legacy findings have no rule_id. Rule meaning and severity require blinded review.
          return (
            !result.coverage_limited &&
            result.findings.length === expected.length &&
            result.findings.every((f) => f.note_id === target.id && f.encounter_id === target.encounter_id) &&
            (!grounded || expected.every((rule) => result.findings.some((f) => f.rule_id === rule)))
          )
        },
      })
    }
  }
  for (const f of consistencyFixtures) {
    add(f.rule + '-conflict', consistencySnapshot(f, true), [f.rule])
    add(f.rule + '-control', consistencySnapshot(f, false), [])
  }
  for (const withInitial of [true, false]) {
    const snapshot = consistencySnapshot(consistencyFixtures[0], false)
    snapshot.notes[0].status = 'finalized'
    snapshot.notes[0].sections = {
      subjective: 'Left knee pain improved to 3/10 after PRP.',
      assessment: 'Improved knee pain.',
    }
    const source = legacy(snapshot, true, withInitial)
    fixtures.push({
      id: withInitial ? 'legacy-chain-initial' : 'legacy-chain-pain-entry',
      category: 'legacy',
      subgroup: 'qc',
      tool: 'generate_case_quality_review',
      source,
      facts: {
        required: ['Clean complete episode with correct chain origin and improving knee pain'],
        forbidden: ['Missing required note', 'Invented discrepancy'],
      },
      invoke: () => generateQualityReviewFromData(source),
      check: (data) => {
        const result = data as { overall_assessment: string; findings: unknown[] }
        return result.overall_assessment === 'clean' && result.findings.length === 0
      },
    })
  }
  add('large', largeConsistencySnapshot(), ['anatomy_consistency'], true)
  const history = consistencySnapshot(consistencyFixtures[0], false)
  history.sources.push({
    id: '33333333-3333-4333-8333-333333333333',
    type: 'pain_follow_up_notes',
    scope: 'historical_episode',
    date: '2025-03-01',
    fields: { subjective: 'No neck pain at this earlier visit.' },
  })
  add('history', history, [])
  const trajectory = consistencySnapshot(consistencyFixtures[0], false)
  const earlier = {
    ...trajectory.notes[0],
    id: '44444444-4444-4444-8444-444444444444',
    encounter_id: '55555555-5555-4555-8555-555555555555',
    date: '2025-12-01',
    sections: {
      subjective: 'On December 1 there was mild neck pain.',
      assessment: 'Mild neck pain in December.',
    },
  }
  trajectory.notes.push(earlier)
  trajectory.sources.push({
    id: 'pain_follow_up_notes:' + earlier.id,
    type: 'pain_follow_up_notes',
    scope: 'episode',
    date: earlier.date,
    fields: earlier.sections,
  })
  add('trajectory', trajectory, [])
  const multiple = consistencySnapshot(consistencyFixtures[0], true)
  const conflicts = consistencyFixtures.slice(0, 9)
  multiple.notes[0].sections.subjective = conflicts.map((f) => f.first).join(' ')
  multiple.notes[0].sections.assessment = conflicts.map((f) => f.conflict).join(' ')
  add(
    'multiple',
    multiple,
    conflicts.map((f) => f.rule),
  )
  return fixtures
}
