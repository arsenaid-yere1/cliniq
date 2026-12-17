'use server'

import { loadPriorEpisodeHistory } from '@/lib/clinical/load-prior-episode-history'
import { historyServiceDate, historyEncounterDate } from '@/lib/clinical/prior-episode-history'
import { validateLegacyReviewTarget } from '@/lib/qc/legacy-review-target'

import { RETURN_TELE_VISITS_ENABLED } from '@/lib/features/return-tele-visits'
import { computeFindingHash } from '@/lib/qc/review-finding-hash'
import { isReviewServingModel, qualityReviewV3Enabled } from '@/lib/qc/review-config'
import { runGroundedReview, loadPublishedReview, reviewOperation } from '@/lib/qc/review-service'
import { collectReviewSnapshot, reviewSourceHash } from '@/lib/qc/review-source'
import { deriveReviewAssessment } from '@/lib/qc/review-findings'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { createHash } from 'node:crypto'
import {
  generateQualityReviewFromData,
  QUALITY_REVIEW_SECTIONS_TOTAL,
  type QualityReviewInputData,
} from '@/lib/claude/generate-quality-review'
import {
  findingDismissFormSchema,
  findingEditFormSchema,
  findingFixEligibility,
  type FindingDismissFormValues,
  type FindingEditFormValues,
  type FindingOverrideEntry,
  type FindingOverridesMap,
  type QualityFinding,
} from '@/lib/validations/case-quality-review'
import { assertCaseNotClosed } from '@/actions/case-status'
import { computeAgeAtDate } from '@/lib/age'
import {
  validateExternalCauseChain,
  validateSeventhCharacterIntegrity,
  SECTION_QC_EXTERNAL_CAUSE_CHAIN,
  SECTION_QC_SEVENTH_CHARACTER_INTEGRITY,
} from '@/lib/qc/diagnosis-validators'
import { regenerateNoteSection } from '@/actions/initial-visit-notes'
import { regenerateDischargeNoteSectionAction } from '@/actions/discharge-notes'
import { regenerateProcedureNoteSectionAction } from '@/actions/procedure-notes'
import {
  regeneratePainFollowUpSectionAction,
  type PainFollowUpSection,
} from '@/actions/pain-follow-up-notes'
import type { InitialVisitSection } from '@/lib/validations/initial-visit-note'
import type { DischargeNoteSection } from '@/lib/validations/discharge-note'
import type { ProcedureNoteSection } from '@/lib/validations/procedure-note'
import { getActiveOrLatestEpisode } from '@/lib/clinical/episode-context'

function computeSourceHash(inputData: QualityReviewInputData): string {
  return createHash('sha256').update(JSON.stringify(inputData)).digest('hex')
}

