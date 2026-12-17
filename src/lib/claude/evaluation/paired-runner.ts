import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CallClaudeToolOptions, ClaudeAttempt, anthropic } from '../client'
import { Budget, candidate, cost, haiku, opus, sonnet, type Model } from './cost'
import { hash, referenceDigest, requireApproval } from './references'
import { validTool, type Trial } from './scoring'

export type Fixture = {
  id: string
  category: string
  subgroup: string
  tool: string
  source: unknown
  facts: { required: string[]; forbidden: string[]; optional?: string[]; ambiguous?: string[] }
  invoke: () => Promise<{ data?: unknown; rawResponse?: unknown; error?: string }>
  check?: (data: unknown) => boolean
  empty?: boolean
}
export type Arm = {
  fixture: Fixture
  model: Model
  attempts: ClaudeAttempt[]
  promptHash: string
  budget: Budget
}
type Stream = typeof anthropic.messages.stream
type Client = typeof anthropic

const save = (dir: string, file: string, data: unknown) =>
  writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })

export function instrument<T>(
  opts: CallClaudeToolOptions<T>,
  arm: Arm,
  client: Client,
): CallClaudeToolOptions<T> {
  const { fixture, model, budget } = arm
  const qc = model === opus || model === candidate
  if (
    fixture.empty ||
    fixture.tool !== opts.toolName ||
    opts.model !== (qc ? model : sonnet) ||
    opts.fallbackModel !== (qc ? sonnet : undefined) ||
    !!opts.onProgress ||
    arm.promptHash
  ) {
    throw Error('Unexpected evaluation route')
  }
  arm.promptHash = hash([
    opts.system,
    opts.tools,
    opts.toolChoice,
    opts.maxTokens,
    opts.thinking,
    opts.messages,
  ])
  // Generators do not request progress in this suite. Defer the actual SDK
  // stream until finalMessage so every retry can be counted before sending.
  const messages = (opts._client ?? client).messages
  const stream = ((params: Parameters<Stream>[0]) => ({
    async finalMessage() {
      if (budget.stopped) throw Error('Evaluation stopped')
      const { model: requested, system, tools, tool_choice, messages: input, max_tokens } = params
      if (requested !== model && !(qc && requested === sonnet)) throw Error('Unexpected generation model')
      const count = await client.messages.countTokens({
        model: requested,
        system,
        tools,
        tool_choice,
        messages: input,
      })
      budget.reserve(requested as Model, count.input_tokens, max_tokens)
      return messages.stream(params).finalMessage()
    },
  })) as unknown as Stream
  return {
    ...opts,
    model,
    _client: { messages: { stream } },
    onAttempt: (event) => {
      budget.settle(event)
      arm.attempts.push(event)
    },
  }
}

