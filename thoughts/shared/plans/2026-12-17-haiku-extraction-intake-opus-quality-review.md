# Haiku 5.5 trials and Opus 5.5 Quality Review Implementation Plan

## All-user production trial requested after verification

The owner selected option 3 for all users before blinded comparison. This supersedes the earlier deployment sequence for this trial. Clinical equivalence and savings remain unverified. Leave the independent reference approvals empty and paid comparison jobs disabled.

1. Verify both model IDs and the existing Quality Review migration. Use separate server flags for all seven PDF extractors, follow-up intake and both QC paths. Keep clinical note primaries on Opus 4.6, existing fallbacks, tools and the V3 selector unchanged.
2. Match stored PDF labels to the configured request model. Exercise both settings offline, including independent rollback and note isolation. Check the release diff and build.
3. Set only production flags, deploy and verify the release and login. Remove the affected flag and redeploy to revert future requests. For immediate rollback promote the prior deployment of df9150a. Inspect outputs against sources before clinical reliance. No retrospective rewriting.

The production settings are `PDF_EXTRACTION_HAIKU_55_ENABLED` and `FOLLOW_UP_INTAKE_HAIKU_55_ENABLED` in `src/lib/claude/extraction-config.ts`, plus `QUALITY_REVIEW_OPUS_55_ENABLED` in `src/lib/qc/review-config.ts`. Each requires the exact string `true`. The prior migration 20261217230500 was verified in production. The production build with all switches enabled, scoped ESLint, type checking and the offline suite passed (2,692 tests, 13 skipped). These checks establish routing only.

## Verification corrections, December 17

These steps supersede the original rollout assumptions. Keep all current production defaults and run only offline verification during this revision.

1. Treat incomplete or clinically rejected baselines as inconclusive, including either QC contract. Reject duplicate pairs and mismatched arms. Build reachable legacy origins and complete chains with both entry paths.
2. Require a reviewed, versioned reference before either paid mode. Expand the PDF corpus with varied layouts and degraded scans. Bind blinded evidence to the exact trial. Exercise aggregation end to end offline.
3. Preserve the budget stop on unknown usage. Test recovery with an isolated fault injector. Instrument both production QC generators with content-free generation metrics. Ensure failed legacy rechecks retain prior findings and dispositions.
4. Rerun regression checks, previews and scoped verification. Preserve independent clinical sign-off, paid comparisons and deployment as pending. Use the installed local Supabase CLI in an isolated project when database verification is needed.

## Overview

Evaluate Haiku 5.5 against Sonnet 4.6 on seven PDF pipelines and follow-up intake. Upgrade both Quality Review paths to Opus 5.5 only after independent accuracy, operational and cost checks. Preserve Opus 4.6 clinical note generation and regeneration. This document authorizes no live run, deployment or patient-data transfer.

## Pre-implementation baseline

Based on ec76808 plus existing local edits and [the cost research](../research/2026-12-17-model-api-costs.md).

- In `src/lib/claude/`, `extract-{mri,ct-scan,x-ray,pt,chiro,pain-management,orthopedic}.ts` pass base64 PDFs to named tools on Sonnet 4.6. The first four cap output at 4,096 tokens and the others at 16,384. The matching `src/actions/*-extractions.ts` persist Sonnet labels.
- `summarize-follow-up-intake.ts:39` skips empty history and otherwise requests two fields on Sonnet 4.6 with a 1,000-token limit and ten-second timeout per attempt. `src/lib/clinical/load-follow-up-intake-history.ts:73–99` handles initialization and manual entry on failure. This is distinct from `generate-pain-follow-up.ts:79`, which generates the clinical note.
- `generate-quality-review.ts:285,345` supplies Opus 4.7, automatic tool selection, 16,000 output tokens and Sonnet 4.6 fallback to both generators. `src/lib/qc/review-config.ts` selects grounded versus legacy behavior independently. Grounded review counts the exact request for both models before generation and rejects either above 900,000 tokens. Preserve the [capacity design](2026-09-19-quality-review-input-capacity.md).
- `client.ts:80–234` streams the tool call, allows two API retries and one validation repair per model, and falls back only after retryable API exhaustion. Successful results discard serving-model identity. Usage logs precede parsing. A validated response can still omit facts.

