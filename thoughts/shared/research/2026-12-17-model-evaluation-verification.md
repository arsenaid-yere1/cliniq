# Model evaluation implementation and verification

December 17, 2026. See the [implementation plan](../plans/2026-12-17-haiku-extraction-intake-opus-quality-review.md).

## Release status

**Deferred.** No clinical equivalence or realized cost reduction has been established. No paid model calls, patient data, staging writes or production changes were used. The Opus 5.5 selector in `src/lib/qc/review-config.ts` defaults to 4.7. The independent V3 switch still selects the contract. Set `QUALITY_REVIEW_OPUS_55_ENABLED=true` only after both review gates pass. Remove the setting and restart for rollback. Keep the backward-compatible migration. No production path selects Haiku.

| Paired evaluation | Synthetic cases | Status |
|---|---:|---|
| MRI, CT, X-ray, PT, chiropractic, orthopedic, pain management | 20 per type, each ten text and ten raster | Seven separate decisions pending |
| Intake | 20 histories plus empty no-call control | Pending |
| Grounded review | 24 including a large input | Pending |
| Legacy review | 25 | Pending |

The dry runs planned 960 Haiku/Sonnet and 294 Opus generations across three repeats, before retries. Repeats are correlated. These are draft synthetic examples, including simplified scans. No independent clinician has reviewed the annotations. A sample raster was rendered and visually inspected for legibility. PDF.js checked page counts and text presence or absence. A matching schema, a smoke run or a dry run cannot establish accuracy.

## Verification findings after revision

| Finding | Result and evidence |
|---|---|
| Critical — failed baseline could inflate savings | Fixed in `scoring.ts#compare`. A truncated or rejected baseline prevents eligibility and suppresses the savings comparison. Critical errors fail either arm. Duplicate or mismatched pairs cannot qualify. |
| Critical — impossible legacy history | Fixed in `qc-fixtures.ts`. Pain management starts from an actual evaluation. Two clean chains cover entry with and without an initial visit through discharge. |
| PDF diversity | Added 56 stress PDFs across seven extractors with multipage layouts, dense tables, conflicts, degraded scans and simulated corrections. Real-world accuracy remains unknown. |
| Recovery and budget | `fault-injection.test.ts` exercises timeouts, rate limiting, overload, repair and fallback using mocks. Unknown usage still stops paid comparisons. No live retry rate was measured. |
| Monitoring | `review-metrics.ts#measureReview` summarizes both generators, including preflight, model, attempts, latency, failure categories, token totals and fallback. Incomplete usage produces a null total cost. Generation success does not establish publication. |
| Clinical reference approval | Enforcement implemented. Both entries remain null. Paired smoke, full runs and adjudication require a matching reference digest. Independent review is outstanding. |
| Legacy review loss | `replace_legacy` atomically swaps completed reviews. A failed generation, stale disposition snapshot or failed transaction retains the prior review. |
| Migration command | The plan now uses the installed Supabase CLI. |

## Reproduce without spending

Run once per suite, replacing `haiku` with `qc` for review.

```sh
RUN_QC_MODEL_EVAL=0 RUN_MODEL_PAIRS=1 MODEL_EVAL_SUITE=haiku MODEL_EVAL_MODE=dry MODEL_EVAL_PREVIEW=1 npm test -- src/lib/claude/evaluation/paired.live.test.ts
```

The preview directory holds synthetic sources and draft facts. Have an independent clinician verify required, optional, ambiguous and forbidden facts against each page, validate severity expectations and targets, and freeze corrected annotations before comparing outputs. Re-run the preview after changes. Preserve manifest hashes. The rough estimate uses serialized size and an assumed 1,000 output tokens. It excludes system prompts, tools and retries. Base64 size is a poor PDF token proxy.

### Frozen draft references

All 210 fixture hashes were independently recomputed from the preview sources and draft annotations. Both dry replays matched. These digests identify drafts only.

| Suite | SHA-256 |
|---|---|
| haiku | `ddcb01a237125990e78f969287309fe9762369468bcf0801766b961e9d37e843` |
| qc | `1be36607899545d114e967904ec7a4427c95d42a138e8258a9c1a16fc823eca9` |