async function gatherSourceData(
  supabase: Awaited<ReturnType<typeof createClient>>,
  caseId: string,
): Promise<{ data: QualityReviewInputData | null; error: string | null }> {
  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { data: null, error: 'Care episode not found' }
  const [
    caseRes,
    summaryRes,
    ivRes,
    procedureNotesRes,
    followUpRes,
    dischargeRes,
    mriCountRes,
    ptCountRes,
    pmCountRes,
    chiroCountRes,
    orthoCountRes,
    ctCountRes,
    xrayCountRes,
  ] = await Promise.all([
    supabase
      .from('cases')
      .select(
        'case_number, accident_type, accident_date, patient:patients!inner(first_name, last_name, date_of_birth)',
      )
      .eq('id', caseId)
      .is('deleted_at', null)
      .single(),
    supabase
      .from('case_summaries')
      .select(
        'id, chief_complaint, imaging_findings, suggested_diagnoses, review_status, raw_ai_response',
      )
      .eq('case_id', caseId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from('initial_visit_notes')
      .select(
        'id, encounter_id, clinical_encounters:clinical_encounters!initial_visit_notes_encounter_id_fkey(encounter_date), visit_type, visit_date, status, diagnoses, chief_complaint, physical_exam, treatment_plan, medical_necessity, prognosis, raw_ai_response',
      )
      .eq('case_id', caseId)
      .eq('episode_id', episode.id)
      .is('deleted_at', null),
    supabase
      .from('procedure_notes')
      .select(
        'id, procedure_id, status, subjective, assessment_summary, procedure_injection, assessment_and_plan, prognosis, plan_alignment_status, raw_ai_response, procedures!inner(id, procedure_date, procedure_number, diagnoses, episode_id)',
      )
      .eq('case_id', caseId)
      .eq('procedures.episode_id', episode.id)
      .is('deleted_at', null)
      .order('procedure_id', { ascending: true }),
    supabase.from('pain_follow_up_notes')
      .select('id,encounter_id,status,subjective,telehealth_observations,assessment,diagnoses,treatment_plan,clinician_disclaimer')
      .eq('case_id',caseId).eq('episode_id',episode.id).is('deleted_at',null),
    supabase
      .from('discharge_notes')
      .select(
        'id, encounter_id, visit_date, status, subjective, objective_vitals, diagnoses, assessment, plan_and_recommendations, prognosis, pain_score_max, pain_trajectory_text, raw_ai_response',
      )
      .eq('case_id', caseId)
      .eq('episode_id', episode.id)
      .is('deleted_at', null)
      .maybeSingle(),
    supabase
      .from('mri_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('pt_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('pain_management_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('chiro_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('orthopedic_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('ct_scan_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
    supabase
      .from('x_ray_extractions')
      .select('id', { count: 'exact', head: true })
      .eq('case_id', caseId)
      .in('review_status', ['approved', 'edited'])
      .is('deleted_at', null),
  ])

  if (caseRes.error || !caseRes.data) {
    return { data: null, error: 'Failed to fetch case details' }
  }

  const patient = caseRes.data.patient as unknown as {
    first_name: string
    last_name: string
    date_of_birth: string | null
  }

  if ([summaryRes, ivRes, procedureNotesRes, followUpRes, dischargeRes].some(result => result.error)) {
    return { data: null, error: 'Unable to load current episode review sources' }
  }
  const ivRows = ivRes.data ?? []
  const initialVisit = ivRows.find((r) => r.visit_type === 'initial_visit') ?? null
  const painEval = ivRows.find((r) => r.visit_type === 'pain_evaluation_visit') ?? null
  // Pain-management-entry case: no initial_visit row, only a pain_evaluation row.
  // Reviewer must skip every initial_visit-anchored check.
  const painManagementStart = initialVisit === null && painEval !== null

  let priorEpisodeHistory: QualityReviewInputData['priorEpisodeHistory']
  if (episode.episode_number > 1 && painEval) {
    try {
      priorEpisodeHistory = (await loadPriorEpisodeHistory(supabase, caseId, episode.id,
        historyServiceDate(painEval.visit_date, historyEncounterDate(painEval.clinical_encounters)))).history
    } catch (error) {
      return { data: null, error: error instanceof Error ? error.message : 'Unable to load previous episode history' }
    }
  }

  // Procedure-vitals lookup so each procedure note carries its pain numbers.
  const procIds = (procedureNotesRes.data ?? []).map((n) => n.procedure_id)
  const { data: vitals } = procIds.length
    ? await supabase
        .from('vital_signs')
        .select('procedure_id, pain_score_min, pain_score_max')
        .in('procedure_id', procIds)
        .is('deleted_at', null)
    : {
        data: [] as Array<{
          procedure_id: string
          pain_score_min: number | null
          pain_score_max: number | null
        }>,
      }
  const vitalsByProc = new Map((vitals ?? []).map((v) => [v.procedure_id, v]))

  const procedureNotes = (procedureNotesRes.data ?? []).map((n) => {
    const proc = n.procedures as unknown as {
      id: string
      procedure_date: string | null
      procedure_number: number | null
      diagnoses: unknown
    }
    const v = vitalsByProc.get(n.procedure_id)
    return {
      id: n.id,
      procedure_id: n.procedure_id,
      procedure_date: proc?.procedure_date ?? null,
      procedure_number: proc?.procedure_number ?? 1,
      status: n.status,
      subjective: n.subjective,
      assessment_summary: n.assessment_summary,
      procedure_injection: n.procedure_injection,
      assessment_and_plan: n.assessment_and_plan,
      prognosis: n.prognosis,
      plan_alignment_status: n.plan_alignment_status,
      pain_score_min: v?.pain_score_min ?? null,
      pain_score_max: v?.pain_score_max ?? null,
      diagnoses: proc?.diagnoses ?? null,
      raw_ai_response: n.raw_ai_response,
    }
  })

  const today = new Date().toISOString().slice(0, 10)
  const age = computeAgeAtDate(patient.date_of_birth, today)

  return {
    data: {
      ...(priorEpisodeHistory ? { priorEpisodeHistory } : {}),
      caseDetails: {
        case_number: caseRes.data.case_number,
        accident_type: caseRes.data.accident_type,
        accident_date: caseRes.data.accident_date,
      },
      patientInfo: {
        first_name: patient.first_name,
        last_name: patient.last_name,
        date_of_birth: patient.date_of_birth,
        age,
      },
      caseSummary: summaryRes.data
        ? {
            id: summaryRes.data.id,
            chief_complaint: summaryRes.data.chief_complaint,
            imaging_findings: summaryRes.data.imaging_findings,
            suggested_diagnoses: summaryRes.data.suggested_diagnoses,
            review_status: summaryRes.data.review_status,
            raw_ai_response: summaryRes.data.raw_ai_response,
          }
        : null,
      initialVisitNote: initialVisit
        ? {
            id: initialVisit.id,
            encounter_id: initialVisit.encounter_id,
            visit_type: initialVisit.visit_type,
            visit_date: initialVisit.visit_date,
            status: initialVisit.status,
            diagnoses: initialVisit.diagnoses,
            chief_complaint: initialVisit.chief_complaint,
            physical_exam: initialVisit.physical_exam,
            treatment_plan: initialVisit.treatment_plan,
            medical_necessity: initialVisit.medical_necessity,
            prognosis: initialVisit.prognosis,
            raw_ai_response: initialVisit.raw_ai_response,
          }
        : null,
      painEvaluationNote: painEval
        ? {
            id: painEval.id,
            encounter_id: painEval.encounter_id,
            visit_date: painEval.visit_date,
            status: painEval.status,
            diagnoses: painEval.diagnoses,
            chief_complaint: painEval.chief_complaint,
            physical_exam: painEval.physical_exam,
            treatment_plan: painEval.treatment_plan,
            prognosis: painEval.prognosis,
            raw_ai_response: painEval.raw_ai_response,
          }
        : null,
      painManagementStart,
      painFollowUpNotes: followUpRes.data ?? [],
      procedureNotes,
      dischargeNote: dischargeRes.data
        ? {
            id: dischargeRes.data.id,
            encounter_id: dischargeRes.data.encounter_id,
            visit_date: dischargeRes.data.visit_date,
            status: dischargeRes.data.status,
            subjective: dischargeRes.data.subjective,
            objective_vitals: dischargeRes.data.objective_vitals,
            diagnoses: dischargeRes.data.diagnoses,
            assessment: dischargeRes.data.assessment,
            plan_and_recommendations: dischargeRes.data.plan_and_recommendations,
            prognosis: dischargeRes.data.prognosis,
            pain_score_max: dischargeRes.data.pain_score_max,
            pain_trajectory_text: dischargeRes.data.pain_trajectory_text,
            raw_ai_response: dischargeRes.data.raw_ai_response,
          }
        : null,
      extractionsSummary: {
        mri_count: mriCountRes.count ?? 0,
        pt_count: ptCountRes.count ?? 0,
        pm_count: pmCountRes.count ?? 0,
        chiro_count: chiroCountRes.count ?? 0,
        ortho_count: orthoCountRes.count ?? 0,
        ct_count: ctCountRes.count ?? 0,
        xray_count: xrayCountRes.count ?? 0,
      },
    },
    error: null,
  }
}

export async function runCaseQualityReview(caseId: string): Promise<{data?:{id:string};error?:string}> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }
  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { error: 'Care episode not found' }

  if (qualityReviewV3Enabled()) {
    const result = await runGroundedReview(supabase,caseId,episode.id)
    revalidatePath(`/patients/${caseId}/qc`)
    return result
  }

  const { data: inputData, error: gatherError } = await gatherSourceData(supabase, caseId)
  if (gatherError || !inputData) {
    return { error: gatherError || 'Failed to gather source data' }
  }

  const published = await loadPublishedReview(supabase, caseId, episode.id)
  if (published?.review_version === 'qc-v3')
    return { error: 'Quality Review writes are paused; the last successful review is preserved' }

  // Do not touch a completed review (including its dispositions) until the
  // replacement has passed validation. The RPC fences the final swap.
  const previous = published?.generation_status === 'completed' ? published : null
  const priorOverrides = (published?.finding_overrides ?? {}) as FindingOverridesMap
  const sourceHash = computeSourceHash(inputData)
  let processingId: string | undefined
  if (!previous) {
    if (published) {
      const { error } = await supabase
        .from('case_quality_reviews')
        .update({ deleted_at: new Date().toISOString(), updated_by_user_id: user.id })
        .eq('id', published.id)
        .eq('updated_at', published.updated_at)
        .is('deleted_at', null)
      if (error) return { error: 'Unable to retire the failed review' }
    }
    const { data: inserted, error: insertError } = await supabase
      .from('case_quality_reviews')
      .insert({
        case_id: caseId,
        episode_id: episode.id,
        generation_status: 'processing',
        generation_attempts: 1,
        source_data_hash: sourceHash,
        sections_done: 0,
        sections_total: QUALITY_REVIEW_SECTIONS_TOTAL,
        created_by_user_id: user.id,
        updated_by_user_id: user.id,
      })
      .select('id')
      .single()

    if (insertError || !inserted) {
      if (insertError?.code === '23505') {
        return { error: 'QC review already in progress — please wait a moment and try again.' }
      }
      return { error: 'Failed to create review record' }
    }

    processingId = inserted.id
  }

  // Throttled progress writer (mirror case-summaries.ts).
  let lastProgressWriteAt = 0
  let lastWrittenCount = 0
  const writeProgress = async (count: number) => {
    if (!processingId || count <= lastWrittenCount) return
    const now = Date.now()
    if (now - lastProgressWriteAt < 500) return
    lastProgressWriteAt = now
    lastWrittenCount = count
    await supabase.from('case_quality_reviews').update({ sections_done: count }).eq('id', processingId)
  }

  const result = await generateQualityReviewFromData(inputData, (completedKeys) =>
    writeProgress(completedKeys.length),
  )

  const targetError = result.data?.findings
    .map((finding) => validateLegacyReviewTarget(finding, inputData))
    .find(Boolean)
  if (targetError) result.error = targetError
  if (result.data && !result.error && !isReviewServingModel(result.servingModel)) {
    result.error = 'Unrecognized Quality Review serving model'
  }
  if (result.error || !result.data) {
    if (!processingId) return { error: result.error || 'Review generation failed' }
    await supabase
      .from('case_quality_reviews')
      .update({
        generation_status: 'failed',
        generation_error: result.error || 'Unknown error',
        raw_ai_response: result.rawResponse || null,
        updated_by_user_id: user.id,
      })
      .eq('id', processingId)
    revalidatePath(`/patients/${caseId}/qc`)
    return { error: result.error || 'Review generation failed' }
  }

  // Deterministic post-LLM merge. Two TS validators emit hash-stable findings
  // for ICD-10 external-cause-chain integrity + 7th-character integrity.
  // Their findings always win the dedupe race against any LLM-paraphrased
  // finding sharing the same hash, AND any LLM-emitted finding carrying our
  // synthetic section_keys is dropped (LLM is not authorized to author those).
  const deterministicFindings: QualityFinding[] = [
    ...validateExternalCauseChain(inputData),
    ...validateSeventhCharacterIntegrity(inputData),
  ]
  const deterministicHashes = new Set(deterministicFindings.map((f) => computeFindingHash(f)))
  const llmFindings: QualityFinding[] = (result.data.findings ?? []).filter(
    (f) =>
      !deterministicHashes.has(computeFindingHash(f as QualityFinding)) &&
      f.section_key !== SECTION_QC_EXTERNAL_CAUSE_CHAIN &&
      f.section_key !== SECTION_QC_SEVENTH_CHARACTER_INTEGRITY,
  ) as QualityFinding[]
  const mergedFindings: QualityFinding[] = [...deterministicFindings, ...llmFindings]

  // Carry-over merge. For every entry in priorOverrides:
  //   - status='resolved' → preserve verbatim (resolution sticky across runs)
  //   - finding hash present in new findings → preserve user's ack/edit/dismiss state
  //   - finding hash absent → flip to 'resolved' with resolution_source='auto_recheck'
  //     (finding the override targeted is gone — drift fixed)
  const newFindingHashes = new Set<string>(mergedFindings.map((f) => computeFindingHash(f)))
  const mergedOverrides: FindingOverridesMap = {}
  const now = new Date().toISOString()
  for (const [hash, entry] of Object.entries(priorOverrides)) {
    if (entry.status === 'resolved') {
      mergedOverrides[hash] = entry
      continue
    }
    if (newFindingHashes.has(hash)) {
      mergedOverrides[hash] = entry
    } else {
      mergedOverrides[hash] = {
        ...entry,
        status: 'resolved',
        resolved_at: now,
        resolution_source: 'auto_recheck',
      }
    }
  }
  const completed = {
    findings: mergedFindings,
    finding_overrides: mergedOverrides,
    summary: result.data.summary,
    overall_assessment: result.data.overall_assessment,
    ai_model: result.servingModel,
    raw_ai_response: result.rawResponse || null,
  }
  let id = processingId
  if (previous) {
    try {
      const saved = await reviewOperation(supabase, 'replace_legacy', caseId, episode.id, {
        ...completed,
        source_hash: sourceHash,
        expected_review_id: previous.id,
        expected_updated_at: previous.updated_at,
      })
      if (saved.conflict || typeof saved.id !== 'string')
        return { error: 'Review changed during generation. Reload and retry.' }
      id = saved.id
    } catch {
      return { error: 'Unable to publish the replacement review. Reload to check the last saved review.' }
    }
  } else if (processingId) {
    const { error } = await supabase
      .from('case_quality_reviews')
      .update({
        ...completed,
        generation_status: 'completed',
        generated_at: now,
        sections_done: QUALITY_REVIEW_SECTIONS_TOTAL,
        source_data_hash: sourceHash,
        updated_by_user_id: user.id,
      })
      .eq('id', processingId)
    if (error) return { error: 'Unable to save the generated review' }
  }
  if (!id) return { error: 'Review ID missing' }
  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { id } }
}

export async function getCaseQualityReview(caseId: string) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { data: null }
  const { data, error } = await supabase
    .from('case_quality_reviews')
    .select('*')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()

  if (error) return { error: 'Failed to fetch review' }
  if (!data) return {data:null}
  let findings = ((data.findings ?? []) as QualityFinding[]).map(f => ({...f,key:computeFindingHash(f)}))
  if (data.review_version === 'qc-v3') {
    try {
      const snapshot = await collectReviewSnapshot(supabase,caseId,episode.id)
      findings = findings.map(f => {
        const note = snapshot.notes.find(n => n.id === f.note_id)
        const encounter = note?.context.encounter as {status?:string} | undefined
        const reason = f.step === 'pain_follow_up' && !RETURN_TELE_VISITS_ENABLED ? 'Return tele-visits are not enabled' : !qualityReviewV3Enabled() ? 'Quality Review writes are paused' : !note || note.status !== 'draft' ? 'Only an existing draft note can be changed' : snapshot.episode_status !== 'active' || encounter?.status !== 'in_progress' ? 'The visit is not editable' : !f.section_key ? 'This finding needs a structured edit or clinician review' : null
        return {...f,fix_blocked_reason:reason}
      })
    } catch {findings = findings.map(f => ({...f,fix_blocked_reason:'Current note state could not be verified'}))}
    const coverage = data.review_coverage as {complete?:boolean} | null
    const assessment = deriveReviewAssessment(findings,(data.finding_overrides ?? {}) as FindingOverridesMap,coverage?.complete === true,computeFindingHash)
    return {data:{...data,findings,...assessment}}
  }
  return {data:{...data,findings}}
}

