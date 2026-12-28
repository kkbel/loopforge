from __future__ import annotations

import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SKILL_ROOT = Path(__file__).parents[1]
SCRIPTS = SKILL_ROOT / "scripts"


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


queue = load_module("loopforge_pr_queue", SCRIPTS / "loopforge_pr_queue.py")
submit = load_module("submit_loopforge_review", SCRIPTS / "submit_loopforge_review.py")


class QueueTests(unittest.TestCase):
    def test_run_gh_decodes_utf8_and_reports_decode_failure(self):
        completed = subprocess.CompletedProcess(
            ["gh"], 0, stdout='{"title":"修复"}', stderr=""
        )
        with patch.object(queue.subprocess, "run", return_value=completed) as run:
            self.assertIn("修复", queue.run_gh("api"))
        self.assertEqual(run.call_args.kwargs["encoding"], "utf-8")
        self.assertEqual(run.call_args.kwargs["errors"], "strict")

        decode_error = UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        with patch.object(queue.subprocess, "run", side_effect=decode_error):
            with self.assertRaisesRegex(RuntimeError, "non-UTF-8"):
                queue.run_gh("api")

    def test_run_gh_reports_timeout(self):
        timeout = subprocess.TimeoutExpired(["gh", "api"], 45)
        with patch.object(queue.subprocess, "run", side_effect=timeout):
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                queue.run_gh("api")

    def test_reviews_are_paginated_past_first_page(self):
        target = {"id": 101, "state": "APPROVED"}
        with patch.object(queue, "gh_json", return_value=[[{"id": i} for i in range(100)], [target]]):
            reviews = queue.list_reviews("kkbel/loopforge", 5)
        self.assertEqual(len(reviews), 101)
        self.assertEqual(reviews[-1]["id"], 101)

    def test_pending_and_dismissed_reviews_are_not_treated_as_submitted(self):
        marker = queue.review_marker("0.1.0", "head", "base")
        reviews = [
            {"id": 10, "state": "PENDING", "commit_id": "head", "user": {"login": "kkbel"}, "body": marker},
            {"id": 11, "state": "DISMISSED", "commit_id": "head", "user": {"login": "kkbel"}, "body": marker},
        ]
        self.assertFalse(queue.already_formally_reviewed(reviews, "kkbel", "0.1.0", "head", "base"))
        self.assertEqual(queue.pending_review_ids(reviews, "kkbel", "0.1.0", "head", "base"), [10])

        reviews[1]["state"] = "APPROVED"
        self.assertTrue(queue.already_formally_reviewed(reviews, "kkbel", "0.1.0", "head", "base"))

    def test_candidate_scan_continues_beyond_first_fifty(self):
        prs = []
        for number in range(1, 52):
            author = "kkbel" if number <= 50 else "ericocmain"
            prs.append(
                {
                    "number": number,
                    "title": f"PR {number}",
                    "head": {"sha": f"head-{number}"},
                    "base": {"sha": "base"},
                    "user": {"login": author},
                    "html_url": f"https://github.com/kkbel/loopforge/pull/{number}",
                }
            )
        with patch.object(queue, "list_reviews", return_value=[]) as reviews:
            candidates, pending = queue.collect_candidates(prs, "kkbel", "0.1.0", 1)
        self.assertEqual([item["number"] for item in candidates], [51])
        self.assertEqual(pending, [])
        self.assertEqual(reviews.call_count, 1)


