import type { ClaudeAttempt } from '../client'
import { cost, type Model, opus, candidate as opus55, sonnet, haiku } from './cost'

export type Trial = {
  key: string
  category: string
  subgroup: string
  fixture: string
  inputHash: string
  promptHash: string
  repetition: number
  model: Model
  candidate: boolean
  elapsedMs: number
  attempts: ClaudeAttempt[]
  valid: boolean
  required: string[]
}

// Each missing or wrong required fact is identified by its frozen label.
// Unsupported assertions also have stable labels across the two blinded arms.
export type Verdict = {
  missed: string[]
  unsupported: string[]
  critical: boolean
  accepted: boolean
  resolved: boolean
}

export function validTool(attempt: ClaudeAttempt, name: string, model: Model) {
  return (
    attempt.outcome === 'accepted' &&
    attempt.served === model &&
    !attempt.fallback &&
    attempt.toolCount === 1 &&
    attempt.tool === name &&
    attempt.stop === 'tool_use'
  )
}

function summarize(rows: Trial[], votes: Record<string, Verdict>) {
  const events = rows.flatMap((r) => r.attempts)
  const latency = rows.map((r) => r.elapsedMs).sort((a, b) => a - b)
  let tp = 0,
    fp = 0,
    total = 0,
    accepted = 0,
    critical = 0
  for (const row of rows) {
    const vote = votes[row.key]
    total += row.required.length
    if (vote.critical) critical++
    fp += new Set(vote.unsupported).size
    if (row.valid) {
      tp += row.required.length - new Set(vote.missed).size
      if (vote.accepted && !vote.critical && !vote.missed.length && !vote.unsupported.length) accepted++
    }
  }
  const usd = events.reduce((sum, e) => sum + cost(e.requested, e.usage), 0)
  return {
    n: rows.length,
    critical,
    accepted,
    usd,
    perAccepted: accepted ? usd / accepted : null,
    precision: tp + fp ? tp / (tp + fp) : 0,
    recall: total ? tp / total : 0,
    missed: total - tp,
    unsupported: fp,
    failures: rows.filter((r) => !r.valid).length,
    repairs: events.filter((e) => e.repair).length,
    fallbacks: events.filter((e) => e.fallback).length,
    retries: events.length - rows.length,
    timeouts: events.filter((e) => e.outcome === 'timeout').length,
    truncations: events.filter((e) => e.outcome === 'truncated').length,
    p50: latency[Math.ceil(rows.length * 0.5) - 1],
    p95: latency[Math.ceil(rows.length * 0.95) - 1],
  }
}

export function compare(rows: Trial[], votes: Record<string, Verdict>, qc: boolean) {
  const baseline = rows.filter((r) => !r.candidate)
  const candidate = rows.filter((r) => r.candidate)
  const incomplete = { decision: 'inconclusive' } as const
  const pairKey = (r: Trial) => JSON.stringify([r.fixture, r.repetition])
  const byPair = new Map(candidate.map((r) => [pairKey(r), r]))
  if (
    new Set(rows.map((r) => r.key)).size !== rows.length ||
    new Set(baseline.map(pairKey)).size !== baseline.length ||
    byPair.size !== candidate.length ||
    !baseline.length ||
    baseline.length !== candidate.length ||
    rows.some((r) => {
      const v = votes[r.key]
      return (
        r.model !== (qc ? (r.candidate ? opus55 : opus) : r.candidate ? haiku : sonnet) ||
        !r.required.length ||
        !r.promptHash ||
        !r.inputHash ||
        !v?.resolved ||
        v.missed.some((id) => !r.required.includes(id)) ||
        !r.attempts.length ||
        r.attempts.some((e) => !e.usage || e.served !== e.requested)
      )
    })
  )
    return incomplete
  let regression = false
  for (const a of baseline) {
    const b = byPair.get(pairKey(a))
    if (
      !b ||
      a.category !== b.category ||
      a.subgroup !== b.subgroup ||
      JSON.stringify(a.required) !== JSON.stringify(b.required) ||
      a.inputHash !== b.inputHash ||
      a.promptHash !== b.promptHash
    )
      return incomplete
    const x = votes[a.key],
      y = votes[b.key]
    if (
      (a.valid && !b.valid) ||
      (x.accepted && !y.accepted) ||
      y.missed.some((id) => !x.missed.includes(id)) ||
      y.unsupported.some((id) => !x.unsupported.includes(id))
    )
      regression = true
  }
  const a = summarize(baseline, votes),
    b = summarize(candidate, votes)
  // Never let an invalid baseline inflate dollars per accepted result.
  // Preserve failure counts but suppress savings until the full baseline is usable.
  if (a.critical || b.critical) return { decision: 'failed', baseline: a, candidate: b, regression }
  if (
    a.accepted !== a.n ||
    a.truncations ||
    a.fallbacks ||
    baseline.some((r) =>
      r.attempts.some((e) => e.requested !== r.model || !['accepted', 'validation'].includes(e.outcome)),
    )
  ) {
    return { ...incomplete, reason: 'invalid baseline', baseline: a, candidate: b }
  }
  const pass =
    !regression &&
    !b.fallbacks &&
    candidate.every((r) => r.attempts.every((e) => e.requested === r.model)) &&
    b.failures <= a.failures &&
    b.precision >= a.precision &&
    b.recall >= a.recall &&
    b.truncations <= a.truncations &&
    b.timeouts <= a.timeouts &&
    a.perAccepted !== null &&
    b.perAccepted !== null &&
    b.perAccepted < a.perAccepted &&
    (!qc || (b.retries <= a.retries && b.accepted === b.n && !b.fallbacks && !b.truncations))
  return {
    decision: pass ? 'eligible' : 'failed',
    baseline: a,
    candidate: b,
    regression,
    differences: {
      precision: b.precision - a.precision,
      recall: b.recall - a.recall,
      completion: (a.failures - b.failures) / a.n,
      p95Ms: b.p95 - a.p95,
      usdPerAccepted: b.perAccepted === null || a.perAccepted === null ? null : b.perAccepted - a.perAccepted,
    },
  }
}
