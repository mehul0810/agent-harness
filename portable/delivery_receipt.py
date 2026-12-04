#!/usr/bin/env python3
"""Read-only v1 delivery gate for one local file and independently retained scope."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys


LIMIT = 64 * 1024
ID = re.compile(r"[a-z][a-z0-9-]{0,47}")
STATES = {"checkpoint", "blocked", "complete"}
RESULTS = {"pass", "fail", "unverified"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def open_regular(path):
    # Do not hang on a FIFO supplied by mistake. Only use explicitly selected
    # local data; no subprocess, network or Blender file execution occurs here.
    handle = os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb")
    try:
        require(stat.S_ISREG(os.fstat(handle.fileno()).st_mode), "expected a regular input file")
    except ValueError:
        handle.close()
        raise
    return handle


def read_json(path):
    with open_regular(path) as handle:
        raw = handle.read(LIMIT + 1)
    require(len(raw) <= LIMIT, f"{path.name}: JSON exceeds {LIMIT} bytes")

    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, f"{path.name}: duplicate field {key}")
            result[key] = value
        return result

    return json.loads(raw, object_pairs_hook=unique), hashlib.sha256(raw).hexdigest()


def string(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 1000


def identifier(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def artifact_digest(path):
    require(path.is_file(), "expected a saved regular artifact")
    with open_regular(path) as handle:
        before = os.fstat(handle.fileno())
        require(before.st_size > 0, "candidate is empty")
        sha = hashlib.sha256()
        remaining = before.st_size
        while remaining and (chunk := handle.read(min(remaining, 1024 * 1024))):
            sha.update(chunk)
            remaining -= len(chunk)
        after = path.stat()
        require(handle.tell() == before.st_size and
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) ==
                (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns),
                "candidate changed while being read")
        return sha.hexdigest()


def assess(plan, plan_sha, receipt, source_sha, candidate_sha):
    require(isinstance(plan, dict), "plan must be an object")
    require(isinstance(receipt, dict), "receipt must be an object")
    require(type(plan.get("version")) is int and plan["version"] == 1, "unsupported plan version")
    require(type(receipt.get("version")) is int and receipt["version"] == 1, "unsupported receipt version")
    for key in ("goal", "baseline", "reference", "approach"):
        require(string(plan.get(key)), f"plan missing {key}")
    require("source_sha256" in plan and plan["source_sha256"] == source_sha, "plan is for a different source")
    required = plan.get("required")
    require(isinstance(required, dict) and 1 <= len(required) <= 24,
            "plan must define between one and 24 required checks")
    require(all(identifier(key) and string(val) for key, val in required.items()),
            "required checks need stable IDs and concrete descriptions")
    require(receipt.get("plan_sha256") == plan_sha, "receipt is for a different plan")
    require(receipt.get("candidate_sha256") == candidate_sha, "receipt is for a different candidate")
    state = receipt.get("state")
    require(isinstance(state, str) and state in STATES, "invalid receipt state")
    rows = receipt.get("checks")
    require(isinstance(rows, dict) and rows.keys() == required.keys(),
            "receipt must list every and only planned check")
    remaining = []
    for key in required:
        row = rows[key]
        require(isinstance(row, dict), f"{key}: invalid check")
        result = row.get("status")
        require(isinstance(result, str) and result in RESULTS, f"{key}: invalid status")
        require(string(row.get("evidence")), f"{key}: missing observed evidence or reason")
        if result == "unverified":
            require(row.get("candidate_sha256") is None, f"{key}: unverified check cannot claim candidate proof")
        else:
            require(row.get("candidate_sha256") == candidate_sha, f"{key}: proof belongs to another candidate")
        if result != "pass":
            remaining.append(key)
    if state == "complete":
        require(not remaining, "completion rejected; evidence missing or failed: " + ", ".join(remaining))
        require(not receipt.get("next_action") and not receipt.get("blocker"),
                "complete receipt cannot hide a next action or blocker")
    else:
        require(remaining, f"{state}: all checks already passed")
        require(string(receipt.get("next_action")), f"{state}: missing exact next action")
        if state == "blocked":
            block = receipt.get("blocker")
            require(isinstance(block, dict) and all(string(block.get(k)) for k in
                    ("reason", "attempted", "resume_when")), "blocked receipt needs reason, attempt, and resume condition")
        else:
            require(not receipt.get("blocker"), "use blocked state for a blocker")
    return state, remaining


def main(*, suffix=None, legacy=False):
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--plan", type=Path, required=True)
    cli.add_argument("--receipt", type=Path, required=True)
    cli.add_argument("--source", type=Path, required=suffix is not None)
    cli.add_argument("--candidate", type=Path, required=True)
    cli.add_argument("--require-complete", action="store_true")
    cli.add_argument("--expected-plan-sha256", required=not legacy,
                     help="original digest retained independently before candidate work")
    args = cli.parse_args()
    try:
        require(not args.require_complete or args.expected_plan_sha256 is not None,
                "final verification needs an independently frozen digest")
        plan, plan_sha = read_json(args.plan)
        if args.expected_plan_sha256 is not None:
            require(plan_sha == args.expected_plan_sha256, "plan differs from the independently frozen digest")
        receipt, _ = read_json(args.receipt)
        if suffix:
            require(all(p.is_file() and p.suffix.lower() == suffix for p in (args.source, args.candidate)),
                    f"expected saved {suffix} candidate and source")
        source_sha = artifact_digest(args.source) if args.source else None
        candidate_sha = artifact_digest(args.candidate)
        state, remaining = assess(plan, plan_sha, receipt, source_sha, candidate_sha)
        require(not args.require_complete or state == "complete",
                "not complete: " + ", ".join(remaining))
    except (OSError, ValueError, RecursionError) as exc:
        print(f"Delivery rejected: {exc}", file=sys.stderr)
        return 1
    if args.expected_plan_sha256 is None:
        print("Legacy receipt: plan matched locally; no independent scope anchor supplied.", file=sys.stderr)
    print(json.dumps({"state": state, "remaining": remaining,
                      "next_action": receipt.get("next_action")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
