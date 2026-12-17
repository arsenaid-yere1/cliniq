import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { hash, referenceDigest, requireApproval, type Reference } from './references'
import { compare, type Trial, type Verdict } from './scoring'

const verdict = z.object({
  missed: z.array(z.string().regex(/^\d+$/)),
  unsupported: z.array(z.string().min(1)),
  critical: z.boolean(),
  accepted: z.boolean(),
  resolved: z.boolean(),
})
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

export function adjudicate(dir: string, packets: string, run: string) {
  const info = read(join(dir, 'manifest.json'))
  const { mode, suite } = info
  const manifest: (Reference & { calls: number })[] = info.manifest
  if (info.run !== run || !manifest.length || new Set(manifest.map((f) => f.id)).size !== manifest.length)
    throw Error('Invalid run manifest')
  const digest = referenceDigest(suite, manifest)
  if (info.approval?.referenceDigest !== digest) throw Error('Reference set changed')
  requireApproval(suite, digest)
  if (mode !== 'full' || !read(join(dir, 'status.json')).complete)
    throw Error('Only complete full runs can be scored')
  const rows: Trial[] = []
  const normalized: Record<string, Verdict> = {},
    raw: Record<string, Verdict> = {}
  for (const file of readdirSync(dir).filter((f) => /^[a-f0-9-]{36}\.json$/.test(f))) {
    const row: Trial & { outputHash: string } = read(join(dir, file))
    const packet = read(join(packets, file))
    if (packet.key !== row.key || row.key + '.json' !== file) throw Error('Mismatched review')
    const ref = manifest.find((f) => f.id === row.fixture)
    const source = ref?.tool.startsWith('extract_')
      ? readFileSync(join(packets, row.key + '.pdf')).toString('base64')
      : packet.source
    if (
      !ref ||
      row.category !== ref.category ||
      row.subgroup !== ref.subgroup ||
      row.inputHash !== ref.hash ||
      hash([source, packet.facts]) !== ref.hash ||
      hash([packet.raw, packet.normalized]) !== row.outputHash ||
      row.model !== info.models[Number(row.candidate)] ||
      ![1, 2, 3].includes(row.repetition) ||
      JSON.stringify(row.required) !==
        JSON.stringify(packet.facts.required.map((_: unknown, i: number) => String(i)))
    )
      throw Error('Unmatched trial evidence')
    rows.push(row)
    normalized[row.key] = verdict.parse(packet.verdict)
    raw[row.key] = verdict.parse(packet.rawVerdict)
  }
  for (const { id, calls, hash, empty } of manifest) {
    const found = rows.filter((r) => r.fixture === id && r.inputHash === hash)
    if (
      calls !== (empty ? 0 : 6) ||
      found.length !== calls ||
      new Set(found.map((r) => r.model + '-' + r.repetition)).size !== calls
    )
      throw Error('Incomplete pairs')
  }
  const categories = [...new Set(rows.map((r) => r.category))]
  const reports = categories.map((category) => {
    const group = rows.filter((r) => r.category === category)
    const strata = [...new Set(group.map((r) => r.subgroup))]
    const results = strata.map((subgroup) => {
      const subset = group.filter((r) => r.subgroup === subgroup)
      return {
        subgroup,
        normalized: compare(subset, normalized, suite === 'qc'),
        raw: compare(subset, raw, suite === 'qc'),
      }
    })
    const decisions = results.flatMap((s) => [s.raw.decision, s.normalized.decision])
    return {
      category,
      results,
      decision: decisions.includes('failed')
        ? 'failed'
        : decisions.includes('inconclusive')
          ? 'inconclusive'
          : 'eligible',
    }
  })
  writeFileSync(
    join(dir, 'scores-' + randomUUID() + '.json'),
    JSON.stringify({ run, reports }, null, 2) + '\n',
    { flag: 'wx' },
  )
  return reports
}