// Manual re-run alias — same body as runCaseQualityReview, kept distinct so
// editor / UI can label "Recheck" vs "Run" without action duplication.
export async function recheckCaseQualityReview(caseId: string) {
  return runCaseQualityReview(caseId)
}

export async function checkQualityReviewStaleness(caseId: string) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { data: { isStale: false } }
  const { data: review, error: reviewError } = await supabase
    .from('case_quality_reviews')
    .select('source_data_hash,review_version')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()

  if (reviewError) return {data:{isStale:false,freshness:'unknown' as const}}
  if (!review) return { data: { isStale: false } }

  if (review.review_version === 'qc-v3') {
    try {
      const snapshot = await collectReviewSnapshot(supabase,caseId,episode.id)
      return {data:{isStale:reviewSourceHash(snapshot) !== review.source_data_hash,freshness:'known' as const}}
    } catch { return {data:{isStale:true,freshness:'unknown' as const}} }
  }
  const { data: inputData } = await gatherSourceData(supabase, caseId)
  if (!inputData) return {data:{isStale:false,freshness:'unknown' as const}}

  const currentHash = computeSourceHash(inputData)
  return { data: { isStale: currentHash !== review.source_data_hash } }
}

// --- Provider override mutators ---
// All four mutators read the active review row, merge a finding-hash entry
// into finding_overrides jsonb, write back, revalidate. No row-level locking
// needed because each mutation is a single atomic UPDATE keyed by review id;
// concurrent provider edits last-write-wins, acceptable for advisory layer.

