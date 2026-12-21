# Run-record metrics

Run records are sanitized evidence, not prompt or model transcripts. Record a metric only when the host or tool reports it; omit unavailable values rather than estimating them.

Preferred portable names:

- `input_tokens`
- `cached_input_tokens`
- `output_tokens`
- `context_tokens_peak`
- `tool_calls`
- `retry_count`
- `checks_passed`

Metrics must be finite numbers. Standard token, tool-call, and retry counters must also be non-negative safe integers; cached input cannot exceed total input when both are reported. Other domain metrics may be signed when that matches their meaning. Do not store prompts, completions, model identifiers, secrets, product payloads, user content, cost-account identifiers, or hidden reasoning. Use `tags` for a non-sensitive capability class or route only when it aids comparison.

Compare like-for-like scenarios. Token reduction does not count as an improvement when correctness, proof, safety, or task completion regresses.

## Paired efficiency comparison

The library exports `compareRuns({ schemaVersion: 1, baselineId, candidateId, requiredChecks, pairs }, { now })`. The optional `now` is a non-negative safe integer in epoch milliseconds; it defaults to the current clock and may be specified to reproduce a historical comparison.
Each pair is `{ split: 'train' | 'held-out', baseline: runRecord, candidate: runRecord }`.
Variant IDs are opaque experiment aliases, not model names or prompts. Keep the mapping in the experiment owner's private system.

Predeclare the required quality checks and reserve unseen tasks before tuning. Both records must share `scenario`, `lineage.workItemId`, and `lineage.artifactPointer` (an immutable input artifact identifier, not the generated output). Identities cannot repeat across pairs or splits; run IDs cannot be reused. This detects declared identity overlap, not semantic leakage or dishonest labels: the benchmark owner must ensure held-out tasks were not used in prompt/model selection.

Reports keep train and held-out totals separate. A quality floor passes only when every baseline and candidate run succeeded, met its measured outcome, was verified no later than the comparison clock, and passed every required check. A verification exactly at the clock is eligible. Numeric differences remain descriptive even when this floor fails; they are not improvement claims. No statistical significance, automatic rollout, or composite efficiency score is inferred.

Each split also counts paired outcome transitions: `retained` (pass/pass), `regressed` (pass/fail), `recovered` (fail/pass), `bothFailed`, and `unknown` when either outcome lacks sufficient verification. These describe recorded comparisons, not authenticated grades or causality. Read them alongside execution comparability; unverified or cross-condition runs cannot establish that an intervention caused a change. A missing held-out split is not held-out evidence. Never infer verified recovery from a later success alone: the run owner must include all attempts and supply independent evidence.

Record full-task duration and host-measured counters, including retrieval, verification, and all retries; do not submit only the successful final attempt. Set `durationScope` to `full_task` only when `durationMs` covers that whole task. Use `partial_observation_window` or `shared_batch_interval` for narrower or shared timings; duration comparisons exclude those scopes and unscoped legacy records. Reports compare eligible `durationMs` and the portable token/tool/retry metrics above, with candidate-minus-baseline deltas. A metric absent or ineligible on either side of any pair is explicitly `unavailable` for that split, never zero or a partial total. Word counts cannot stand in for token/cost savings. Cached input tokens are reported separately, not added to input tokens; context peak values report the maximum per variant across the split, not a sum. Cached input tokens cannot exceed total input tokens when both are present. Duplicate check names and any failed check in a succeeded run are rejected. Interpret fewer tokens alongside retries, latency, and quality, not in isolation.

For `full_task`, comparisons require verification between the start and end of the measured interval, and the end must be no later than the comparison clock. An inconsistent or unfinished interval cannot satisfy the quality floor or supply duration; it is not corrected using an assumed clock skew. Other duration scopes remain ineligible for duration comparison and retain their separate quality checks.

A completed failed task with an in-interval missed verification can supply comparable duration, but does not pass quality. If verification is missing, the raw recorded elapsed value remains in its run record and other measured counters remain independently reportable; that does not make its duration a verified full-task comparison.

For controlled comparisons, add `execution: { baseline, candidate }` to each pair.
Each value is the SHA-256 of a private, canonical execution-condition manifest
covering effective runtime/model, reasoning, tool versions and budget. Exclude
the intentionally varied intervention and keep the manifests private. The
report labels each split `matched-fingerprints`, `cross-condition`, or
`unverified`. Explicitly cross-condition splits suppress aggregate deltas;
legacy inputs remain descriptive and unverified. A match checks supplied
fingerprints, not the truth of the captured settings or the quality of the work.

### Fidelity before savings

Freeze the mandatory checks before either arm. Include the actual target, independent
artifact review, denied access and domain-specific fidelity where applicable. Compare
the same brief, inputs, settings and budgets. Keep negative controls and rework.
Never drop a failed pair. A faster preview is not a verified task.

The compare command's per-split `efficiency` requires matched execution fingerprints,
both quality floors, complete task intervals and measured input, cached input and
output. Total tokens include cached input once, not twice. First pass means a
verified task with zero recorded retries; incomplete retry telemetry gives null.
Optional counters: `repeated_reads` (unchanged input), `redundant_calls` (same
operation and evidence without progress), `rework_count` (correction cycles),
`recovery_tokens` (subset spent recovering, never added to totals). Keep legitimate
verification distinct from waste. Do not infer price, rollout eligibility or
quality from these figures. Require independent held-out review before adoption.
