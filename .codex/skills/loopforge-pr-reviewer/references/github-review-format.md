# GitHub Review Format

When the caller is a GitHub automation runner, produce a human-readable summary and a machine-readable result with this shape:

```json
{
  "policy_version": "0.1.0",
  "reviewed_sha": "<exact head sha>",
  "decision": "request_changes|comment|approve|no_review",
  "summary": "<one paragraph>",
  "findings": [
    {
      "severity": "P0|P1|P2|P3",
      "category": "<category>",
      "path": "<repo-relative path or null>",
      "line": 123,
      "end_line": 123,
      "title": "<short actionable title>",
      "evidence": "<what the diff/repository/check showed>",
      "failure_mode": "<why it matters>",
      "fix_direction": "<smallest reasonable fix direction>",
      "confidence": "high|medium|low"
    }
  ],
  "checks": [
    {
      "command": "<exact command or named inspection>",
      "status": "passed|failed|skipped|unavailable",
      "note": "<short result>"
    }
  ],
  "residual_risks": ["<unresolved but non-blocking risk>"],
  "review_scope": ["<full|incremental|focused and applicable areas>"]
}
```

## Inline comments

- Place an inline comment only when the finding is anchored to a changed line or a directly affected line in the diff.
- Keep the comment focused on one defect and include the failure mode.
- Avoid repeating the full PR summary in every inline comment.
- If the concern is repository-wide or not line-addressable, put it in the review summary instead.
- Do not create duplicate comments for an unchanged finding on the same commit.

## Human-readable summary

Use this order:

1. decision and one-sentence summary;
2. blocking findings, highest severity first;
3. non-blocking findings;
4. checks run and limitations;
5. residual risks and reviewed SHA.
