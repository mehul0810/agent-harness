# Verify a delivery after interruption

Use this optional Python 3 standard-library gate when a substantial job produces
one local file. Routine edits do not require a receipt. For many files, verify
the actual package as the candidate; a manifest alone does not prove its
members or their execution. Nothing is installed as a hook.

1. Record the explicit outcome, inherited constraints and reversible assumptions.
   Inspect the supplied source and available tools or cleared assets before
   building. Resolve only unknowns that would change the approach. Choose
   acceptance checks observable at the requested destination.
2. Before building, freeze a private UTF-8 JSON plan as below. Retain its exact
   SHA-256 outside the candidate writer's editable plan/receipt (for example,
   a proctor's checkpoint or previously reviewed immutable revision). A digest
   freshly taken from the candidate writer's plan at final review is not an anchor.
3. In a receipt, bind observations to the candidate actually checked. After
   an edit, recheck on the new bytes; never relabel old observations. A failed
   check with a safe next action is a checkpoint, not a blocker. Resume only
   when authorized; do not add a goal, retry allowance, model change or scheduler.
   If scope changes, retain the original plan and anchor; explicitly supersede,
   rather than overwriting them. Never put private plans in public run records.

Example plan (new work; for a repair replace null with the original file hash):
```json
{"version":1,"goal":"Deliver a printable two-page schedule","source_sha256":null,"baseline":"No existing document","reference":"Approved schedule; page size inherited from brief","approach":"Lay out the approved copy; inspect both printed pages","required":{"pagination":"No rows cropped at the requested page size","content":"Times and venues match the approved input"}}
```

Receipt fields: `version: 1`, `plan_sha256`, `candidate_sha256`, `state`, and
`checks` keyed by **every and only** planned ID. Each check needs `status`
(`pass`, `fail`, `unverified`) and a specific `evidence` note. Pass/fail rows
also require the tested `candidate_sha256`; unverified rows cannot claim one.
A `checkpoint` or `blocked` receipt must name the exact `next_action` and an
unresolved check. A blocker also needs `blocker.reason`, `attempted` and
`resume_when`. Only `complete` with every check passed clears the final gate.

```sh
python3 -I -B portable/delivery_receipt.py --plan plan.json \
  --expected-plan-sha256 "$ORIGINAL_PLAN_SHA" --receipt receipt.json \
  --candidate output.pdf --require-complete
```

Supply `--source original.pdf` for a repair. Omit `--require-complete` to inspect
a legitimate checkpoint. Exit 0 means a consistent record of the requested
state, not proof of visual fidelity, authentic observations, asset lineage,
automatic resumption, release authority or who retained the anchor.

## Optional request-bound version 2

For substantial tasks, retain the exact nonempty original request bytes in a
private file and independently freeze the plan digest before candidate work.
Version 2 replaces `approach` and `required` in the plan with:

```json
{"request_sha256":"<sha256 of exact request bytes>","requirements":{"schedule":{"category":"explicit","text":"Produce a printable schedule"},"page-size":{"category":"inherited","text":"Use the approved page size"}},"acceptance":{"pagination":{"description":"No rows cropped at approved page size","requirements":["schedule","page-size"]}}}
```

Keep the v1 plan fields `goal`, `baseline`, `reference`, `source_sha256` and
set `version` to 2. The v2 plan permits only these fields and the three shown
above; v1 `required`, `approach` or unknown fields are rejected rather than
silently ignored. Each requirement has one of `explicit`, `inherited`,
`inferred`, `assumption` or `optional`; every explicit, inherited or inferred
requirement must be referenced by at least one acceptance check. IDs are
stable, bounded, and distinct. The v2 receipt uses the existing state, checks
and digest fields, `version: 2`, and a nonempty `strategy` that can change
without changing the frozen acceptance plan. Pass `--request request.txt`
on every check. The original request must match the hash in the anchored plan.

An adapter that restricts a file suffix and historically requires `--source`
can opt into a genuinely source-free v2 plan with `--new-asset` instead.
That mode requires an explicitly null `source_sha256` and an independently
retained matching plan digest for every state, including checkpoints. It is
mutually exclusive with `--source`; a source-bound plan cannot use it. The
generic CLI keeps its existing interface. A source-free declaration does not
prove that the work had no source or authenticate who retained the anchor.

This is an opt-in record validator, not an intent extractor, scheduler, host
hook, semantic evaluator or proof that requirements were faithfully inferred.
It does not authenticate who preserved the request or anchor. A changed
candidate still invalidates bound check rows; changed scope needs an explicitly
superseding plan and separately retained anchor. Existing v1 callers remain
unchanged.
