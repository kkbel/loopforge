#!/usr/bin/env python3
"""Submit and verify a commit-bound formal Loopforge pull-request review."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

DECISION_EVENTS = {
    "approve": ("APPROVE", "APPROVED"),
    "request_changes": ("REQUEST_CHANGES", "CHANGES_REQUESTED"),
    "comment": ("COMMENT", "COMMENTED"),
}
SUBMITTED_STATES = {"APPROVED", "CHANGES_REQUESTED", "COMMENTED"}


def run_gh(*args: str) -> str:
    command = ["gh", *args]
    try:
        completed = subprocess.run(
            command,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="strict",
            timeout=45,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("GitHub CLI (gh) is required") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"{' '.join(command)} timed out after 45 seconds") from exc
    except UnicodeError as exc:
        raise RuntimeError(f"{' '.join(command)} returned non-UTF-8 output: {exc}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()[:1000]
        raise RuntimeError(f"{' '.join(command)} failed: {detail}") from exc
    return completed.stdout


def gh_json(*args: str) -> Any:
    raw = run_gh(*args)
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"gh returned invalid JSON for {' '.join(args)}: {exc}") from exc


def review_marker(policy_version: str, head_sha: str, base_sha: str) -> str:
    return f"<!-- loopforge-pr-reviewer policy={policy_version} head={head_sha} base={base_sha} -->"


def flatten_pages(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    pages = value if value and all(isinstance(page, list) for page in value) else [value]
    return [item for page in pages for item in page if isinstance(item, dict)]


def list_reviews(repo: str, number: int) -> list[dict[str, Any]]:
    return flatten_pages(
        gh_json(
            "api",
            "--paginate",
            "--slurp",
            f"repos/{repo}/pulls/{number}/reviews?per_page=100",
        )
    )


def pr_metadata(repo: str, number: int) -> dict[str, Any]:
    value = gh_json(
        "pr",
        "view",
        str(number),
        "--repo",
        repo,
        "--json",
        "state,mergedAt,headRefOid,baseRefOid,author",
    )
    if not isinstance(value, dict):
        raise RuntimeError("GitHub returned invalid pull-request metadata")
    return value


def authenticated_login(expected_login: str | None = None) -> str:
    login = run_gh("api", "user", "--jq", ".login").strip()
    if not login:
        raise RuntimeError("GitHub CLI returned an empty authenticated login")
    if expected_login is not None and login != expected_login:
        raise RuntimeError(f"review account mismatch: expected {expected_login}, got {login}")
    return login


def verify_preconditions(
    repo: str,
    number: int,
    reviewer: str,
    head_sha: str,
    base_sha: str,
) -> dict[str, Any]:
    if not reviewer:
        raise RuntimeError("reviewer identity is required")
    if repo != "kkbel/loopforge":
        raise RuntimeError(f"unexpected repository: {repo}")
    metadata = pr_metadata(repo, number)
    if metadata.get("state") != "OPEN" or metadata.get("mergedAt") is not None:
        raise RuntimeError("pull request is not open and unmerged")
    if metadata.get("headRefOid") != head_sha:
        raise RuntimeError(
            f"head changed before submission: expected {head_sha}, got {metadata.get('headRefOid')}"
        )
    if metadata.get("baseRefOid") != base_sha:
        raise RuntimeError(
            f"base changed before submission: expected {base_sha}, got {metadata.get('baseRefOid')}"
        )
    if ((metadata.get("author") or {}).get("login")) == reviewer:
        raise RuntimeError("the reviewer cannot review their own pull request")
    return metadata


def submit_review(
    repo: str,
    number: int,
    decision: str,
    head_sha: str,
    base_sha: str,
    body_file: str | Path,
    expected_login: str | None = None,
    pending_review_id: int | None = None,
) -> dict[str, Any]:
    if decision not in DECISION_EVENTS:
        raise RuntimeError(f"unsupported decision: {decision}")
    body = Path(body_file).read_text(encoding="utf-8")
    marker = review_marker("0.1.0", head_sha, base_sha)
    if not body.startswith(marker):
        raise RuntimeError("review body must start with the exact Loopforge idempotency marker")

    reviewer = authenticated_login(expected_login)
    verify_preconditions(repo, number, reviewer, head_sha, base_sha)
    reviews = list_reviews(repo, number)
    pending_reviews: list[dict[str, Any]] = []
    for review in reviews:
        if (
            review.get("user", {}).get("login") == reviewer
            and review.get("commit_id") == head_sha
            and marker in (review.get("body") or "")
            and review.get("state") in SUBMITTED_STATES
        ):
            raise RuntimeError(f"formal review already exists: {review.get('id')}")
        if (
            review.get("user", {}).get("login") == reviewer
            and review.get("commit_id") == head_sha
            and marker in (review.get("body") or "")
            and review.get("state") == "PENDING"
            and isinstance(review.get("id"), int)
        ):
            pending_reviews.append(review)

    event, expected_state = DECISION_EVENTS[decision]
    if pending_review_id is not None:
        selected_pending = next(
            (review for review in pending_reviews if review.get("id") == pending_review_id),
            None,
        )
        if selected_pending is None:
            raise RuntimeError(
                f"pending review {pending_review_id} does not match reviewer, head, base, and policy marker"
            )
    elif len(pending_reviews) > 1:
        ids = [review["id"] for review in pending_reviews]
        raise RuntimeError(
            f"multiple matching PENDING reviews exist ({ids}); pass --pending-review-id explicitly"
        )
    else:
        selected_pending = pending_reviews[0] if pending_reviews else None

    if selected_pending is not None:
        if (selected_pending.get("body") or "") != body:
            raise RuntimeError(
                f"pending review {selected_pending['id']} body differs from body-file; refusing to submit stale content"
            )
        response = gh_json(
            "api",
            "--method",
            "POST",
            f"repos/{repo}/pulls/{number}/reviews/{selected_pending['id']}/events",
            "--raw-field",
            f"event={event}",
        )
        reused_pending = True
    else:
        response = gh_json(
            "api",
            "--method",
            "POST",
            f"repos/{repo}/pulls/{number}/reviews",
            "--raw-field",
            f"commit_id={head_sha}",
            "--raw-field",
            f"event={event}",
            "--raw-field",
            f"body={body}",
        )
        reused_pending = False
    if not isinstance(response, dict):
        raise RuntimeError("GitHub returned an invalid review response")
    review_id = response.get("id")
    response_user = (response.get("user") or {}).get("login")
    response_body = response.get("body") or ""
    response_state = response.get("state")
    response_commit = response.get("commit_id")
    if not isinstance(review_id, int):
        raise RuntimeError("GitHub review response has no review id")
    if response_user != reviewer:
        raise RuntimeError(f"review author mismatch in response: {response_user}")
    if response_commit != head_sha:
        raise RuntimeError(
            f"GitHub attached review {review_id} to {response_commit}, expected {head_sha}"
        )
    if marker not in response_body:
        raise RuntimeError(f"GitHub review {review_id} lost the idempotency marker")
    if response_state != expected_state:
        raise RuntimeError(
            f"GitHub returned state {response_state}, expected {expected_state} for {decision}"
        )

    current = pr_metadata(repo, number)
    current_head = current.get("headRefOid")
    stale_head = current_head != head_sha
    result = {
        "review_id": review_id,
        "review_url": f"https://github.com/{repo}/pull/{number}#pullrequestreview-{review_id}",
        "reviewer": response_user,
        "state": response_state,
        "commit_id": response_commit,
        "reviewed_head": head_sha,
        "current_head": current_head,
        "stale_head": stale_head,
        "reused_pending": reused_pending,
    }
    if stale_head:
        result["message"] = "The PR changed while the review was being submitted; do not merge and requeue the new head."
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default="kkbel/loopforge")
    parser.add_argument("--number", type=int, required=True)
    parser.add_argument("--decision", choices=sorted(DECISION_EVENTS), required=True)
    parser.add_argument("--head-sha", required=True)
    parser.add_argument("--base-sha", required=True)
    parser.add_argument("--body-file", required=True)
    parser.add_argument(
        "--reviewer",
        default=None,
        help="optional expected GitHub login; defaults to the currently authenticated gh account",
    )
    parser.add_argument(
        "--pending-review-id",
        type=int,
        default=None,
        help="select a matching PENDING review to submit instead of creating a new review",
    )
    args = parser.parse_args(argv)
    try:
        result = submit_review(
            args.repo,
            args.number,
            args.decision,
            args.head_sha,
            args.base_sha,
            args.body_file,
            args.reviewer,
            args.pending_review_id,
        )
    except (OSError, RuntimeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 3 if result.get("stale_head") else 0


if __name__ == "__main__":
    raise SystemExit(main())