## Desired End State

Haiku runs exclusively in an opt-in synthetic evaluation. Eight independent decisions document accuracy and cost. Production PDFs and intake stay on Sonnet 4.6 even if all pass. Both review generators use Opus 5.5 after the release gate, with a single reversible server-side switch and correct attribution for successful fallback. Every note primary stays on Opus 4.6.

## Original research findings

- [Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide) permits the current forced tools. Its tokenizer and image handling can change counts and truncation. [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide) rejects forced tools. Review already uses auto. Test actual tool emission, thinking overhead and SDK 0.78.0 compatibility.
- MRI, CT and X-ray schemas accept a single report even for multiple regions. PT and chiropractic normalization can convert omissions to empty collections. Ground truth must come from source facts.
- Legacy `src/actions/case-quality-reviews.ts:344–473` soft-deletes the prior row before generation. Grounded `src/lib/qc/review-service.ts:60–85` publishes atomically through an RPC also used after fixes in `src/actions/case-quality-review-findings.ts:119`. Both the legacy action and `supabase/migrations/20260916232155_quality_review_runs.sql:92` hardcode Opus 4.7.
- `src/lib/qc/evaluation/consistency.live.test.ts` exercises ten seeded conflicts, ten controls and a large case. It writes fixed filenames and a static model label. Historical passes establish a baseline for the fixture set only.

## What We Are Not Doing

No Haiku production switch, shadow requests, patient chart replay, new provider, automatic note edits, clinical-order changes, summary changes, wider caching, weakened validators, prompt tuning or retrospective relabeling. Preserve existing Sonnet fallback on eligible note paths. Leave unrelated local note edits and the pre-existing pain follow-up draft label discrepancy untouched.

## Implementation Approach

Implement in order, recording each gate before advancing the affected track. Phase 2 and Phase 3 share the harness but have independent outcomes. A failed Haiku category stays on Sonnet and does not block independently passing Quality Review. A failed or inconclusive review gate keeps both review paths on 4.7. Proposed sample sizes and thresholds below are release criteria, not claims of clinical equivalence.

## Phase 1: Isolate evaluation and capture trustworthy results

### Files and changes

