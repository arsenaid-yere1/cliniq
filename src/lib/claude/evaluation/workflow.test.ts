import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { runPairs, type Arm, type Fixture } from './paired-runner'
import { adjudicate } from './adjudication'
import { hash, referenceDigest } from './references'

// No provider client or real approvals. Keep the full runner and scorer in
// the test process and isolate all report writes from the repository.
const { files, approvals } = vi.hoisted(() => ({
  files: new Map<string, string>(),
  approvals: { haiku: null as unknown },
}))
vi.mock('./reference-approvals.json', () => ({ default: approvals }))
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  mkdirSync: vi.fn(),
  mkdtempSync: () => '/blind',
  writeFileSync: (file: string, data: string) => {
    if (files.has(file)) throw Error('overwrite')
    files.set(file, data)
  },
  readFileSync: (file: string) => files.get(file),
  readdirSync: (dir: string) =>
    Array.from(files.keys())
      .filter((path) => path.startsWith(dir + '/'))
      .map((file) => file.slice(dir.length + 1)),
}))

afterEach(() => {
  files.clear()
  approvals.haiku = null
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('holds unapproved inputs, records three matched pairs, rejects altered packets and scores only resolved evidence', async () => {
  vi.stubEnv('RUN_MODEL_PAIRS', '1')
  vi.stubEnv('MODEL_EVAL_MODE', 'full')
  vi.stubEnv('MODEL_EVAL_SUITE', 'haiku')
  vi.stubEnv('MODEL_EVAL_MAX_USD', '1')
  vi.stubEnv('ANTHROPIC_API_KEY', 'mock-only')
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  let active: Arm | undefined
  const select = (arm?: Arm) => {
    active = arm
  }
  const invoke = vi.fn(async () => {
    const arm = active!
    const model = arm.model
    arm.promptHash = 'synthetic-hash'
    const event = {
      requested: model,
      served: model,
      outcome: 'accepted',
      stop: 'tool_use',
      elapsedMs: 2,
      repair: false,
      fallback: false,
      tool: 'summary',
      toolCount: 1,
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    } as const
    arm.budget.reserve(model, 100, 10)
    arm.budget.settle(event)
    arm.attempts.push(event)
    return { data: { text: 'synthetic result' }, rawResponse: { text: 'synthetic result' } }
  })
  const fixture: Fixture = {
    id: 'history',
    category: 'intake',
    subgroup: 'text',
    tool: 'summary',
    facts: { required: ['fact'], forbidden: [] },
    source: 'synthetic input',
    invoke,
  }
  await expect(runPairs([fixture], select)).rejects.toThrow('approval')
  const digest = referenceDigest('haiku', [
    { ...fixture, empty: false, hash: hash([fixture.source, fixture.facts]) },
  ])
  approvals.haiku = { referenceDigest: digest, approvedOn: '2026-12-17', reviewRecord: 'unit-test-only' }
  await expect(runPairs([{ ...fixture, source: 'changed' }], select)).rejects.toThrow('approval')
  expect(invoke).not.toHaveBeenCalled()
  await runPairs([fixture], select)
  expect(invoke).toHaveBeenCalledTimes(6)
  expect(active).toBeUndefined()
  const path = [...files.keys()].find((name) => name.endsWith('/manifest.json'))!
  const run = JSON.parse(files.get(path)!).run
  const dir = join('thoughts/shared/research/model-evaluation', run)
  const score = () => adjudicate(dir, '/blind', run)[0].decision
  expect(score()).toBe('inconclusive')
  const packets = [...files.keys()].filter((name) => name.startsWith('/blind/'))
  for (const file of packets) {
    const packet = JSON.parse(files.get(file)!)
    for (const vote of [packet.rawVerdict, packet.verdict]) {
      vote.accepted = true
      vote.resolved = true
    }
    files.set(file, JSON.stringify(packet))
  }
  expect(score()).toBe('eligible')
  for (const [file, data] of files)
    if (file.startsWith(dir)) expect(data).not.toMatch(/synthetic input|synthetic result|mock-only/)
  const changed = JSON.parse(files.get(packets[0])!)
  changed.raw.text = 'edited'
  files.set(packets[0], JSON.stringify(changed))
  expect(score).toThrow('Unmatched trial evidence')
})