async function loadActiveReviewForOverride(
  supabase: Awaited<ReturnType<typeof createClient>>,
  caseId: string,
): Promise<
  | { data: { id: string; finding_overrides: FindingOverridesMap }; error: null }
  | { data: null; error: string }
> {
  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { data: null, error: 'No active review' }
  const { data, error } = await supabase
    .from('case_quality_reviews')
    .select('id, finding_overrides,review_version')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()
  if (error || !data) return { data: null, error: 'No active review' }
  if (data.review_version === 'qc-v3') return {data:null,error:'Reload this review before changing a finding'}
  return {
    data: {
      id: data.id,
      finding_overrides: (data.finding_overrides as FindingOverridesMap) ?? {},
    },
    error: null,
  }
}

export async function acknowledgeFinding(caseId: string, findingHash: string) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }

  const loaded = await loadActiveReviewForOverride(supabase, caseId)
  if (!loaded.data) return { error: loaded.error ?? 'No active review' }

  const entry: FindingOverrideEntry = {
    status: 'acknowledged',
    dismissed_reason: null,
    edited_message: null,
    edited_rationale: null,
    edited_suggested_tone_hint: null,
    actor_user_id: user.id,
    set_at: new Date().toISOString(),
    resolved_at: null,
    resolution_source: null,
    fix_attempted_at: null,
    fix_section_regenerated: null,
    fix_recheck_result: null,
  }
  const updated: FindingOverridesMap = {
    ...loaded.data.finding_overrides,
    [findingHash]: entry,
  }

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: updated, updated_by_user_id: user.id })
    .eq('id', loaded.data.id)
  if (error) return { error: 'Failed to acknowledge finding' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}