- In `src/lib/claude/client.ts` add an optional metadata-only attempt observer to `CallClaudeToolOptions`. Emit once per completed or failed stream, including repair and fallback, with requested and returned model, latency, stop reason, tool name/count, parse outcome, usage buckets and sanitized failure category. Never include inputs, responses, error prose or identifiers. Isolate observer failures. Return successful serving model for QC via an opt-in result field from the accepted stream. Keep rawResponse, callbacks, retry semantics and non-QC result shape unchanged.
- Add `src/lib/claude/evaluation/{paired-runner,scoring,cost}.ts` and `paired.live.test.ts`. Use a file-local Vitest partial mock of the client that delegates to the real wrapper with the paired model and observer. Preserve any intake _client. Intercept grounded selection **before** countTokens through the QC selector in Phase 3. Run sequentially, reset overrides after each case and reject unknown tool/model combinations. No production Haiku selector or action calls.
- For paid modes require independent approval in `src/lib/claude/evaluation/reference-approvals.json` matching the exact source and annotation digest. Retain the preview and set `MODEL_EVAL_REFERENCE_DIR` to the frozen PDF folder for Haiku. Also require explicit `RUN_MODEL_PAIRS=1`, API credentials, suite name and positive `MODEL_EVAL_MAX_USD`. Default tests skip live work. Only accept checked-in synthetic fixture IDs. Use MODEL_EVAL_MODE=dry by default to list fixtures and call counts offline with estimated costs from fixture size. Export MODEL_EVAL_MODE=smoke for one nonempty pair per category or review contract, then MODEL_EVAL_MODE=full for the scored run. The dry run needs neither credentials nor budget. Wrap the real stream method in the evaluation harness, including the intake override, to reserve capacity before each generation including retries using model-specific input counts and output caps. Latch a non-retryable stop when the estimated reservation would exceed remaining budget or usage is unknown. Reconcile reservations against completed usage. Estimates cannot guarantee a provider-side spending cap. Record incomplete runs as inconclusive.
- Version results by run ID, commit, fixture hash, prompt/tool hash, model and repetition under `thoughts/shared/research/model-evaluation/`. Save sanitized metrics and decisions. Keep blinded synthetic outputs in a separate local temporary directory for review. Never overwrite previous runs. Use [dated pricing](https://platform.claude.com/docs/en/about-claude/pricing), including cache buckets and Haiku's higher rates above 100,000 total input tokens. Divide all attempts' cost by clinically accepted results. Report failures, repairs, truncations, fallbacks, p50/p95 latency and counts separately. An incomplete or rejected baseline blocks the comparison as inconclusive. Critical errors fail either arm. A candidate with zero accepted results cannot qualify.
- Extend `src/test-utils/anthropic-mock.ts` with configurable response model. Add tests to `src/lib/claude/__tests__/client.test.ts` and adjacent evaluation tests. Lock the initial/pain evaluation, procedure, discharge and pain follow-up generation and section paths to Opus 4.6 under both review settings. Also pin case summary and clinical orders to their existing models.

### Automated verification

- [x] Run `npm test -- src/lib/claude` with live flags unset. Assert no network or files from skipped tests, accurate attempt totals, no content leaks, budget stop, tier boundary, 400/429/529, repair, missing/wrong tools, exhaustion and fallback identity.
- [x] Run `npx tsc --noEmit --incremental false` and `npm run lint -- src/lib/claude src/test-utils/anthropic-mock.ts`. Record existing warnings separately.

### Manual verification

- [ ] Inspect a mocked report and dry-run manifest. Confirm no source records or credentials appear. Verify one calculation by hand. Check account model access and the agreed spend ceiling before paid tests.

## Phase 2: Compare Haiku with Sonnet on matched inputs

### Files and changes

- Add `src/lib/claude/evaluation/{pdf-fixtures.tsx,intake-fixtures.ts,expected-facts.ts}`. Follow `src/lib/pdf/__tests__/visit-decision-parity.test.tsx` for renderToBuffer and PDF.js checks. Render each PDF once. Include synthetic raster-only pages embedded as images, verify no text layer and inspect legibility. Hash identical bytes for each pair.
- Freeze 20 distinct synthetic cases per PDF type, split evenly between text and scan, with sparse, multipage, table, conflicting, missing and negated information. Include compiled charts and a long-input stress case. Use independent clinician-reviewed annotations for required, forbidden, ambiguous and optional facts with page references. Freeze before seeing results.
- Score all seven production extractors before and after normalization. Match reports by region/date and compare counts, sides, levels, impressions and negative findings. Check PT measures and units, chiropractic visit dates/gaps and plateau, orthopedic tests, pain-management ROM, medication doses and planned versus performed procedures. Missing facts hidden by defaults count as misses. Never reward a confidence score.
- Use at least 20 distinct intake histories plus a no-call empty case. Cover earlier response versus later treatment, simultaneous sites and separate series, prior episodes, sparse histories, adverse reactions, absent versus explicitly negative complications, recommendations, consent and source instructions. Verify the 300/600 character limits, temporal attribution, appropriate blanks and no invented improvement.
- Run three paired repeats per case, alternating order, with unchanged prompts, tools, caps and timeouts. Report each category and text/scan subgroup independently. Compute precision and recall from adjudicated facts, count omitted required facts, unsupported assertions and wrong values. Score all failures as unsuccessful. Compare paired cases so a gain elsewhere cannot conceal a newly missed clinical fact.

### Automated verification

- [x] Test scorers with deliberately dropped reports, reversed laterality, changed units, falsely reassuring outcomes and equivalent paraphrases. Run `npm test -- src/lib/claude src/lib/clinical/__tests__/load-follow-up-intake-history.test.ts src/actions/__tests__/follow-up-intake-history.test.ts`.
- [ ] After dry run, use `RUN_MODEL_PAIRS=1 MODEL_EVAL_SUITE=haiku MODEL_EVAL_MODE=smoke npm test -- src/lib/claude/evaluation/paired.live.test.ts` with the budget exported. Smoke-test one pair per category before the full matrix. Count timeouts and truncations even if later reruns succeed.

### Manual verification

- [ ] A clinician reviews randomized, model-blinded outputs against sources and annotations. Have a second reviewer resolve disagreements. Record unresolved cases as inconclusive. Compare factual meaning, never exact prose alone.
- [ ] Mark a category eligible for future consideration only with zero critical errors, no newly missed or invented clinical facts versus baseline on any pair, no decline in precision, recall or completion by subgroup, no increase in truncations or timeouts and lower cost per accepted result. A shared critical error also fails. Publish all eight verdicts. No production routing change follows.

## Phase 3: Validate both Opus review contracts

### Files and changes

- Add `qualityReviewModel()` in `src/lib/qc/review-config.ts`. Only `QUALITY_REVIEW_OPUS_55_ENABLED=true` selects `claude-opus-5-5`, otherwise use `claude-opus-4-7`. Keep `QUALITY_REVIEW_V3_ENABLED` independent. Resolve once per call in both generators in `generate-quality-review.ts`, request serving metadata and preserve Sonnet fallback. Count the selected primary and fallback for grounded requests. Keep auto tool choice, existing output cap, progress events, schema validation and capacity checks. Do not add manual thinking budgets.
- In the paired suite mock only the selector for each arm. Reuse `src/lib/qc/evaluation/consistency-fixtures.ts` and extract the large fixture builder from `consistency.live.test.ts`. Update that runner to label actual results and use unique paths. Add legacy `QualityReviewInputData` equivalents with expected targets and prohibited findings. Test historical episode isolation, multiple encounters, clean changes over time, unsupported evidence, severity and high finding counts. Preserve deterministic validators separately.
- Run both versions on identical inputs three times per arm per contract. Require one correctly named tool, validated targets, no unrequested coverage loss, and actual requested-model attribution. A fallback cannot earn a pass. Track attempts and failures even if a retry succeeds. Evaluate model findings before deterministic merge and test the merged assessment separately.

### Automated verification

- [x] Extend `src/lib/claude/__tests__/generate-quality-review.test.ts` for both selections, exact preflight payload, 900,000/900,001 boundaries, count failure, 25-finding limited coverage and invalid evidence. Run `npm test -- src/lib/qc src/lib/claude` offline.
- [ ] With a separate exported budget run `RUN_MODEL_PAIRS=1 MODEL_EVAL_SUITE=qc MODEL_EVAL_MODE=smoke npm test -- src/lib/claude/evaluation/paired.live.test.ts`. Require all ten seeded conflicts and all ten clean controls on every repetition of each contract, correct grounded citations and targets, and detection on the grounded input above 240,000 bytes. Fail on extra unsupported findings, missed critical issues, incorrect critical severity, tool failures, truncation or fallback.

### Manual verification

- [ ] Clinician reviews blinded findings, rationale, severity, omissions and repair targets against the frozen sources. Require no new clinical errors, no loss of precision, recall or completion, no increase in limited coverage or retries, and lower cost per accepted review for each path. Record sample sizes, paired differences, p95 latency and sign-off. A failed gate retains 4.7. Any change to effort, caps, prompts or SDK requires a fresh comparison.

## Phase 4: Persist the serving model and release Quality Review

### Files and changes

- Update `src/actions/case-quality-reviews.ts` legacy completion and `src/lib/qc/review-service.ts#publishGroundedReview` to use the accepted model, including Sonnet fallback. Carry it through conflict retries and post-fix rechecks. Treat missing or unrecognized attribution from new code as failure before publication.
- Add a forward migration `supabase/migrations/20261217230500_quality_review_serving_model.sql` replacing only `private.quality_review_run` with the existing signature and guards. In publish validate payload ai_model against the three allowed IDs before replacing the active row. Only an absent key from older clients defaults to 4.7. Reject explicit null or invalid values. Preserve security definer, empty search path, permissions, leases, locks, transitions, conflicts and atomicity. Keep public RPC and generated types unchanged.
- Use the same RPC with `replace_legacy` for completed legacy reviews. Keep prior results visible without progress writes during rechecks. Lock and compare the previous ID and update time before atomically publishing findings and carried dispositions. Test with `supabase/tests/database/legacy_review_replacement_test.sql`.
- Extend `supabase/tests/database/quality_review_runs_test.sql`, `src/lib/qc/__tests__/review-service.test.ts` and both `src/actions/__tests__/case-quality-{reviews,review-findings}.test.ts` suites. Verify all labels, old callers, rejected payloads, conflict retry, prior grounded publication on failure, and Opus 4.6 note fix followed by 5.5 review.

### Automated verification

- [ ] Apply the migration locally with `node_modules/.bin/supabase migration up --local` in an isolated Supabase project after checking migration history. Run `npm run db:test`, `npm test` with live flags unset, `npm run lint`, `npx tsc --noEmit --incremental false`, `npm run build` and `git diff --check`. Review the scoped diff and report each result. No formatter script exists.
- [x] Test all four combinations of review-version and model flags. Verify no unintended changes in note, order, intake or extraction requests.

### Manual verification

- [ ] Deploy migration before application code with model flag off. In staging exercise both paths on separate synthetic episodes, including Review, Recheck, fix, disposition carry-over, failed preflight, fallback and rollback. Verify stored labels, progress, evidence and prior review retention on both paths.
- [ ] Only after both QC gates and staging sign-off enable the model flag in production. Leave the review-version flag untouched. Monitor the first 20 reviews with clinician confirmation before relying on findings. Compare aggregate attempt, latency, failure and fallback rates against the preceding 20 comparable reviews. Log no source text. Record release state and evidence in a dated research report.

### Verification record, December 17

- [x] Replayed the updated migration during isolated Supabase startup. Three targeted SQL suites passed 56 assertions. See the verification report for replay workarounds.
- [x] Reproduced the failed-baseline case in `evaluation/evaluation.test.ts`. Tested the two complete legacy entry paths in `evaluation/qc-fixtures.ts`, matched evidence and approvals in `evaluation/workflow.test.ts`, and offline failure recovery and both review paths in `evaluation/fault-injection.test.ts` under `src/lib/claude/`.
- [x] Generated previews and verified replay digests for 140 PDFs, 21 intake controls and histories, 24 grounded reviews and 25 legacy reviews. Both generators use `src/lib/claude/review-metrics.ts#measureReview` for aggregate generation telemetry.
- [ ] Obtain independent clinical review of the draft references. Keep both approval records empty until signed review is complete.
- [x] Full Vitest suite with extended timeout, focused ESLint, type check, build and diff checks passed.
- [ ] Repository-wide lint and database checks still have failures outside Quality Review. See the [verification report](../research/2026-12-17-model-evaluation-verification.md). No paid evaluation, clinician approval or deployment has occurred.

## Risks and rollback considerations

Synthetic samples cannot establish real-world equivalence. Repetitions test variability and do not increase the count of independent cases. Keep unresolved findings visible. Stop on any confirmed new clinical error, wrong attribution, lost coverage, incompatible request or repeated timeouts. Disable the model flag, restart/redeploy as required, verify a new 4.7 review and retain the compatible migration. Do not toggle V3 to roll back models. Flag affected reviews for clinician reassessment. Rollback changes future calls only. After a failed recheck, verify that the last completed review and dispositions remain visible. First generation can still create a failed row. Never automatically rewrite notes or historical reviews.

## Completion criteria

- [ ] Eight independent Haiku reports include blinded adjudication, cost, failures and limitations. Production remains on Sonnet 4.6.
- [ ] Both QC paths pass every gate before 5.5 activation. A blocked upgrade is reported as deferred with 4.7 active.
- [ ] Note primaries remain Opus 4.6. Successful reviews identify the actual model. Automated, paid and manual checks are reported separately with rollback evidence.
