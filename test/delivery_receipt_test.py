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


if __name__ == "__main__":
    unittest.main()
