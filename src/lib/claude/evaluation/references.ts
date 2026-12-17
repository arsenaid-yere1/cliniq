import { createHash } from 'node:crypto'
import { z } from 'zod'
import approvals from './reference-approvals.json'

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export type Reference = {
  id: string
  category: string
  subgroup: string
  tool: string
  hash: string
  empty: boolean
}

export function referenceDigest(suite: string, fixtures: Reference[]) {
  return hash([
    suite,
    fixtures.map(({ id, category, subgroup, tool, hash, empty }) => [
      id,
      category,
      subgroup,
      tool,
      hash,
      empty,
    ]),
  ])
}

// Checked-in attestations point to the independent review record. This
// verifies the exact reviewed source/annotation set, not a clinical opinion.
export function requireApproval(suite: string, digest: string) {
  const approval = z
    .object({
      referenceDigest: z.string().regex(/^[a-f0-9]{64}$/),
      approvedOn: z.iso.date(),
      reviewRecord: z.string().trim().min(1),
    })
    .safeParse(suite === 'haiku' ? approvals.haiku : suite === 'qc' ? approvals.qc : null)
  if (!approval.success || approval.data.referenceDigest !== digest)
    throw Error('Independent clinical reference approval missing or outdated')
  return approval.data
}
