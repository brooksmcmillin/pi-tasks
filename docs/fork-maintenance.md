# Syncing pi-tasks

The weekly [proposal workflow](../.github/workflows/upstream-sync.yml) tracks `nczz/pi-tasks:main`, not tags. It opens a PR but never merges. Use a fork branch for resolutions and rebuilt artifacts; never push to upstream.

## Once per clone

Verify `origin` is `brooksmcmillin/pi-tasks` and `upstream` is `nczz/pi-tasks` with `git remote -v`. If missing, add `git remote add upstream https://github.com/nczz/pi-tasks.git`. Optional settings shared by this clone's worktrees:

```sh
git config --local remote.pushDefault origin
git config --local rerere.autoupdate false
git config --local rerere.enabled true
git config --local merge.conflictStyle zdiff3
```

## Prepare an integration

Check for existing integration branches, worktrees and PRs first. Verify the proposal's **live** head owner, branch and SHA, not the SHA in its original body.

```sh
gh pr view <number> -R brooksmcmillin/pi-tasks --json headRepositoryOwner,headRefName,headRefOid
sha=<full-head-sha>
scripts/prepare-upstream-sync "$sha"
```

The helper checks fetch URLs and both main tips, reports incoming and overlapping paths, then starts a non-committing merge in `~/.worktrees/brooksmcmillin/pi-tasks/upstream-<12-hex>` on `sync/upstream-<12-hex>`. It never commits, pushes or changes settings. Conflicts return nonzero: continue **in the printed worktree**, not by rerunning. Review `git status`, `git rerere diff`, `git diff` and `git diff --cached` including automatic resolutions. Review workflow permissions, instructions, package scripts, lockfile and dependency changes before running imported code. Before creating the worktree, the helper uses `git merge-tree --write-tree` (Git 2.38+) to predict conflicts and lists sensitive paths and suggested regression checks. These hints are not exhaustive: a clean preview cannot identify semantic conflicts.

## Before resolving conflicts