export async function dismissFinding(
  caseId: string,
  findingHash: string,
  values: FindingDismissFormValues,
) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }

  const validated = findingDismissFormSchema.safeParse(values)
  if (!validated.success) return { error: 'Invalid dismiss form data' }

  const loaded = await loadActiveReviewForOverride(supabase, caseId)
  if (!loaded.data) return { error: loaded.error ?? 'No active review' }

  const entry: FindingOverrideEntry = {
    status: 'dismissed',
    dismissed_reason: validated.data.dismissed_reason,
    edited_message: null,
    edited_rationale: null,
    edited_suggested_tone_hint: null,
    actor_user_id: user.id,
    set_at: new Date().toISOString(),
    resolved_at: null,
    resolution_source: null,
    fix_attempted_at: null,
    fix_section_regenerated: null,
    fix_recheck_result: null,
  }
  const updated: FindingOverridesMap = {
    ...loaded.data.finding_overrides,
    [findingHash]: entry,
  }

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: updated, updated_by_user_id: user.id })
    .eq('id', loaded.data.id)
  if (error) return { error: 'Failed to dismiss finding' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}

export async function editFinding(
  caseId: string,
  findingHash: string,
  values: FindingEditFormValues,
) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }

  const validated = findingEditFormSchema.safeParse(values)
  if (!validated.success) return { error: 'Invalid edit form data' }

  const loaded = await loadActiveReviewForOverride(supabase, caseId)
  if (!loaded.data) return { error: loaded.error ?? 'No active review' }

  const entry: FindingOverrideEntry = {
    status: 'edited',
    dismissed_reason: null,
    edited_message: validated.data.edited_message,
    edited_rationale: validated.data.edited_rationale,
    edited_suggested_tone_hint: validated.data.edited_suggested_tone_hint,
    actor_user_id: user.id,
    set_at: new Date().toISOString(),
    resolved_at: null,
    resolution_source: null,
    fix_attempted_at: null,
    fix_section_regenerated: null,
    fix_recheck_result: null,
  }
  const updated: FindingOverridesMap = {
    ...loaded.data.finding_overrides,
    [findingHash]: entry,
  }

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: updated, updated_by_user_id: user.id })
    .eq('id', loaded.data.id)
  if (error) return { error: 'Failed to save finding edit' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}

export async function clearFindingOverride(caseId: string, findingHash: string) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }

  const loaded = await loadActiveReviewForOverride(supabase, caseId)
  if (!loaded.data) return { error: loaded.error ?? 'No active review' }

  const next = { ...loaded.data.finding_overrides }
  delete next[findingHash]

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: next, updated_by_user_id: user.id })
    .eq('id', loaded.data.id)
  if (error) return { error: 'Failed to clear override' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}

