#!/usr/bin/env python3
"""Validate the metadata and file layout of the reviewer calibration corpus."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

DECISIONS = {"request_changes", "comment", "approve", "no_review"}
SEVERITIES = {"P0", "P1", "P2", "P3"}
REQUIRED = {
    "case",
    "should_report",
    "minimum_severity",
    "category",
    "decision",
    "must_mention",
}


def validate(root: Path) -> list[str]:
    errors: list[str] = []
    fixtures = sorted(path for path in root.iterdir() if path.is_dir()) if root.exists() else []
    if not fixtures:
        return [f"no fixture directories found under {root}"]

    positive = 0
    negative = 0
    seen_cases: set[str] = set()

    for fixture in fixtures:
        name = fixture.name
        change = fixture / "change.md"
        expected_path = fixture / "expected.json"
        if not change.is_file():
            errors.append(f"{name}: missing change.md")
        if not expected_path.is_file():
            errors.append(f"{name}: missing expected.json")
            continue

        try:
            expected = json.loads(expected_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"{name}: invalid JSON: {exc}")
            continue

        missing = REQUIRED - expected.keys()
        if missing:
            errors.append(f"{name}: missing fields: {', '.join(sorted(missing))}")
            continue
        if expected["case"] != name:
            errors.append(f"{name}: expected.case is {expected['case']!r}")
        if name in seen_cases:
            errors.append(f"duplicate fixture case: {name}")
        seen_cases.add(name)

        should_report = expected["should_report"]
        if not isinstance(should_report, bool):
            errors.append(f"{name}: should_report must be boolean")
        elif should_report:
            positive += 1
        else:
            negative += 1

        if expected["decision"] not in DECISIONS:
            errors.append(f"{name}: invalid decision {expected['decision']!r}")
        severity = expected["minimum_severity"]
        if severity is not None and severity not in SEVERITIES:
            errors.append(f"{name}: invalid minimum_severity {severity!r}")
        if should_report and (severity is None or not expected["category"]):
            errors.append(f"{name}: a reported finding needs severity and category")
        if not should_report and (severity is not None or expected["category"] is not None):
            errors.append(f"{name}: a non-finding must have null severity and category")
        if not isinstance(expected["must_mention"], list):
            errors.append(f"{name}: must_mention must be a list")

    if positive == 0:
        errors.append("corpus must contain at least one positive finding case")
    if negative == 0:
        errors.append("corpus must contain at least one non-finding case")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "root",
        nargs="?",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "fixtures",
        help="fixture directory (default: this skill's fixtures directory)",
    )
    args = parser.parse_args()
    errors = validate(args.root)
    if errors:
        for error in errors:
            print(f"ERROR: {error}")
        return 1
    print(f"Calibration fixture metadata is valid: {args.root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
