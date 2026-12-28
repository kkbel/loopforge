# Review calibration fixtures

These synthetic fixtures are a small regression corpus for the Loopforge PR reviewer. They are deliberately language-neutral or pseudocode-based because the repository is still establishing its implementation stack. Each fixture contains:

- `change.md`: the hypothetical PR change and context;
- `expected.json`: the minimum expected review behavior.

The fixtures are not production code and should not be used as evidence about the current repository. They are used to calibrate severity, evidence standards, and false-positive behavior before connecting the reviewer to GitHub.
