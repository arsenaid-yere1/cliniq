import type { ClaudeAttempt } from '../client'
import { cost, type Model } from '../pricing'
export { cost, candidate, haiku, sonnet, opus, type Model } from '../pricing'

export class Budget {
  spent = 0
  stopped = false
  private pending = false
  constructor(readonly limit: number) {
    if (!Number.isFinite(limit) || limit <= 0) throw Error('Positive MODEL_EVAL_MAX_USD required')
  }
  reserve(model: Model, input: number, maxOutput: number) {
    if (
      this.pending ||
      this.stopped ||
      this.spent +
        cost(model, {
          input_tokens: input,
          output_tokens: maxOutput,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        }) >
        this.limit
    ) {
      this.stopped = true
      throw Error('Evaluation budget stopped')
    }
    this.pending = true
  }
  settle(event: ClaudeAttempt) {
    try {
      if (!this.pending || event.served !== event.requested) throw Error('Unattributed usage')
      this.spent += cost(event.requested, event.usage)
      if (this.spent >= this.limit) this.stopped = true
    } catch {
      this.stopped = true
    } finally {
      this.pending = false
    }
  }
}
