# Fork changelog

Record new fork-only changes here. Keep upstream release notes in [CHANGELOG.md](CHANGELOG.md). Earlier fork changes remain in Git history.

## Unreleased

- Add a [sync guide](docs/fork-maintenance.md), preparation and validation commands, and an offline merge fixture. Separate fork contracts and registered-tool regressions from upstream files.
- Merge upstream 0.4.2: typed evidence judgments, isolated low-confidence rechecks, branch-derived evidence and decision IDs, legacy ID collision recovery, empty `artifactRefs` reuse and blank-blocker handling. Fork evidence targets, step-only defaults, supersession reasons and blocker semantics are unchanged; see [the differences](docs/fork-contracts.md#differences-from-upstream-04-evidence-rules).
