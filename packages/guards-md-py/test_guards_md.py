"""Conformance test suite for the zero-dependency Python GUARDS.md 1.0 reference implementation."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any, Dict, List

import guards_md


REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURES_PATH = REPO_ROOT / "conformance" / "guards-md-v1" / "fixtures.json"
ROOT_GUARDS_PATH = REPO_ROOT / "GUARDS.md"


def _split_chunks(text: str, mode: str) -> List[str]:
    if mode == "1-byte":
        return [text[i : i + 1] for i in range(len(text))]
    if mode == "3-byte":
        return [text[i : i + 3] for i in range(0, len(text), 3)]
    state = 1337
    out: List[str] = []
    i = 0
    while i < len(text):
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        step = 1 + (state % 7)
        out.append(text[i : i + step])
        i += step
    return out


class GuardsMdConformanceTest(unittest.TestCase):
    fixtures: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        cls.fixtures = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))

    def _assert_subset(self, actual: Any, expected: Any, context: str) -> None:
        if isinstance(expected, dict):
            self.assertIsInstance(actual, dict, context)
            if context.endswith(".vaultAllowTools"):
                self.assertEqual(actual, expected, context)
                return
            for k, v in expected.items():
                self.assertIn(k, actual, f"{context}: missing key {k}")
                self._assert_subset(actual[k], v, f"{context}.{k}")
        else:
            self.assertEqual(actual, expected, context)

    def test_root_guards_md_parses(self) -> None:
        raw = ROOT_GUARDS_PATH.read_text(encoding="utf-8")
        policy = guards_md.parse_guards_policy(raw)
        self.assertEqual(policy["guardsSpec"], "1.0")
        self.assertEqual(policy["mode"], "enforce")
        self.assertEqual(policy["boundaries"]["toolCall"], "block_secrets")
        self.assertIn("**/.env", policy["piiRedaction"]["denyPaths"])

    def test_parse_valid_fixtures(self) -> None:
        for case in self.fixtures["parseValid"]:
            with self.subTest(case=case["id"]):
                parsed = guards_md.parse_guards_policy(case["markdown"])
                self._assert_subset(parsed, case["expected"], case["id"])

    def test_parse_invalid_fixtures(self) -> None:
        for case in self.fixtures["parseInvalid"]:
            with self.subTest(case=case["id"]):
                with self.assertRaises(guards_md.GuardsPolicyParseError):
                    guards_md.parse_guards_policy(case["markdown"])
                safe = guards_md.parse_guards_policy_safe(case["markdown"])
                self.assertFalse(safe["ok"])
                self.assertEqual(safe["policy"]["mode"], "enforce")

    def test_merge_monotonic_fixtures(self) -> None:
        for case in self.fixtures["mergeMonotonic"]:
            with self.subTest(case=case["id"]):
                parent = guards_md.parse_guards_policy(case["parentMarkdown"])
                child = guards_md.parse_guards_policy(case["childMarkdown"])
                merged = guards_md.merge_guards_policies(parent, child)
                if "expected" in case:
                    self._assert_subset(merged, case["expected"], case["id"])
                if "expectedContainsCategories" in case:
                    cats = merged["piiRedaction"].get("categories", [])
                    for expected_cat in case["expectedContainsCategories"]:
                        self.assertIn(expected_cat, cats, case["id"])

    def test_deny_path_fixtures(self) -> None:
        for case in self.fixtures["denyPathCases"]:
            with self.subTest(path=case["path"]):
                self.assertEqual(
                    guards_md.match_deny_path(case["path"], case["patterns"]),
                    case["denied"],
                )

    def test_streaming_partition_equivalence_fixtures(self) -> None:
        for case in self.fixtures["streamingVectors"]:
            payload = "".join(case["payloadParts"])
            expected = case["expected"]
            with self.subTest(case=case["id"]):
                self.assertEqual(guards_md.redact_one_pass(payload), expected)
                for mode in ("1-byte", "3-byte", "random"):
                    streamed = "".join(guards_md.guard_stream(_split_chunks(payload, mode)))
                    self.assertEqual(streamed, expected, f"{case['id']} failed on {mode}")

    def test_convert_guardrails_md_fixtures(self) -> None:
        for case in self.fixtures["convertGuardrailsCases"]:
            with self.subTest(case=case["id"]):
                converted = guards_md.convert_guardrails_md(case["sourceMarkdown"])
                parsed = guards_md.parse_guards_policy(converted)
                self.assertEqual(parsed["mode"], case["expectedMode"])
                self.assertIn(case["expectedBodyContains"], converted)
                for pat in case.get("expectedDenyPathsContain", []):
                    self.assertIn(pat, parsed["piiRedaction"]["denyPaths"])


if __name__ == "__main__":
    unittest.main()
