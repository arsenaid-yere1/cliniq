# Can newer Claude models lower Cliniq's API costs?

Research on 2026-12-17 against ec76808 and the current working tree, including local edits to initial and procedure notes. Scope is Anthropic's direct Messages API. No production billing records or live model comparisons were used.

## Summary

The largest percentage opportunity is testing Haiku 5.5 on short, structured Sonnet 4.6 tasks. Follow-up intake has a narrow two-field output and short timeout. For a same-family upgrade, quality review is the clearest candidate for Opus 5.5. It already uses automatic tool selection and the newer tokenizer. The current models are [active](https://platform.claude.com/docs/en/about-claude/model-deprecations).

## Cost scenarios

Standard global USD per million uncached input / output tokens from [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing). Negative changes mean savings. The last column assumes 30% more input and output tokens when leaving 4.6, based on Anthropic's approximate text tokenizer difference. It assumes equal counts for 4.7. These scenarios exclude cache effects, extra reasoning, retries, and changes in answer length. PDF image costs can differ substantially.

| Workload and model change | Old rates | New rates | Equal tokens | Text scenario |
|---|---:|---:|---:|---:|
| Intake or short extraction, Sonnet 4.6 → Haiku 5.5 up to 100k prompt tokens | $3 / $15 | $0.10 / $0.50 | −96.7% | −95.7% |
| Long extraction, same change above 100k | $3 / $15 | $0.50 / $2.50 | −83.3% | −78.3% |
| Sonnet 4.6 → Sonnet 5.5 | $3 / $15 | $2 / $10 | −33.3% | −13.3% |
| Notes or summaries, Opus 4.6 → Opus 5.5 | $5 / $25 | $4 / $20 | −20% | +4% |
| Quality review, Opus 4.7 → Opus 5.5 | $5 / $25 | $4 / $20 | −20% | −20% |
| Quality review, Opus 4.7 → Sonnet 5.5 | $5 / $25 | $2 / $10 | −60% | −60% |

For example, 1,000 quality reviews at 50,000 input and 2,000 output tokens each cost $300 on Opus 4.7, $240 on Opus 5.5 or $120 on Sonnet 5.5. These are illustrative volumes. Opus 5.5 breaks even at 25% more weighted tokens (input plus five times output). Haiku's tier depends on the new total prompt including cache reads and writes.

## Execution and compatibility

Next.js actions and loaders assemble clinical data. Twenty model configurations under `src/lib/claude/` feed `client.ts:80–234` (`callClaudeTool` and `callClaudeToolForModel`). Installed SDK is 0.78.0. The wrapper streams a tool response, reports progress, validates the first tool input and can repeat generation once after validation failure. Retryable API errors get up to two retries before optional fallback. HTTP 400, missing tool output and truncation bypass fallback.

Seventeen configurations force a named tool. [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide) and [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide) reject that parameter. Automatic selection needs testing for omitted tools and progress events. [Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide) accepts named tools without prior thinking. SDK compatibility and account access remain untested.

| Component under src/lib/claude | Current path and constraints |
|---|---|
| extract-{mri,ct-scan,x-ray,pt,chiro,orthopedic,pain-management}.ts | Seven Sonnet 4.6 PDF extractors. For example, extract-mri.ts:82 passes a base64 PDF to extractMriFromPdf and validates multiple reports. First four caps are 4,096, others 16,384. [PDF support](https://platform.claude.com/docs/en/build-with-claude/pdf-support) extends to active models. Recount scans and test truncation and omissions separately. |
| summarize-follow-up-intake.ts:39–60 | summarizeFollowUpIntake skips empty sources. Otherwise Sonnet 4.6 has 1,000 output tokens and ten seconds per attempt. src/lib/clinical/load-follow-up-intake-history.ts:73–99 allows manual entry on failure. Compare chronology, negation, laterality and adverse outcomes. |
| generate-clinical-orders.ts:90,155 | generateImagingOrders and generateChiropracticOrder use Sonnet 4.6 with 4,096 tokens. Intake accuracy would not establish order accuracy. |
| generate-initial-visit.ts:620,698, generate-procedure-note.ts:860,935, generate-discharge-note.ts:566,637 | Opus 4.6 full notes and section edits use 16,384 and 4,096 respectively. Only sections have Sonnet fallback. All six enable ephemeral system caching. |
| generate-pain-follow-up.ts:79–105 | generatePainFollowUp uses Opus 4.6 with Sonnet fallback and 6,000 tokens. src/actions/pain-follow-up-notes.ts:224 regenerates the whole note to save one section. Line 123 labels drafts Sonnet even when Opus succeeds. |
| generate-summary.ts:296–311 | generateCaseSummaryFromData uses Opus 4.6 and automatic selection. Its manual 8,000 thinking budget within 24,000 total is incompatible with the 5.5 Opus and Sonnet reasoning controls. |
| generate-quality-review.ts:285–399 | generateQualityReviewFromData and generateGroundedQualityReview use Opus 4.7, automatic selection, 16,000 tokens and Sonnet fallback. The grounded path counts input for both models before generation against the 900,000 limit in src/lib/qc/review-input.ts. |

## Evidence and history

- `client.ts:284–292` logs model and input, output, cache write and read counts for completed streams before validation. No task identifier is logged there. Static database labels cannot establish actual fallback spend. Compare total billed attempts per accepted result. For current Opus 4.6 five-minute caching, multiply the four respective counts by $5, $25, $6.25 and $0.50 and divide by one million.
- Commit 497f03b reverted main notes from 4.7 to 4.6. Commit 6a1bac1 documents adaptive reasoning exhausting summary output capacity. The April 19 caching removal plan in thoughts/shared/plans records suspected repetition. Commit db9b0c3 later restored selective caching. Causation was unproven.
- `src/lib/claude/__tests__/` covers mocked calls, retry behavior, validation and routing. The opt-in `src/lib/qc/evaluation/consistency.live.test.ts` writes a fixed configured model label. Stored `thoughts/shared/research/quality-review-evaluation/qc-v3/` results show 10/10 seeded conflicts detected and 10/10 clean controls clear. No candidate comparison or serving-model attribution is available.

## Open questions

What share of spend comes from each operation, including retries, cache hits and long PDFs? How often do candidate models omit facts, introduce unsupported statements, fail validation or require clinician corrections on matched synthetic or de-identified cases? Are the selected features covered by the deployment's [data handling arrangements](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)? Monthly savings and clinical equivalence remain unknown.
