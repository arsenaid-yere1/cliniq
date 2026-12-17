import type { ClaudeAttempt } from './client'
import { cost } from './pricing'
import { isReviewServingModel } from '../qc/review-config'

// One summary per generation. No case IDs, model output, prompts or error strings.
export async function measureReview<T extends { error?: string; servingModel?: string }>(
  workflow: 'legacy' | 'grounded',
  primary: string,
  run: (observe: (event: ClaudeAttempt) => void) => Promise<T>,
): Promise<T> {
  const started = Date.now()
  const attempts: ClaudeAttempt[] = []
  let result: T | undefined
  try {
    result = await run((event) => attempts.push(event))
    return result
  } finally {
    try {
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      let usd = 0,
        unknown = 0
      for (const { served, usage } of attempts) {
        if (!usage || !isReviewServingModel(served)) {
          unknown++
          continue
        }
        usd += cost(served, usage)
        tokens.input += usage.input_tokens
        tokens.output += usage.output_tokens
        tokens.cacheRead += usage.cache_read_input_tokens ?? 0
        tokens.cacheWrite += usage.cache_creation_input_tokens ?? 0
      }
      const hits = (outcome: ClaudeAttempt['outcome']) => attempts.filter((a) => a.outcome === outcome).length
      const served = isReviewServingModel(result?.servingModel) ? result?.servingModel : null
      console.info('[quality-review-generation]', {
        workflow,
        primary,
        served,
        elapsedMs: Date.now() - started,
        attempts: attempts.length,
        retries: Math.max(0, attempts.length - 1),
        fallback: attempts.some((a) => a.fallback),
        failures: hits('api_error'),
        timeouts: hits('timeout'),
        validationFailures: hits('validation'),
        truncations: hits('truncated'),
        missingTools: hits('missing_tool'),
        outcome: !attempts.length ? 'preflight_failed' : served && !result?.error ? 'generated' : 'failed',
        tokens,
        unmeteredAttempts: unknown,
        estimatedUsd: unknown ? null : usd,
        knownUsd: usd,
        rateDate: '2026-12-17',
      })
    } catch {
      // Never let measurement or logging failure interfere with review publication.
    }
  }
}
