#!/usr/bin/env python3
"""List open Loopforge PRs that lack a formal review from the Codex reviewer."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from typing import Any


def run_gh(*args: str) -> str:
    command = ["gh", *args]
    try:
        completed = subprocess.run(
            command,
            check=True,
            capture_output=True,
            text=True,
            timeout=45,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("GitHub CLI (gh) is required") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()[:500]
        raise RuntimeError(f"{' '.join(command)} failed: {detail}") from exc
    return completed.stdout


def gh_json(*args: str) -> Any:
    raw = run_gh(*args)
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"gh returned invalid JSON for {' '.join(args)}") from exc


def list_reviews(repo: str, number: int) -> list[dict[str, Any]]:
    value = gh_json(
        "api",
        f"repos/{repo}/pulls/{number}/reviews?per_page=100",
    )
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, dict)]


def already_formally_reviewed(
    reviews: list[dict[str, Any]],
    login: str,
    policy_version: str,
    head_sha: str,
    base_sha: str,
) -> bool:
    marker = f"<!-- loopforge-pr-reviewer policy={policy_version} head={head_sha} base={base_sha} -->"
    for review in reviews:
        user = review.get("user") or {}
        if (
            user.get("login") == login
            and review.get("commit_id") == head_sha
            and marker in (review.get("body") or "")
        ):
            return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default="kkbel/loopforge")
    parser.add_argument("--policy-version", default="0.1.0")
    parser.add_argument("--max-prs", type=int, default=10)
    args = parser.parse_args()

    try:
        login = run_gh("api", "user", "--jq", ".login").strip()
        prs = gh_json(
            "pr",
            "list",
            "--repo",
            args.repo,
            "--state",
            "open",
            "--limit",
            str(max(args.max_prs, 1) * 5),
            "--json",
            "number,title,headRefOid,baseRefOid,updatedAt,url,isDraft,author",
        )
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if not isinstance(prs, list):
        print(json.dumps({"repository": args.repo, "reviewer": login, "candidates": []}))
        return 0

    candidates: list[dict[str, Any]] = []
    for pr in prs:
        if not isinstance(pr, dict):
            continue
        number = pr.get("number")
        head_sha = pr.get("headRefOid")
        base_sha = pr.get("baseRefOid")
        if not isinstance(number, int) or not isinstance(head_sha, str) or not isinstance(base_sha, str):
            continue
        # GitHub does not allow an author to approve their own pull request.
        # Skip self-authored PRs so the event-driven queue does not retry them.
        if ((pr.get("author") or {}).get("login")) == login:
            continue
        try:
            reviews = list_reviews(args.repo, number)
        except RuntimeError as exc:
            print(f"WARNING: could not inspect formal reviews for PR #{number}: {exc}", file=sys.stderr)
            continue
        if already_formally_reviewed(reviews, login, args.policy_version, head_sha, base_sha):
            continue
        candidates.append(
            {
                "number": number,
                "title": pr.get("title", ""),
                "head_sha": head_sha,
                "base_sha": base_sha,
                "updated_at": pr.get("updatedAt"),
                "url": pr.get("url"),
                "is_draft": pr.get("isDraft", False),
                "author": ((pr.get("author") or {}).get("login")),
            }
        )
        if len(candidates) >= args.max_prs:
            break

    print(
        json.dumps(
            {
                "repository": args.repo,
                "reviewer": login,
                "policy_version": args.policy_version,
                "candidates": candidates,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