async function validatePersistedLegacyTarget(
  client: Awaited<ReturnType<typeof createClient>>, caseId: string, episodeId: string, finding: QualityFinding,
): Promise<string | null> {
  const invalid = 'Finding target does not match a current episode note. Reload the review.'
  if (finding.step === 'cross_step') return finding.note_id || finding.procedure_id || finding.encounter_id || finding.section_key ? invalid : null
  if (finding.step === 'case_summary') return finding.procedure_id || finding.encounter_id ? invalid : null
  if (!finding.note_id) return invalid
  if (finding.step === 'procedure') {
    const result = await client.from('procedure_notes').select('id,procedure_id,procedures!inner(episode_id,deleted_at)')
      .eq('id', finding.note_id).eq('case_id', caseId).eq('procedures.episode_id', episodeId)
      .is('deleted_at', null).is('procedures.deleted_at', null).maybeSingle()
    return result.error || !result.data || result.data.id !== finding.note_id || result.data.procedure_id !== finding.procedure_id || finding.encounter_id ? invalid : null
  }
  const table = finding.step === 'discharge' ? 'discharge_notes' : finding.step === 'pain_follow_up' ? 'pain_follow_up_notes' : 'initial_visit_notes'
  let query = client.from(table).select('id,encounter_id').eq('id', finding.note_id).eq('case_id', caseId)
    .eq('episode_id', episodeId).is('deleted_at', null)
  if (table === 'initial_visit_notes') query = query.eq('visit_type', finding.step === 'initial_visit' ? 'initial_visit' : 'pain_evaluation_visit')
  const result = await query.maybeSingle()
  return result.error || !result.data || result.data.id !== finding.note_id || finding.procedure_id
    || (finding.encounter_id != null && result.data.encounter_id !== finding.encounter_id)
    || (finding.step === 'pain_follow_up' && result.data.encounter_id !== finding.encounter_id) ? invalid : null
}

// --- Resolution mutators ---
// verifyFinding runs a deterministic check against persistent audit columns
// kept current by existing regen paths. No recomputation of the underlying
// rule is needed. Dispatch by `step`:
//   - 'procedure' → procedure_notes.plan_alignment_status
//   - 'discharge' → discharge_notes.raw_ai_response.trajectory_warnings
//   - other steps → unsupported (provider uses Mark Resolved instead)

export async function verifyFinding(caseId: string, findingHash: string) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }
  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { error: 'Care episode not found' }

  const { data: row } = await supabase
    .from('case_quality_reviews')
    .select('id, findings, finding_overrides,review_version')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()
  if (!row) return { error: 'No active review' }
  if (row.review_version === 'qc-v3') return {error:'Reload this review before changing a finding'}

  const findings = (row.findings as QualityFinding[] | null) ?? []
  const finding = findings.find((f) => computeFindingHash(f) === findingHash)
  if (!finding) return { error: 'Finding not found in current review' }

  const targetError = await validatePersistedLegacyTarget(supabase, caseId, episode.id, finding)
  if (targetError) return { error: targetError }

  let resolved = false
  let reason: string | null = null

  // Deterministic-validator dispatch — re-run the matching validator against
  // fresh source data and check whether *this specific* finding hash is gone.
  // Must precede the step-based branches because deterministic findings on
  // step='procedure' / step='discharge' should hit the validator replay, not
  // the plan_alignment_status / trajectory_warnings checks.
  if (
    finding.section_key === SECTION_QC_EXTERNAL_CAUSE_CHAIN ||
    finding.section_key === SECTION_QC_SEVENTH_CHARACTER_INTEGRITY
  ) {
    const fresh = await gatherSourceData(supabase, caseId)
    if (fresh.error || !fresh.data) {
      return { error: 'Failed to refresh source data for verify' }
    }
    const replays =
      finding.section_key === SECTION_QC_EXTERNAL_CAUSE_CHAIN
        ? validateExternalCauseChain(fresh.data)
        : validateSeventhCharacterIntegrity(fresh.data)
    const stillPresent = replays.some(
      (f) => computeFindingHash(f) === findingHash,
    )
    if (stillPresent) {
      return {
        data: {
          resolved: false,
          reason:
            finding.section_key === SECTION_QC_EXTERNAL_CAUSE_CHAIN
              ? 'External cause code still present'
              : '7th-character integrity violation still present',
        },
      }
    }
    resolved = true
  } else if (finding.step === 'procedure') {
    if (!finding.note_id) {
      return { error: 'Procedure finding missing note_id; use Mark Resolved instead' }
    }
    const { data: pn } = await supabase
      .from('procedure_notes')
      .select('plan_alignment_status')
      .eq('id', finding.note_id)
      .is('deleted_at', null)
      .maybeSingle()
    if (!pn) {
      reason = 'Procedure note no longer exists'
    } else if (pn.plan_alignment_status === 'unplanned') {
      reason = 'Plan alignment still flagged as unplanned'
    } else {
      resolved = true
    }
  } else if (finding.step === 'discharge') {
    if (!finding.note_id) {
      return { error: 'Discharge finding missing note_id; use Mark Resolved instead' }
    }
    const { data: dn } = await supabase
      .from('discharge_notes')
      .select('raw_ai_response')
      .eq('id', finding.note_id)
      .is('deleted_at', null)
      .maybeSingle()
    if (!dn) {
      reason = 'Discharge note no longer exists'
    } else {
      const raw = dn.raw_ai_response as { trajectory_warnings?: unknown } | null
      const warnings = Array.isArray(raw?.trajectory_warnings)
        ? (raw.trajectory_warnings as unknown[])
        : []
      if (warnings.length > 0) {
        reason = 'Trajectory validator still emitting warnings'
      } else {
        resolved = true
      }
    }
  } else {
    return {
      error: 'Verify not supported for this finding type — use Mark Resolved',
    }
  }

  if (!resolved) {
    return { data: { resolved: false, reason } }
  }

  const overrides = (row.finding_overrides as FindingOverridesMap | null) ?? {}
  const existing = overrides[findingHash] ?? null
  const resolvedEntry: FindingOverrideEntry = {
    status: 'resolved',
    dismissed_reason: existing?.dismissed_reason ?? null,
    edited_message: existing?.edited_message ?? null,
    edited_rationale: existing?.edited_rationale ?? null,
    edited_suggested_tone_hint: existing?.edited_suggested_tone_hint ?? null,
    actor_user_id: user.id,
    set_at: existing?.set_at ?? new Date().toISOString(),
    resolved_at: new Date().toISOString(),
    resolution_source: 'manual_verify',
    fix_attempted_at: existing?.fix_attempted_at ?? null,
    fix_section_regenerated: existing?.fix_section_regenerated ?? null,
    fix_recheck_result: existing?.fix_recheck_result ?? null,
  }
  const updated: FindingOverridesMap = { ...overrides, [findingHash]: resolvedEntry }

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: updated, updated_by_user_id: user.id })
    .eq('id', row.id)
  if (error) return { error: 'Failed to mark finding resolved' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { resolved: true } }
}