Archive the reviewed preview. PDF serialization can reorder internal objects. Set `MODEL_EVAL_REFERENCE_DIR` to the extracted `haiku/` directory for reproducible dry replay and any future Haiku comparison. Re-rendering can invalidate the digest. After independent sign-off, record the suite's `referenceDigest`, ISO date `approvedOn` and non-sensitive `reviewRecord` reference in `src/lib/claude/evaluation/reference-approvals.json`. The software checks the record and digest. The reviewer owns the clinical decision. Re-review changed sources or answers.

## Paid and manual checks still pending

After account access, approved budget and reference review, supply `ANTHROPIC_API_KEY` and a positive `MODEL_EVAL_MAX_USD` via the process environment. Use the command above with preview omitted and mode `smoke`, then a separately budgeted `full` only after inspecting the smoke results. Each invocation has its own budget. The runner reserves counted input plus capped output before streaming. Missing usage stops the comparison as inconclusive. This cannot enforce a provider spending cap. The older standalone QC live test has its own opt-in and no paired budget. Leave that opt-in unset.

Give reviewers only the temporary blinded packets sorted by random filename. Keep the run directory with model identities separate. Check both raw and normalized outputs. For each packet fill `rawVerdict` and `verdict`. Use zero-based string indices into `facts.required` for missed facts. Use stable matching labels across arms for unsupported assertions. A wrong value counts as a miss and an unsupported value. Mark critical errors, clinical acceptance and resolution independently. Escalate disagreements to a second reviewer. Keep unresolved entries false. For legacy review the clinician must verify rule meaning since legacy findings do not have rule IDs. Do not infer severity correctness from a normalized score.

To calculate metrics offline, export `MODEL_EVAL_SCORE_RUN` with the full run UUID and `MODEL_EVAL_BLIND_DIR` with the reviewed packet directory. Run `npm test -- src/lib/claude/evaluation/adjudicate.test.ts`. The scorer writes a new aggregate report under `thoughts/shared/research/model-evaluation/<run>/`. Incomplete runs and smoke results cannot qualify. Require signed clinical adjudication and staging checks from the plan before activation. Eligibility never changes configuration.

## Automated verification

- `npm test -- src/lib/claude src/lib/qc src/actions/__tests__/case-quality-review*.test.ts src/lib/clinical/__tests__/load-follow-up-intake-history.test.ts src/actions/__tests__/follow-up-intake-history.test.ts` passed 749 tests with 13 skipped. Both dry runs passed. Mocked tests exercised the intake timeout override, actual QC selection before counting, retry accounting, fallback, flags, invalid attribution and publication conflicts.
- `npm test` initially hit two 5-second timeouts in psychological-visit-editor.test.tsx. `npm test -- --testTimeout=20000` with both live flags disabled passed 2,688 tests and skipped 13.
- `npx tsc --noEmit --incremental false`, scoped ESLint, Prettier on new evaluation files, `git diff --check` and `npm run build` passed. Build required Google Fonts access. `npm run lint` reported 38 warnings and one error in untouched `src/components/settings/invite-user-dialog.tsx:62` for setting state inside an effect.
- The existing local project had one extra migration and lacked five repository migrations before this change. It was not migrated. A disposable Supabase database on port 58322 replayed the repository after applying the documented duplicate visit_date workaround only to its temporary April 12 migration copy. The CLI applied `20261217230500_quality_review_serving_model.sql` during isolated database startup. Existing authenticated table DML grants were reproduced in the disposable database because the fresh environment lacked them. No patient records were copied.
- `npm run db:test -- <absolute database test directory>` ran 20 files with 222 assertions. Three failed outside QC. The discharge correction fixture violated a provider foreign key, procedure numbering violated episode date ordering and the diagnosis rollback suite found a remaining function. The three isolated review suites passed all 56 assertions, including rejection of null and unknown labels and rollback preservation. This does not establish a clean migration replay. The disposable database was removed and Colima returned to its original stopped state.
