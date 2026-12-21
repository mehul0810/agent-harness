For an already authorized, caller-retained static intermediate, use
`staticEvidenceKey({ kind, repository, inputs, environment, producer, configuration })`
as the log source. Kinds: inventory, dependency-map, static-analysis, asset-metadata.
The five lowercase SHA-256 digests cover repository identity, complete transitive
inputs (including local edits), runtime, tool implementation and options respectively.
Recompute the binding independently; call
`reuseStaticEvidence(binding, envelope, original, trustedReceipt, now)` with the
independently retained scope, source, sha256, expiresAt and classification (not copied from the envelope). On missing dependencies, expiry,
access changes or mismatch, recompute instead. Never reuse live permissions,
security verdicts, visual acceptance, runtime measurements or release state.