1. Get a baseline. Run the unit and native tests on the unmodified fork base, for example in a `git archive` copy with its own `npm ci`. Failures there are not caused by the merge.
2. List each rule the two sides define differently, not just conflicting hunks: defaults, required fields, status transitions, ID and hash formats, and upstream `AGENTS.md` rules that merge cleanly but contradict the fork.
3. Choose one behavior per rule before editing, and find the tests on both sides that enforce it. The [fork contracts](fork-contracts.md) win unless you deliberately change them. Record each choice there, including [where the fork differs from upstream](fork-contracts.md#differences-from-upstream-04-evidence-rules).
4. For anything persisted, decide how existing histories from both sides replay. Stricter authoring rules must not drop old events.

## What to preserve

Use the [fork contracts](fork-contracts.md) alongside `AGENTS.md`. Keep future fork notes in [FORK_CHANGELOG.md](../FORK_CHANGELOG.md). Prefer sibling tests for independent regressions; adapt existing upstream assertions in place when their behavior changes. Keep runtime changes close to their owner rather than copying upstream modules.

| Behavior | Owner | Regression checks under `test/unit/` unless noted |
| --- | --- | --- |
| Selective links, plan repair, ordered rework, optional Nexus planning | `src/tools.ts`, `src/reducer.ts`, `src/render.ts` | `tools-fork.test.ts`, `tools-fork-contracts.test.ts`, `reducer-fork.test.ts`, `plan-repair.test.ts`, `rework.test.ts`, `external-task-guidance.test.ts` |
| Native assessment, exact proof targets, supersession and model-free replay | `src/semantic-assessment.ts`, `src/evidence-contract.ts`, `src/reducer.ts`, `src/store.ts` | `fork-semantic-integration.test.ts`, `bounded-step-proof.test.ts`, `evidence-contract.test.ts`, `reducer-fork.test.ts`, `tools-fork-contracts.test.ts`, `tools.test.ts` |
| Compact events, transcript recovery and historical handoffs | `src/state-events.ts`, `src/rejection-output.ts`, `src/handoff.ts` | `state-events.test.ts`, `rejection-output.test.ts`, `handoff.test.ts` |
| Continuation ownership, asynchronous waits and lifecycle resets | `index.ts`, `src/continuation.ts`, `src/pickup-ownership.ts` | `continuation.test.ts`, `pickup-coordination.test.ts`, `test/extension.test.ts`; for producer changes also run the [pinned async gate](async-workflow-verification.md) |
| Opt-in telemetry, pilot and reporting without task authority | `telemetry.ts`, `report.ts`, `src/compaction-*.ts` | `compaction-*.test.ts` |
| Git installs load tracked compiled output; sync proposals remain non-merging | `package.json`, `dist/`, `.github/workflows/` | `scripts/release-check.sh`, `scripts/test-release-isolation`, `scripts/test-upstream-sync`, workflow review |

## Validate and deliver

Resolve source and manifest conflicts first. Keep the fork's `dist/index.js` entry point. With Node 22 and npm, rebuild rather than hand-merge generated output. Review deleted or renamed sources for stale artifacts (TypeScript does not delete old files). Stage only reviewed changes, including rebuilt `dist/`.

```sh
npm ci
npm run build
git status --short
# Review and stage resolutions and generated files before continuing.
PI_SDK_ROOT=/path/to/node_modules/@earendil-works/pi-coding-agent scripts/check-upstream-sync "$sha"
```

The check requires the pinned merge or its history, reports the staged tree against upstream, and runs `npm run release:check` (including unit/native tests, compiled parity, package installation and audit). Formatting can write files; review changes and repeat. `scripts/test-upstream-sync` separately exercises the workflow offline with a stub release command. Neither replaces [real Pi dogfood](RELEASE_PROCESS.md).

After rebuilding `dist/`, replay local Pi sessions through the fork's current build and the merged one:

```sh
node --experimental-strip-types scripts/compare-replay.ts --base origin/main
```

It reads `~/.pi/agent/sessions` (or `--sessions <dir>`) without writing to it and covers every branch in each session. Exit 1 means task state differs, 2 means the comparison failed or found no sessions. Explain every difference before merging; `--details` shows the values before and after. It is not part of CI because it needs real history. Session paths and details can be private, so publish only the totals.

If `EVIDENCE_PROMPT_VERSION`, `SEMANTIC_PROMPT_VERSION`, or the prompts and judgments they cover change, rerun the live [evidence](semantic-evidence-calibration.md) or [planning](semantic-planning-calibration.md) benchmark and record the result. These make paid model calls. Unit tests use controlled judgments and cannot show that a changed prompt is accurate. Report untested transports as untested.

The release gate compares `dist/` with a clean temporary build, so obsolete tracked outputs fail even if an in-place rebuild leaves them untouched. Review and remove only confirmed obsolete files.

On macOS, if Git fingerprint tests time out, retain the failures and compare with the unchanged fork base. With Node 22 selected and `PI_SDK_ROOT` exported, use `PATH="$(dirname "$(xcrun --find git)"):$PATH" VITEST_MAX_WORKERS=2 scripts/check-upstream-sync "$sha"` to run the full gate with direct developer Git and fewer workers. Check `node -v` and `git --version` under that PATH. Keep timeouts unchanged; a passing rerun does not establish the original cause.

Commit the merge with the upstream parent intact. Link the proposal in the integration PR against **fork main**. Use a merge commit, not squash or rebase. After delivery, fetch `origin main` and verify `git merge-base --is-ancestor "$sha" origin/main` before retiring the proposal. Recheck its head for newer changes. Generate an up-to-date inventory with `git diff --no-renames --name-status "$sha" origin/main` rather than maintaining a path list.

### If a sync was squashed

GitHub cannot disable squash for sync PRs alone. After each push to `main`, the [Sync history workflow](../.github/workflows/sync-history.yml) fails if a merged sync PR's upstream commit is missing. It recognizes `sync/upstream-<12-hex>` branches and proposals from `nczz:main`, so keep the branch name the helper creates. It detects a squash or rebase merge but cannot prevent one.

Do not force-push. If `main` already has the sync's correct content, record the missing upstream parent without changing files:

```sh
git fetch origin main && git fetch upstream main
git switch -c repair/sync-history origin/main
git merge -s ours <full-upstream-sha>
git diff --exit-code origin/main HEAD
```

Use the exact commit that was synced, not a newer upstream tip: `-s ours` marks everything up to it as merged. Open a PR and merge it with a merge commit. The workflow keeps failing until the commit is in `main`.

## Branch protection

Two repository rulesets protect `main` (`gh api repos/brooksmcmillin/pi-tasks/rulesets`):

- **Require CI on main**: `release-check` from GitHub Actions must pass. Repository admins can bypass this on a pull request only, for failures unrelated to the PR such as a new Pi SDK release or audit advisory. Direct pushes cannot bypass it.
- **Protect main history**: no force pushes or deletion, with no bypass.

Renaming the `release-check` job requires updating the first ruleset, or every PR will wait for a check that never runs.