export async function runPairs(fixtures: Fixture[], select: (arm?: Arm) => void) {
  const { MODEL_EVAL_MODE: mode = 'dry', MODEL_EVAL_SUITE: suite } = process.env
  if (
    (suite !== 'qc' && suite !== 'haiku') ||
    !['dry', 'full', 'smoke'].includes(mode) ||
    !fixtures.length ||
    new Set(fixtures.map((f) => f.id)).size !== fixtures.length
  )
    throw Error('Invalid evaluation manifest')
  const models = suite === 'qc' ? ([opus, candidate] as const) : ([sonnet, haiku] as const)
  const reference = fixtures.map((f) => ({
    id: f.id,
    category: f.category,
    subgroup: f.subgroup,
    tool: f.tool,
    empty: !!f.empty,
    hash: hash([f.source, f.facts]),
  }))
  const digest = referenceDigest(suite, reference)
  const selected =
    mode === 'smoke'
      ? fixtures.filter(
          (f, i) => !f.empty && fixtures.findIndex((x) => x.category === f.category && !x.empty) === i,
        )
      : fixtures
  const repeats = mode === 'smoke' ? 1 : 3
  const manifest = selected.map((f) => {
    const bytes = Buffer.byteLength(JSON.stringify(f.source))
    const estimate =
      cost(models[0], {
        input_tokens: Math.ceil(bytes / 3),
        output_tokens: 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }) +
      cost(models[1], {
        input_tokens: Math.ceil(bytes / 3),
        output_tokens: 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      })
    return {
      ...reference.find((item) => item.id === f.id)!,
      calls: f.empty ? 0 : 2 * repeats,
      roughUsd: f.empty ? 0 : repeats * estimate,
    }
  })
  if (mode === 'dry') {
    const preview =
      process.env.MODEL_EVAL_PREVIEW === '1' ? mkdtempSync(join(tmpdir(), 'cliniq-synthetic-')) : undefined
    if (preview)
      for (const fixture of fixtures) {
        const pdf = fixture.tool.startsWith('extract_')
        if (pdf)
          writeFileSync(join(preview, fixture.id + '.pdf'), Buffer.from(String(fixture.source), 'base64'), {
            flag: 'wx',
          })
        save(preview, fixture.id + '.json', {
          source: pdf ? fixture.id + '.pdf' : fixture.source,
          facts: fixture.facts,
        })
      }
    process.stdout.write(
      JSON.stringify(
        {
          preview,
          referenceDigest: digest,
          suite,
          manifest,
          calls: manifest.reduce((n, f) => n + f.calls, 0),
          roughUsd: manifest.reduce((n, f) => n + f.roughUsd, 0),
          basis:
            '3 serialized bytes/token + 1k output, excludes prompts and retries. PDF estimates unreliable.',
        },
        null,
        2,
      ) + '\n',
    )
    return
  }
  if (process.env.RUN_MODEL_PAIRS !== '1' || !process.env.ANTHROPIC_API_KEY)
    throw Error('Live evaluation disabled')
  const approval = requireApproval(suite, digest)
  const budget = new Budget(Number(process.env.MODEL_EVAL_MAX_USD))
  const run = randomUUID()
  const dir = join('thoughts/shared/research/model-evaluation', run)
  const blind = mkdtempSync(join(tmpdir(), 'cliniq-blind-'))
  mkdirSync(dir, { recursive: true })
  save(dir, 'manifest.json', {
    run,
    mode,
    suite,
    models,
    approval,
    manifest,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    rates: '2026-12-17',
    limit: budget.limit,
  })
  process.stdout.write(JSON.stringify({ run, blind }) + '\n')
  let complete = false
  try {
    for (const [index, fixture] of selected.entries()) {
      if (fixture.empty) {
        const result = await fixture.invoke()
        if (JSON.stringify(result.data) !== JSON.stringify({ chiefComplaint: '', intervalHistory: '' }))
          throw Error('Empty history failed')
        continue
      }
      for (let repetition = 1; repetition <= repeats; repetition++) {
        for (const model of (index + repetition) % 2 ? models : [...models].reverse()) {
          const key = randomUUID()
          const arm: Arm = { fixture, model, attempts: [], promptHash: '', budget }
          select(arm)
          const started = Date.now()
          let result: Awaited<ReturnType<Fixture['invoke']>>
          try {
            result = await fixture.invoke()
          } catch {
            result = { error: 'failed' }
          } finally {
            select()
          }
          const last = arm.attempts.at(-1)
          const pdf = fixture.tool.startsWith('extract_')
          const valid =
            !!last &&
            validTool(last, fixture.tool, model) &&
            !!result.data &&
            !result.error &&
            (fixture.check?.(result.data) ?? true) &&
            (!pdf || (fixture.check?.(result.rawResponse) ?? true))
          const trial: Trial = {
            key,
            category: fixture.category,
            subgroup: fixture.subgroup,
            fixture: fixture.id,
            inputHash: manifest[index].hash,
            promptHash: arm.promptHash,
            repetition,
            model,
            candidate: model === models[1],
            elapsedMs: Date.now() - started,
            attempts: arm.attempts,
            valid,
            required: fixture.facts.required.map((_, i) => String(i)),
          }
          const raw = last?.outcome === 'accepted' ? result.rawResponse : undefined
          save(dir, key + '.json', { ...trial, outputHash: hash([raw, result.data]) })
          if (pdf)
            writeFileSync(join(blind, key + '.pdf'), Buffer.from(String(fixture.source), 'base64'), {
              flag: 'wx',
              mode: 0o600,
            })
          save(blind, key + '.json', {
            key,
            source: pdf ? key + '.pdf' : fixture.source,
            facts: fixture.facts,
            normalized: result.data,
            raw,
            verdict: { missed: [], unsupported: [], critical: false, accepted: false, resolved: false },
            rawVerdict: { missed: [], unsupported: [], critical: false, accepted: false, resolved: false },
          })
          if (mode === 'smoke' && !valid) throw Error('Smoke check failed')
          if (!last || budget.stopped) throw Error('Incomplete evaluation. Check metadata and budget.')
        }
      }
    }
    complete = true
  } finally {
    save(dir, 'status.json', { complete, spent: budget.spent, decision: 'inconclusive' })
  }
}