class SubmissionTests(unittest.TestCase):
    def test_review_is_bound_to_exact_sha_and_race_is_reported(self):
        head = "a" * 40
        base = "b" * 40
        marker = submit.review_marker("0.1.0", head, base)
        body_file = _body_file(marker)
        response = {
            "id": 99,
            "user": {"login": "kkbel"},
            "commit_id": head,
            "state": "APPROVED",
            "body": marker + "\nreview",
        }
        current = {
            "state": "OPEN",
            "mergedAt": None,
            "headRefOid": "c" * 40,
            "baseRefOid": base,
            "author": {"login": "ericocmain"},
        }
        try:
            with patch.object(submit, "authenticated_login", return_value="kkbel"), patch.object(submit, "verify_preconditions"), patch.object(submit, "list_reviews", return_value=[]), patch.object(
                submit, "gh_json", return_value=response
            ) as gh_json, patch.object(submit, "pr_metadata", return_value=current):
                result = submit.submit_review(
                    "kkbel/loopforge", 5, "approve", head, base, body_file
                )
        finally:
            Path(body_file).unlink(missing_ok=True)
        self.assertTrue(result["stale_head"])
        self.assertEqual(result["reviewed_head"], head)
        self.assertEqual(result["current_head"], "c" * 40)
        args = gh_json.call_args.args
        self.assertIn(f"commit_id={head}", args)
        self.assertIn("event=APPROVE", args)

    def test_matching_pending_review_is_submitted_instead_of_duplicated(self):
        head = "a" * 40
        base = "b" * 40
        marker = submit.review_marker("0.1.0", head, base)
        body_file = _body_file(marker)
        pending = {
            "id": 7,
            "user": {"login": "kkbel"},
            "commit_id": head,
            "state": "PENDING",
            "body": marker + "\nbody\n",
        }
        response = {**pending, "state": "APPROVED"}
        current = {
            "state": "OPEN",
            "mergedAt": None,
            "headRefOid": head,
            "baseRefOid": base,
            "author": {"login": "ericocmain"},
        }
        try:
            with patch.object(submit, "authenticated_login", return_value="kkbel"), patch.object(
                submit, "verify_preconditions"
            ), patch.object(submit, "list_reviews", return_value=[pending]), patch.object(
                submit, "gh_json", side_effect=[response]
            ) as gh_json, patch.object(submit, "pr_metadata", return_value=current):
                result = submit.submit_review(
                    "kkbel/loopforge", 5, "approve", head, base, body_file
                )
        finally:
            Path(body_file).unlink(missing_ok=True)

        self.assertTrue(result["reused_pending"])
        self.assertEqual(result["review_id"], 7)
        args = gh_json.call_args.args
        self.assertIn("repos/kkbel/loopforge/pulls/5/reviews/7/events", args)
        self.assertNotIn("commit_id=" + head, args)

    def test_pending_review_body_mismatch_fails_before_posting(self):
        head = "a" * 40
        base = "b" * 40
        marker = submit.review_marker("0.1.0", head, base)
        body_file = _body_file(marker)
        pending = {
            "id": 7,
            "user": {"login": "kkbel"},
            "commit_id": head,
            "state": "PENDING",
            "body": marker + "\nold body\n",
        }
        try:
            with patch.object(submit, "authenticated_login", return_value="kkbel"), patch.object(
                submit, "verify_preconditions"
            ), patch.object(submit, "list_reviews", return_value=[pending]), patch.object(
                submit, "gh_json"
            ) as gh_json:
                with self.assertRaisesRegex(RuntimeError, "body differs"):
                    submit.submit_review(
                        "kkbel/loopforge", 5, "approve", head, base, body_file
                    )
        finally:
            Path(body_file).unlink(missing_ok=True)
        gh_json.assert_not_called()

    def test_multiple_pending_reviews_require_explicit_id(self):
        head = "a" * 40
        base = "b" * 40
        marker = submit.review_marker("0.1.0", head, base)
        body_file = _body_file(marker)
        pending = [
            {
                "id": review_id,
                "user": {"login": "kkbel"},
                "commit_id": head,
                "state": "PENDING",
                "body": marker + "\nbody\n",
            }
            for review_id in (7, 8)
        ]
        try:
            with patch.object(submit, "authenticated_login", return_value="kkbel"), patch.object(
                submit, "verify_preconditions"
            ), patch.object(submit, "list_reviews", return_value=pending):
                with self.assertRaisesRegex(RuntimeError, "--pending-review-id"):
                    submit.submit_review(
                        "kkbel/loopforge", 5, "approve", head, base, body_file
                    )
        finally:
            Path(body_file).unlink(missing_ok=True)

    def test_default_reviewer_comes_from_authenticated_gh_account(self):
        head = "a" * 40
        base = "b" * 40
        current = {
            "state": "OPEN",
            "mergedAt": None,
            "headRefOid": head,
            "baseRefOid": base,
            "author": {"login": "ericocmain"},
        }
        with patch.object(submit, "run_gh", return_value="kkbel\n"), patch.object(
            submit, "pr_metadata", return_value=current
        ):
            metadata = submit.verify_preconditions("kkbel/loopforge", 5, submit.authenticated_login(), head, base)
        self.assertEqual(metadata["author"]["login"], "ericocmain")

    def test_explicit_reviewer_must_match_authenticated_account(self):
        with patch.object(submit, "run_gh", return_value="kkbel\n"):
            with self.assertRaisesRegex(RuntimeError, "review account mismatch"):
                submit.authenticated_login("ericocmain")

    def test_authenticated_reviewer_cannot_review_own_pull_request(self):
        head = "a" * 40
        base = "b" * 40
        current = {
            "state": "OPEN",
            "mergedAt": None,
            "headRefOid": head,
            "baseRefOid": base,
            "author": {"login": "kkbel"},
        }
        with patch.object(submit, "pr_metadata", return_value=current):
            with self.assertRaisesRegex(RuntimeError, "cannot review their own"):
                submit.verify_preconditions("kkbel/loopforge", 5, "kkbel", head, base)

    def test_precondition_rejects_head_changed_before_submission(self):
        head = "a" * 40
        base = "b" * 40
        current = {
            "state": "OPEN",
            "mergedAt": None,
            "headRefOid": "c" * 40,
            "baseRefOid": base,
            "author": {"login": "kkbel"},
        }
        with patch.object(submit, "run_gh", return_value="kkbel\n"), patch.object(
            submit, "pr_metadata", return_value=current
        ):
            with self.assertRaisesRegex(RuntimeError, "head changed"):
                submit.verify_preconditions("kkbel/loopforge", 5, "kkbel", head, base)


def _body_file(marker: str) -> str:
    handle = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", suffix="-loopforge-review.md", delete=False
    )
    try:
        handle.write(marker + "\nbody\n")
    finally:
        handle.close()
    return handle.name


if __name__ == "__main__":
    unittest.main()
