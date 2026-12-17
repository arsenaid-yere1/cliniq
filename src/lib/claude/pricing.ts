import type { ClaudeAttempt } from './client'

export const sonnet = 'claude-sonnet-4-6'
export const haiku = 'claude-haiku-5-5'
export const opus = 'claude-opus-4-7'
export const candidate = 'claude-opus-5-5'
export type Model = typeof sonnet | typeof haiku | typeof opus | typeof candidate

// Direct API global rates, USD per million tokens, 2026-12-17.
// All four models charge 5x for output and 1.25x for ephemeral 5-minute writes.
export function cost(model: string, usage: ClaudeAttempt['usage']) {
  if (!usage) throw Error('Missing usage')
  const { input_tokens: input, output_tokens: output } = usage
  const read = usage.cache_read_input_tokens ?? 0
  const write = usage.cache_creation_input_tokens ?? 0
  if (![input, output, read, write].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw Error('Invalid usage')
  const rate =
    model === haiku
      ? input + read + write > 100_000
        ? 0.5
        : 0.1
      : model === candidate
        ? 4
        : model === opus
          ? 5
          : model === sonnet
            ? 3
            : 0
  if (!rate) throw Error('Unknown model')
  return (rate * (input + 5 * output + 1.25 * write + (model === candidate ? 0.05 : 0.1) * read)) / 1e6
}
