import { join } from 'node:path'
import { z } from 'zod'
import { it } from 'vitest'
import { adjudicate } from './adjudication'

// Operates entirely offline. Give reviewers only the shuffled UUID packets.
it.skipIf(!process.env.MODEL_EVAL_SCORE_RUN)('scores completed blinded reviews', () => {
  const run = z.uuid().parse(process.env.MODEL_EVAL_SCORE_RUN)
  const packets = z.string().min(1).parse(process.env.MODEL_EVAL_BLIND_DIR)
  const dir = join('thoughts/shared/research/model-evaluation', run)
  adjudicate(dir, packets, run)
})