export async function markFindingResolved(caseId: string, findingHash: string) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }

  const loaded = await loadActiveReviewForOverride(supabase, caseId)
  if (!loaded.data) return { error: loaded.error ?? 'No active review' }

  const overrides = loaded.data.finding_overrides
  const existing = overrides[findingHash] ?? null
  const entry: FindingOverrideEntry = {
    status: 'resolved',
    dismissed_reason: existing?.dismissed_reason ?? null,
    edited_message: existing?.edited_message ?? null,
    edited_rationale: existing?.edited_rationale ?? null,
    edited_suggested_tone_hint: existing?.edited_suggested_tone_hint ?? null,
    actor_user_id: user.id,
    set_at: existing?.set_at ?? new Date().toISOString(),
    resolved_at: new Date().toISOString(),
    resolution_source: 'manual_resolve',
    fix_attempted_at: existing?.fix_attempted_at ?? null,
    fix_section_regenerated: existing?.fix_section_regenerated ?? null,
    fix_recheck_result: existing?.fix_recheck_result ?? null,
  }
  const updated: FindingOverridesMap = { ...overrides, [findingHash]: entry }

  const { error } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: updated, updated_by_user_id: user.id })
    .eq('id', loaded.data.id)
  if (error) return { error: 'Failed to mark finding resolved' }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}

// --- Fix action ---
// Auto-regenerate the affected note section with the finding's message and
// rationale as a structured fix instruction, then run a full recheck.
// Carry-over auto-resolves the finding hash if regen eliminated the issue.
// On regen failure, the fix_in_progress override is cleared so the card
// returns to pending.

