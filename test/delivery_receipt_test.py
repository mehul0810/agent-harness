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

    def invoke_blender(self, *extra, anchor=True):
        self.receipt.write_text(json.dumps(self.record))
        args = ["--expected-plan-sha256", self.anchor] if anchor else []
        wrapper = ("import sys; sys.path.insert(0, sys.argv.pop(1)); "
                   "from delivery_receipt import main; sys.exit(main(suffix='.blend', legacy=True))")
        return subprocess.run([sys.executable, "-I", "-B", "-c", wrapper, str(CLI.parent),
                               "--plan", self.plan, "--candidate", self.asset,
                               "--receipt", self.receipt, *args, *extra],
                              capture_output=True, text=True, timeout=5)

    def blender_candidate(self):
        self.asset = self.root / "candidate.blend"
        self.asset.write_bytes(b"BLENDER candidate bytes")
        sha = digest(self.asset)
        self.record["candidate_sha256"] = sha
        self.record["checks"]["count"]["candidate_sha256"] = sha

    def test_blender_source_free_v2_and_bound_inputs(self):
        self.blender_candidate()
        request = self.v2()
        self.assertEqual(self.invoke_blender("--new-asset", "--request", request, "--require-complete").returncode, 0)
        self.assertNotEqual(self.invoke_blender("--new-asset").returncode, 0)
        source = self.root / "unexpected.blend"
        source.write_bytes(b"unexpected source")
        self.assertIn("different source", self.invoke_blender("--request", request, "--source", source).stderr)
        request.write_bytes(b"changed request")
        self.assertIn("original request", self.invoke_blender("--new-asset", "--request", request).stderr)
        request.write_bytes(b"Create a printable inventory.\n")
        self.asset.write_bytes(b"changed candidate")
        self.assertIn("different candidate", self.invoke_blender("--new-asset", "--request", request).stderr)
        self.blender_candidate()
        self.spec["goal"] = "changed goal"
        self.plan.write_text(json.dumps(self.spec))
        self.record["plan_sha256"] = digest(self.plan)
        self.assertIn("independently frozen digest", self.invoke_blender("--new-asset", "--request", request).stderr)

    def test_blender_new_asset_requires_independent_anchor_for_checkpoint(self):
        self.blender_candidate()
        request = self.v2()
        self.record.update(state="checkpoint", next_action="Inspect candidate")
        self.record["checks"]["count"] = dict(status="unverified", evidence="not yet inspected")
        self.assertEqual(self.invoke_blender("--new-asset", "--request", request).returncode, 0)
        self.assertIn("independently frozen digest", self.invoke_blender("--new-asset", "--request", request, anchor=False).stderr)
        self.spec["source_sha256"] = "a" * 64
        self.plan.write_text(json.dumps(self.spec))
        original_anchor = digest(self.plan)
        self.spec["source_sha256"] = None
        self.plan.write_text(json.dumps(self.spec))
        self.record["plan_sha256"] = digest(self.plan)
        self.anchor = original_anchor
        self.assertIn("independently frozen digest", self.invoke_blender("--new-asset", "--request", request).stderr)
        self.assertIn("independently frozen digest", self.invoke_blender("--new-asset", "--request", request, anchor=False).stderr)

    def test_blender_new_asset_requires_explicit_v2_null_source(self):
        self.blender_candidate()
        request = self.v2()
        for value in ("missing", "hash", "invalid", "v1", "boolean"):
            with self.subTest(value=value):
                self.spec["version"] = 2
                self.spec["source_sha256"] = None
                if value == "missing":
                    del self.spec["source_sha256"]
                elif value == "hash":
                    self.spec["source_sha256"] = "a" * 64
                elif value == "invalid":
                    self.spec["source_sha256"] = []
                elif value == "v1":
                    self.spec["version"] = 1
                else:
                    self.spec["version"] = True
                self.plan.write_text(json.dumps(self.spec))
                self.anchor = self.record["plan_sha256"] = digest(self.plan)
                self.assertIn("new asset requires a v2 plan with a null source",
                              self.invoke_blender("--new-asset", "--request", request).stderr)

    def test_blender_new_asset_flags_are_unambiguous(self):
        self.blender_candidate()
        request = self.v2()
        missing = self.invoke_blender("--request", request)
        self.assertEqual(missing.returncode, 2)
        self.assertIn("the following arguments are required: --source", missing.stderr)
        source = self.root / "source.blend"
        source.write_bytes(b"source")
        both = self.invoke_blender("--new-asset", "--source", source, "--request", request)
        self.assertEqual(both.returncode, 2)
        self.assertIn("not allowed with argument", both.stderr)
        self.assertNotEqual(self.invoke("--new-asset", "--request", request).returncode, 0)

    def test_blender_source_bound_v1_and_v2_and_suffixes(self):
        self.blender_candidate()
        source = self.root / "source.blend"
        source.write_bytes(b"original source")
        for version in (1, 2):
            request = self.v2() if version == 2 else None
            self.spec["source_sha256"] = digest(source)
            self.plan.write_text(json.dumps(self.spec))
            self.anchor = self.record["plan_sha256"] = digest(self.plan)
            extra = ["--request", request] if request else []
            self.assertEqual(self.invoke_blender(*extra, "--source", source).returncode, 0)
            self.assertNotEqual(self.invoke_blender(*extra).returncode, 0)
            wrong = self.root / "source.txt"
            wrong.write_bytes(source.read_bytes())
            self.assertIn("expected saved .blend", self.invoke_blender(*extra, "--source", wrong).stderr)
            source.write_bytes(b"changed source")
            self.assertIn("different source", self.invoke_blender(*extra, "--source", source).stderr)
            source.write_bytes(b"original source")
        self.asset = self.root / "candidate.txt"
        self.asset.write_bytes(b"BLENDER candidate bytes")
        self.assertIn("expected saved .blend", self.invoke_blender("--request", request, "--source", source).stderr)

    def test_blender_legacy_and_incomplete_behavior(self):
        self.blender_candidate()
        self.assertNotEqual(self.invoke_blender(anchor=False).returncode, 0)
        source = self.root / "source.blend"
        source.write_bytes(b"original source")
        self.spec["source_sha256"] = digest(source)
        self.plan.write_text(json.dumps(self.spec))
        self.anchor = self.record["plan_sha256"] = digest(self.plan)
        result = self.invoke_blender("--source", source, anchor=False)
        self.assertEqual(result.returncode, 0)
        self.assertIn("Legacy receipt", result.stderr)
        self.assertNotEqual(self.invoke_blender("--source", source, "--require-complete", anchor=False).returncode, 0)
        request = self.v2()
        self.record.update(state="checkpoint", next_action="Inspect candidate")
        self.record["checks"]["count"] = dict(status="unverified", evidence="not yet inspected")
        self.assertEqual(self.invoke_blender("--new-asset", "--request", request).returncode, 0)
        self.assertIn("not complete", self.invoke_blender("--new-asset", "--request", request, "--require-complete").stderr)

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
