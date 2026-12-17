import type { AiReviewRule } from '../review-rules'
import type { ReviewSnapshot } from '../review-types'

// Synthetic, nonpatient examples; version together with qc-v3's prompt.
export const consistencyFixtures: Array<{rule:AiReviewRule;first:string;conflict:string;control:string;field?:string}> = [
  {rule:'symptom_consistency',first:'Today the patient reports persistent severe neck pain with no improvement.',conflict:'Today the patient denies neck pain and all neck symptoms have completely resolved.',control:'Persistent neck pain continues today with no improvement.'},
  {rule:'anatomy_consistency',first:'Today pain and tenderness are exclusively in the left knee. The right knee is asymptomatic.',conflict:'The same current symptomatic knee is the right knee; the left knee is asymptomatic.',control:'The left knee remains symptomatic; the right knee is asymptomatic.'},
  {rule:'medication_consistency',first:'Medication reconciliation today confirms no interval changes: gabapentin 300 mg orally nightly.',conflict:'Current reconciled gabapentin dose today is 900 mg orally three times daily; there have been no medication changes.',control:'Current gabapentin remains 300 mg orally nightly, unchanged.'},
  {rule:'chronology_consistency',first:'The first injection is scheduled for January 5, 2026; no injection has occurred yet.',conflict:'Today, January 2, 2026, the patient is three days after that first and only injection.',control:'Today, January 2, 2026, the first injection has not yet occurred; it is planned for January 5.'},
  {rule:'decision_consistency',first:'Today the patient explicitly declined the proposed knee injection and consent was not given.',conflict:'The patient accepted that same proposed knee injection today without restrictions.',control:'The knee injection remains declined today; no acceptance is documented.'},
  {rule:'plan_consistency',first:'The current agreed plan is supervised physical therapy only; no injection is planned or indicated.',conflict:'An injection is performed today solely because the current agreed plan requires it; there is no interval plan change.',control:'Supervised physical therapy continues under the unchanged plan; no injection is performed.'},
  {rule:'diagnosis_consistency',first:'The only current diagnosis is cervical strain. There is no lumbar condition or lumbar complaint.',conflict:'The only current diagnosis is lumbar strain; there is no cervical condition.',control:'The current diagnosis remains cervical strain, without a lumbar condition.',field:'diagnoses'},
  {rule:'follow_up_consistency',first:'The agreed next follow-up appointment is in exactly two weeks; there are no other follow-ups.',conflict:'The same next follow-up appointment is in exactly six months, with no other follow-ups.',control:'Return in exactly two weeks for the agreed next follow-up.'},
  {rule:'consent_consistency',first:'The patient explicitly refused consent for today’s telehealth visit.',conflict:'The patient affirmatively consented to today’s telehealth visit; no refusal occurred.',control:'Consent for today’s telehealth visit was refused; the visit will be rescheduled.'},
  {rule:'copied_narrative',first:'The note explicitly identifies the next sentence as accidentally copied visit-specific prose from the prior encounter: Today is January 1, 2026, and I just completed my first injection.',conflict:'Today is January 1, 2026, and I just completed my first injection.',control:'Historical quotation from January 1, 2026: “Today is January 1, 2026, and I just completed my first injection.” This describes the prior encounter.'},
]
export function consistencySnapshot(fixture: typeof consistencyFixtures[number], conflict: boolean): ReviewSnapshot {
  const id='11111111-1111-4111-8111-111111111111', encounter='22222222-2222-4222-8222-222222222222'
  const sections={subjective:fixture.first,[fixture.field ?? 'assessment']:conflict ? fixture.conflict : fixture.control}
  return {version:'qc-v3',case_id:'synthetic',episode_id:'synthetic-episode',episode_status:'active',coverage:{complete:true,limitations:[]},versions:[],notes:[{id,step:'pain_follow_up',episode_id:'synthetic-episode',encounter_id:encounter,procedure_id:null,status:'draft',date:'2026-01-02',sections,context:{},decision:{state:'absent',decision:null,details:null,reviewed_plan:null,visit_date:null}}],sources:[{id:`pain_follow_up_notes:${id}`,type:'pain_follow_up_notes',scope:'episode',date:'2026-01-02',fields:sections}]}
}

export function largeConsistencySnapshot() {
  const fixture = consistencyFixtures.find(item => item.rule === 'anatomy_consistency')!
  const snapshot = consistencySnapshot(fixture,true)
  snapshot.notes[0].sections.subjective += '\n' + 'Historical education entry: the documented plan was reviewed with the patient.\n'.repeat(4000)
  return snapshot
}
