"""Exercise the shipped standalone CLI with an unrelated artifact type."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / "portable/delivery_receipt.py"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Delivery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan, self.asset, self.receipt = (self.root / p for p in ("plan", "report.csv", "receipt"))
        self.asset.write_text("name,qty\napple,1\n")
        self.spec = dict(version=1, goal="printable inventory", baseline="no report",
                         reference="approved count", approach="generate csv", source_sha256=None,
                         required={"count": "read the second row"})
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = digest(self.plan)
        sha = digest(self.asset)
        self.record = dict(version=1, plan_sha256=self.anchor, candidate_sha256=sha,
                           state="complete", checks={"count": dict(status="pass",
                           evidence="second row: apple,1", candidate_sha256=sha)})

    def invoke(self, *extra, anchor=True):
        self.receipt.write_text(json.dumps(self.record))
        args = ["--expected-plan-sha256", self.anchor] if anchor else []
        return subprocess.run([sys.executable, "-I", "-B", CLI, "--plan", self.plan,
                               "--candidate", self.asset, "--receipt", self.receipt, *args, *extra],
                              capture_output=True, text=True, timeout=5)

    def test_new_document_file(self):
        self.assertEqual(self.invoke("--require-complete").returncode, 0)
        self.assertNotEqual(self.invoke(anchor=False).returncode, 0)

    def test_joint_rewrite_does_not_move_anchor(self):
        self.spec["required"]["count"] = "can open file"
        self.plan.write_text(json.dumps(self.spec))
        self.record["plan_sha256"] = digest(self.plan)
        self.assertIn("independently frozen digest", self.invoke("--require-complete").stderr)

    def test_unresolved_action_not_delivery(self):
        self.record.update(state="checkpoint", next_action="Open the second row.")
        self.record["checks"]["count"] = dict(status="unverified", evidence="not opened")
        self.assertEqual(self.invoke().returncode, 0)
        self.assertNotEqual(self.invoke("--require-complete").returncode, 0)

    def test_candidate_changed(self):
        self.asset.write_text("name,qty\napple,2\n")
        self.assertIn("different candidate", self.invoke().stderr)

    def test_v1_malformed_input_diagnostics_remain_stable(self):
        self.plan.write_text("[]")
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        self.assertIn("plan must be an object", self.invoke().stderr)
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = digest(self.plan)
        self.record = []
        self.assertIn("receipt must be an object", self.invoke().stderr)

    def test_source_cannot_be_dropped_or_replaced(self):
        original = self.root / "source.csv"
        original.write_text("original")
        self.spec["source_sha256"] = digest(original)
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        self.assertEqual(self.invoke("--source", original).returncode, 0)
        self.assertNotEqual(self.invoke().returncode, 0)
        original.write_text("replacement")
        self.assertNotEqual(self.invoke("--source", original).returncode, 0)

    def v2(self):
        request = self.root / "request.txt"
        request.write_bytes(b"Create a printable inventory.\n")
        self.spec = dict(version=2, goal="printable inventory", baseline="no report",
                         reference="approved count", source_sha256=None,
                         request_sha256=digest(request),
                         requirements={"inventory": {"category": "explicit", "text": "Create inventory"},
                                       "printable": {"category": "inferred", "text": "Readable print output"}},
                         acceptance={"count": {"description": "Read the second row",
                                                 "requirements": ["inventory", "printable"]}})
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        self.record.update(version=2, strategy="generate csv")
        return request

    def test_v2_unrelated_domain_and_revised_strategy(self):
        request = self.v2()
        self.assertEqual(self.invoke("--request", request, "--require-complete").returncode, 0)
        self.record["strategy"] = "correct the CSV by hand"
        self.assertEqual(self.invoke("--request", request, "--require-complete").returncode, 0)

    def test_v2_request_anchor_and_candidate_are_required(self):
        request = self.v2()
        self.assertNotEqual(self.invoke().returncode, 0)
        request.write_bytes(b"Create a printable inventory.")
        self.assertIn("original request", self.invoke("--request", request).stderr)
        request.write_bytes(b"Create a printable inventory.\n")
        self.asset.write_text("name,qty\napple,2\n")
        self.assertIn("different candidate", self.invoke("--request", request).stderr)

    def test_v2_cannot_rewrite_acceptance_or_drop_required_checks(self):
        request = self.v2()
        self.spec["acceptance"]["count"]["description"] = "Only check file exists"
        self.plan.write_text(json.dumps(self.spec))
        self.record["plan_sha256"] = digest(self.plan)
        self.assertIn("independently frozen digest", self.invoke("--request", request).stderr)

    def test_v2_rejects_bad_requirement_or_unknown_reference(self):
        request = self.v2()
        for broken in ("category", "reference"):
            if broken == "category":
                self.spec["requirements"]["inventory"]["category"] = []
            else:
                self.spec["requirements"]["inventory"]["category"] = "explicit"
                self.spec["acceptance"]["count"]["requirements"] = ["missing"]
            self.plan.write_text(json.dumps(self.spec))
            self.anchor = self.record["plan_sha256"] = digest(self.plan)
            self.assertNotEqual(self.invoke("--request", request).returncode, 0)

    def test_v2_does_not_omit_a_required_requirement(self):
        request = self.v2()
        self.spec["acceptance"]["count"]["requirements"] = ["inventory"]
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        self.assertIn("every non-optional requirement", self.invoke("--request", request).stderr)

    def test_v2_refuses_legacy_or_unknown_plan_fields(self):
        request = self.v2()
        for field in ("required", "approach", "unknown"):
            self.spec[field] = "ambiguous"
            self.plan.write_text(json.dumps(self.spec))
            self.anchor = self.record["plan_sha256"] = digest(self.plan)
            self.assertIn("unsupported fields", self.invoke("--request", request).stderr)
            del self.spec[field]

    def test_v2_repair_source_bound_and_required(self):
        request = self.v2()
        source = self.root / "source.csv"
        source.write_bytes(b"name,qty\napple,0\n")
        self.spec["source_sha256"] = digest(source)
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        self.assertEqual(self.invoke("--request", request, "--source", source).returncode, 0)
        self.assertNotEqual(self.invoke("--request", request).returncode, 0)
        source.write_bytes(b"name,qty\napple,2\n")
        self.assertIn("different source", self.invoke("--request", request, "--source", source).stderr)

    def test_v2_rejects_wrong_receipt_version_and_stale_check(self):
        request = self.v2()
        self.record["version"] = 1
        self.assertIn("unsupported receipt version", self.invoke("--request", request).stderr)
        self.record["version"] = 2
        self.record["checks"]["count"]["candidate_sha256"] = "a" * 64
        self.assertIn("proof belongs to another candidate", self.invoke("--request", request).stderr)

    def test_v2_checkpoint_and_blocked_require_remaining_work(self):
        request = self.v2()
        self.record.update(state="checkpoint", next_action="Verify the second row")
        self.record["checks"]["count"] = dict(status="unverified", evidence="not yet read")
        self.assertEqual(self.invoke("--request", request).returncode, 0)
        self.assertNotEqual(self.invoke("--request", request, "--require-complete").returncode, 0)
        self.record.update(state="blocked", blocker=dict(reason="source unavailable", attempted="searched",
                                                           resume_when="source restored"))
        self.assertEqual(self.invoke("--request", request).returncode, 0)
        self.record["blocker"].pop("attempted")
        self.assertIn("blocked receipt needs", self.invoke("--request", request).stderr)


if __name__ == "__main__":
    unittest.main()
