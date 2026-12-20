# Read-only validation workflow

Use Node 24. No command here invokes Git, runs adapters, schedules jobs, repairs
evidence or changes authority. The caller owns durable storage and execution.
Use --json for machine output. Inspect exit status before consuming stdout;
failures go to stderr. Reports may contain local paths; keep them private.

## Diagnose, then prioritize

    agent-harness doctor --config agent-harness.config.json --json
    agent-harness impact --config agent-harness.config.json --changed src/index.js --changed test/index.js

Both run the complete project validator, including its original diagnostics,
warnings and exit codes. Groups index the original diagnostics from zero.
Grouping by code and outcome suggests a next action, not a proven common cause.
Missing telemetry, stale proof and observed failure need different remedies.
A successful structural check with behaviorCoverage=not-configured says nothing
about behavioral evidence. Project-specific gates must still run separately.

Supply both sides of renames relative to projectRoot. Impact lists direct
configured route, scenario and behavior dependencies, including fixtures and
run records. Include changed shared dependencies explicitly. The result is not a
transitive build graph. An unmapped path requires full review; even a mapped
path never authorizes skipping a publication requirement.

Library callers can use diagnoseProject(configPath, { changed: paths }) or omit
changed for doctor. Consumers can group their own sanitized diagnostics with
groupDiagnostics([{ code: 'FILE_MISSING' }]). Use stable uppercase codes, not
log lines. Keep each original locally; unknown codes require inspection.

## Resume without reusing stale evidence

    agent-harness resume --file checkpoint.json --session SESSION --workspace HASH --head SHA --branch BRANCH

From the workspace root, provide current independently observed identities, not
values copied from the [checkpoint](continuity.md). The command uses the current
clock and reports model identity as unverified. It checks evidence bytes and
returns no checkpoint text. Only ready returns zero. Historical, absent or stale
results are not live approval; invalid input cannot be recovered as success.
Recheck dirty files, current authorization and budget separately. Keep old
attempts and store new results separately; do not extend expiry on retry.

## Compare and promote regressions

    agent-harness compare --file paired.json --json

Use the compareRuns input contract, within 256 KiB and inside the current
directory. Zero means a valid comparison, not a passing candidate. Inspect
qualityFloorMet, execution and transitions separately on train and held-out
splits. byCheck indexes requiredChecks in supplied order. Missing or unverified
outcomes remain unknown. Do not claim savings without matched execution,
measured full-task costs and preserved quality. Never combine cached and total
input counts. A recovery on one requirement cannot cancel a regression on another.

For recurring failures reproduce the specific failed decision on a sanitized
fixture. Retain a neighboring negative case. Rerun the same workload after
repair and review the held-out result independently before promoting the test.

## Adapter boundary

A trusted product runner executes its own tools outside this package. Map actual
observations to a v1 run record and evaluate assessRunRequirements(baseline, run)
against one [configured baseline](behavior-baselines.md). It checks the required
checks, tags, lineage, measured outcome, time and telemetry budgets. It never
admits evidence: validateProject separately checks file bytes and digests.
Do not import untrusted plugins, upload artifacts or put raw output in records.

Examples of product-owned decisions and measured metrics:

| Runner | Required observations | Example metric |
| --- | --- | --- |
| WordPress | allowed save, denied cross-account write, independent reload | query_count |
| Browser | keyboard recovery and visible focus in final UI | interaction_ms |
| Native app | installed launch and restoration on named destination | launch_ms |
| Game | playable session on target hardware | frame_p95_ms |
| Blender | reopen candidate, deform and inspect exported mesh | penetration_mm |
| Video | verify exact output, chronology and continuous action | dropped_frames |
| Content | approved claims and working links | broken_links |

A metric is not a substitute for human review. Omit unknown measurements; never
turn an unavailable tool or owner exclusion into a passing observation.
