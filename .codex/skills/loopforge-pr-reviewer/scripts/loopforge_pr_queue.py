#!/usr/bin/env python3
"""List open Loopforge PRs that lack a formal review from the Codex reviewer."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from typing import Any, Iterable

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
        detail = (exc.stderr or exc.stdout or "").strip()[:500]
        raise RuntimeError(f"{' '.join(command)} failed: {detail}") from exc
    return completed.stdout


def gh_json(*args: str) -> Any:
    raw = run_gh(*args)
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"gh returned invalid JSON for {' '.join(args)}: {exc}") from exc


def flatten_pages(value: Any) -> list[dict[str, Any]]:
    """Flatten gh api --paginate --slurp output while tolerating one-page data."""
    if not isinstance(value, list):
        return []
    if value and all(isinstance(page, list) for page in value):
        pages = value
    else:
        pages = [value]
    return [item for page in pages for item in page if isinstance(item, dict)]


def list_reviews(repo: str, number: int) -> list[dict[str, Any]]:
    value = gh_json(
        "api",
        "--paginate",
        "--slurp",
        f"repos/{repo}/pulls/{number}/reviews?per_page=100",
    )
    return flatten_pages(value)


def list_open_prs(repo: str) -> list[dict[str, Any]]:
    value = gh_json(
        "api",
        "--paginate",
        "--slurp",
        f"repos/{repo}/pulls?state=open&sort=updated&direction=desc&per_page=100",
    )
    return flatten_pages(value)


def review_marker(policy_version: str, head_sha: str, base_sha: str) -> str:
    return f"<!-- loopforge-pr-reviewer policy={policy_version} head={head_sha} base={base_sha} -->"


def matching_reviews(
    reviews: Iterable[dict[str, Any]],
    login: str,
    policy_version: str,
    head_sha: str,
    base_sha: str,
) -> list[dict[str, Any]]:
    marker = review_marker(policy_version, head_sha, base_sha)
    return [
        review
        for review in reviews
        if (review.get("user") or {}).get("login") == login
        and review.get("commit_id") == head_sha
        and marker in (review.get("body") or "")
    ]


def already_formally_reviewed(
    reviews: list[dict[str, Any]],
    login: str,
    policy_version: str,
    head_sha: str,
    base_sha: str,
) -> bool:
    return any(review.get("state") in SUBMITTED_STATES for review in matching_reviews(
        reviews, login, policy_version, head_sha, base_sha
    ))


def pending_review_ids(
    reviews: list[dict[str, Any]],
    login: str,
    policy_version: str,
    head_sha: str,
    base_sha: str,
) -> list[int]:
    ids: list[int] = []
    for review in matching_reviews(reviews, login, policy_version, head_sha, base_sha):
        if review.get("state") == "PENDING" and isinstance(review.get("id"), int):
            ids.append(review["id"])
    return ids


def normalise_pr(pr: dict[str, Any]) -> dict[str, Any] | None:
    number = pr.get("number")
    head = pr.get("head") or {}
    base = pr.get("base") or {}
    head_sha = head.get("sha")
    base_sha = base.get("sha")
    if not isinstance(number, int) or not isinstance(head_sha, str) or not isinstance(base_sha, str):
        return None
    return {
        "number": number,
        "title": pr.get("title", ""),
        "head_sha": head_sha,
        "base_sha": base_sha,
        "updated_at": pr.get("updated_at"),
        "url": pr.get("html_url"),
        "is_draft": pr.get("draft", False),
        "author": ((pr.get("user") or {}).get("login")),
    }


def collect_candidates(
    prs: Iterable[dict[str, Any]],
    login: str,
    policy_version: str,
    max_prs: int,
    repo: str = "kkbel/loopforge",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    candidates: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    for raw_pr in prs:
        pr = normalise_pr(raw_pr)
        if pr is None or pr["author"] == login:
            continue
        reviews = list_reviews(repo, pr["number"])
        pending_ids = pending_review_ids(
            reviews, login, policy_version, pr["head_sha"], pr["base_sha"]
        )
        if pending_ids:
            pending.append(
                {
                    "number": pr["number"],
                    "review_ids": pending_ids,
                    "message": "A matching review is still PENDING; continue or submit it before treating this PR as reviewed.",
                }
            )
        if already_formally_reviewed(
            reviews, login, policy_version, pr["head_sha"], pr["base_sha"]
        ):
            continue
        candidate = dict(pr)
        if pending_ids:
            candidate["pending_review_ids"] = pending_ids
        candidates.append(candidate)
        if len(candidates) >= max_prs:
            break
    return candidates, pending



def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default="kkbel/loopforge")
    parser.add_argument("--policy-version", default="0.1.0")
    parser.add_argument("--max-prs", type=int, default=10)
    args = parser.parse_args()
    if args.repo != "kkbel/loopforge":
        print(json.dumps({"repository": args.repo, "reviewer": None, "candidates": []}))
        return 0
    if args.max_prs < 1:
        parser.error("--max-prs must be at least 1")

    try:
        login = run_gh("api", "user", "--jq", ".login").strip()
        prs = list_open_prs(args.repo)
        candidates, pending = collect_candidates(
            prs, login, args.policy_version, args.max_prs, args.repo
        )
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {
                "repository": args.repo,
                "reviewer": login,
                "policy_version": args.policy_version,
                "candidates": candidates,
                "pending_reviews": pending,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