export async function fixFinding(caseId: string, findingHash: string) {
  if (qualityReviewV3Enabled()) return {error:'Reload the review before updating this finding'}
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const closedCheck = await assertCaseNotClosed(supabase, caseId)
  if (closedCheck.error) return { error: closedCheck.error }
  const episode = await getActiveOrLatestEpisode(caseId, supabase)
  if (!episode) return { error: 'Care episode not found' }

  const { data: row } = await supabase
    .from('case_quality_reviews')
    .select('id, findings, finding_overrides,review_version')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()
  if (!row) return { error: 'No active review' }
  if (row.review_version === 'qc-v3') return {error:'Reload this review before changing a finding'}

  const findings = (row.findings as QualityFinding[] | null) ?? []
  const finding = findings.find((f) => computeFindingHash(f) === findingHash)
  if (!finding) return { error: 'Finding not found in current review' }

  const eligibility = findingFixEligibility(finding)
  if (!eligibility.fixable) return { error: eligibility.reason }

  const overrides = (row.finding_overrides as FindingOverridesMap | null) ?? {}
  const existing = overrides[findingHash] ?? null
  if (existing?.status === 'fix_in_progress') {
    return { error: 'A fix is already in progress for this finding' }
  }

  const targetError = await validatePersistedLegacyTarget(supabase, caseId, episode.id, finding)
  if (targetError) return { error: targetError }

  // Stamp fix_in_progress before kicking off the regen so the UI can show
  // a spinner across the round-trip.
  const fixStartedAt = new Date().toISOString()
  const inProgressEntry: FindingOverrideEntry = {
    status: 'fix_in_progress',
    dismissed_reason: existing?.dismissed_reason ?? null,
    edited_message: existing?.edited_message ?? null,
    edited_rationale: existing?.edited_rationale ?? null,
    edited_suggested_tone_hint: existing?.edited_suggested_tone_hint ?? null,
    actor_user_id: user.id,
    set_at: fixStartedAt,
    resolved_at: null,
    resolution_source: null,
    fix_attempted_at: fixStartedAt,
    fix_section_regenerated: finding.section_key,
    fix_recheck_result: null,
  }
  const beforeRegen: FindingOverridesMap = {
    ...overrides,
    [findingHash]: inProgressEntry,
  }
  const { error: lockError } = await supabase
    .from('case_quality_reviews')
    .update({ finding_overrides: beforeRegen, updated_by_user_id: user.id })
    .eq('id', row.id)
  if (lockError) return { error: 'Failed to acquire fix lock' }
  revalidatePath(`/patients/${caseId}/qc`)

  const findingFix = { message: finding.message, rationale: finding.rationale }

  // Dispatch by step. section_key is guaranteed real (eligibility gate).
  let regenError: string | null = null
  if (finding.step === 'initial_visit' || finding.step === 'pain_evaluation') {
    const visitType =
      finding.step === 'initial_visit' ? 'initial_visit' : 'pain_evaluation_visit'
    const res = await regenerateNoteSection(
      caseId,
      visitType,
      finding.section_key as InitialVisitSection,
      findingFix,
      undefined,
      undefined,
      episode.id,
    )
    if ('error' in res && res.error) regenError = res.error
  } else if (finding.step === 'pain_follow_up') {
    const res = await regeneratePainFollowUpSectionAction(
      caseId,
      finding.encounter_id as string,
      finding.section_key as PainFollowUpSection,
      findingFix,
    )
    if ('error' in res && res.error) regenError = res.error
  } else if (finding.step === 'discharge') {
    const res = await regenerateDischargeNoteSectionAction(
      caseId,
      finding.section_key as DischargeNoteSection,
      findingFix,
      undefined,
      undefined,
      episode.id,
    )
    if ('error' in res && res.error) regenError = res.error
  } else if (finding.step === 'procedure') {
    // procedure_id is non-null per eligibility gate.
    const res = await regenerateProcedureNoteSectionAction(
      finding.procedure_id as string,
      caseId,
      finding.section_key as ProcedureNoteSection,
      findingFix,
    )
    if ('error' in res && res.error) regenError = res.error
  } else {
    regenError = 'Unsupported step for fix'
  }

  if (regenError) {
    // Clear fix_in_progress override so the card returns to pending.
    const cleared = { ...beforeRegen }
    delete cleared[findingHash]
    await supabase
      .from('case_quality_reviews')
      .update({ finding_overrides: cleared, updated_by_user_id: user.id })
      .eq('id', row.id)
    revalidatePath(`/patients/${caseId}/qc`)
    return { error: regenError }
  }

  // Regen succeeded. Run full recheck. Carry-over flips disappeared findings
  // to 'resolved' + 'auto_recheck'. The fix_in_progress entry is preserved
  // verbatim by carry-over when the hash survives — we post-process below
  // to convert lingering fix_in_progress to pending and stamp audit.
  const recheck = await runCaseQualityReview(caseId)
  if (recheck.error) {
    // Regen already happened. Clear fix_in_progress on whichever active row
    // exists now (the row id may have changed if recheck partially ran).
    const { data: latest } = await supabase
      .from('case_quality_reviews')
      .select('id, finding_overrides,review_version')
      .eq('case_id', caseId)
      .eq('episode_id', episode.id)
      .is('deleted_at', null)
      .maybeSingle()
    if (latest) {
      const next = {
        ...((latest.finding_overrides as FindingOverridesMap | null) ?? {}),
      }
      delete next[findingHash]
      await supabase
        .from('case_quality_reviews')
        .update({ finding_overrides: next })
        .eq('id', latest.id)
    }
    revalidatePath(`/patients/${caseId}/qc`)
    return { error: 'Fix applied but recheck failed — run manual Recheck' }
  }

  // Post-recheck cleanup. Read the new active review row.
  const { data: post } = await supabase
    .from('case_quality_reviews')
    .select('id, findings, finding_overrides,review_version')
    .eq('case_id', caseId)
    .eq('episode_id', episode.id)
    .is('deleted_at', null)
    .maybeSingle()
  if (post) {
    const postOverrides = (post.finding_overrides as FindingOverridesMap | null) ?? {}
    const postFindings = (post.findings as QualityFinding[] | null) ?? []
    const stillPresent = postFindings.some(
      (f) => computeFindingHash(f) === findingHash,
    )
    const next = { ...postOverrides }
    if (stillPresent) {
      // Hash survived recheck → fix did not eliminate the issue. Clear the
      // fix_in_progress override so the card returns to pending and the
      // provider can retry or escalate.
      delete next[findingHash]
    } else {
      // Hash gone → carry-over wrote 'resolved' + 'auto_recheck'. Stamp
      // fix_recheck_result on the carried entry so audit reflects this fix.
      const carried = postOverrides[findingHash]
      if (carried?.status === 'resolved') {
        next[findingHash] = {
          ...carried,
          fix_attempted_at: fixStartedAt,
          fix_section_regenerated: finding.section_key,
          fix_recheck_result: 'resolved',
        }
      }
    }
    await supabase
      .from('case_quality_reviews')
      .update({ finding_overrides: next, updated_by_user_id: user.id })
      .eq('id', post.id)
  }

  revalidatePath(`/patients/${caseId}/qc`)
  return { data: { success: true } }
}
