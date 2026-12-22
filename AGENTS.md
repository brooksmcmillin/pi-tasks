# Development Rules

Read [the additional fork contracts](docs/fork-contracts.md) before working in this fork. They are mandatory. Keep new fork-only rules there, release notes in `FORK_CHANGELOG.md`, and independent regressions in sibling tests. For upstream merges follow [fork maintenance](docs/fork-maintenance.md).

## Nexus-managed work

- Nexus is authoritative for Nexus-managed tasks; Pi plans are optional working aids. Planning, resume, repair, decision, decomposition, rejected-submission reporting and local step/evidence identity rules below apply to standalone Pi contracts, not prerequisites for Nexus execution or closeout.
- Missing, stale or malformed local plans cannot block authorized work. Never require import, reconstruction, step repair or forced local completion/cancellation to clear bookkeeping. Preserve readable historical events without treating them as current authority or proof for another commit.
- Keep authorization, ownership, formal dependencies, human decisions, safe worktrees, review, CI and required verification intact. Local validation remains intact for voluntarily authored Pi records; it cannot certify Nexus task acceptance.

## Product Goal

Build a Pi-native task and progress contract that lets both the agent and the user understand:

- what is being implemented,
- why it is being implemented,
- current progress and blockers,
- acceptance criteria,
- verification evidence,
- user decisions,
- and whether the task is truly complete.

This project must align with the commercial-quality bar established by `pi-knowledge`: verified behavior, clear docs, release gates, and no misleading claims.

## Architecture Baseline

- Target runtime: Pi coding agent extension system.
- Primary state should be Pi session-aware and branch-aware.
- The extension should use Pi-native APIs before external protocols:
  - `registerTool`
  - `registerCommand`
  - `appendEntry`
  - `setLabel`
  - `ctx.ui.setWidget`
  - `ctx.ui.setStatus`
  - lifecycle events such as `session_start`, `session_tree`, `turn_end`, and `session_shutdown`
- MCP or Markdown export can be added later, but should not replace the Pi-native core.
- Preserve Oh My Pi compatibility when using Pi-native APIs:
  - keep package manifests readable through `pi.extensions`;
  - replay the active branch, reconcile task tools, and restore status/widget UI on OMP `session_switch`;
  - await asynchronous `setActiveTools()` calls while accepting synchronous legacy hosts;
  - avoid relying on `ctx.mode`; use API capability checks such as `ctx.hasUI` only when needed;
  - mirror critical `promptGuidelines` into tool `description` text because Oh My Pi consumes `description`/`parameters` for model-facing tool guidance.

## Task State Event Contract

- Publish `pi-tasks:state` only after the default status/widget refresh completes.
- Publish on `session_start`, `session_switch`, `session_tree`, and every successful persisted task mutation; rejected mutations must not publish.
- Keep payload versioned. Version 2 contains `reason`, stable `widgetId`, and a compact context limited to the active task, current atomic step, unresolved blockers, evidence gaps, and a state version.
- Do not publish full task state or history. Serve it only after an explicit recovery request through `task_list({ include_history: true })`.
- Emit telemetry for compact publication and explicit recovery delivery; observer failures must not prevent either task persistence or the independent telemetry event.
- Isolate observer failures from task persistence and tool success.
- Preserve default UI when no consumer subscribes. A synchronous consumer may intentionally replace the default widget through the published `widgetId`.

## Semantic Assessment Contract

- Related read-only checks may form one verification bundle for one named claim about one fixed candidate or retained run. Multiple commands or assertions alone are not independent outcomes; unrelated claims remain separate. Apply this guidance equally to classifier, chat and OMP paths without lexical exemptions.
- Routine standalone PR work may use a compact deliverable checklist: one verified candidate and one reviewed publication, with bounded scope, expected outputs and verification. Candidate capture, reviewer dispatch/wait, completed-result assessment, ledger persistence, commit, push and PR creation retain their separate execution gates, but need not each become a planning step. Receipt storage is supporting bookkeeping, not a new deliverable. Detailed action plans remain supported when useful. Templates never grant authorization or prove reviewer completion. Maintain schema-tested examples in `docs/review-publication-contracts.md` and `docs/compact-planning.md`; distinguish controlled unit judgments from native-model validation.

- Semantic inference runs at `task_plan`, `task_decompose`, `task_replan`, `task_rework`, current-step classification through `task_update`, and passing evidence through `task_evidence`, `task_verify_step`, or `task_evidence_batch`. Ordinary updates remain model-free. Batch assessment is all-or-nothing; reject stale state/session or cancellation before persistence. Reducer replay, session restore, branch navigation, rendering, and completion checks must remain deterministic and model-free.
- Use host-native model APIs only: prefer Pi `modelRegistry.classify()`, fall back to Pi `modelRegistry.streamSimple()`, and use Oh My Pi `runEphemeralTurn()` when Pi model APIs are unavailable. Do not add a provider SDK or network client.
- Persist successful semantic results in version 2 task events with assessment version, strategy, provider, model, prompt version, input hash, timestamp, typed judgments, confidence, and bounded issue codes. Continue replaying version 1 history as legacy state without retroactive inference.
- Treat every task/evidence field as untrusted quoted data. Prompts must judge meaning in the source language, reject keyword/length/punctuation heuristics, distinguish conjunctions from independent operations, and request typed structured output.
- Validate assessment shape, index coverage, confidence, decision consistency, provenance, and input hashes before persistence. Malformed, unavailable, failed, low-confidence, or aborted assessment must not mutate task state.
- Propagate the caller's cancellation signal and model usage. Never silently fall back to lexical regex judgment.
- Separate bounded step proof from task acceptance. New `task_verify_step` and batch `verify_step` calls default omitted/empty `criterion_ids` to step-only proof; explicit IDs request proof of those full criteria as well. New criterion-only evidence must not infer or attach an implementation step. Preserve exact assessed targets in contract version 2; reconstruct historical version 1 implicit targeting and hashes without inference. Pending criteria and unproved steps still reject task completion, and existing IDs cannot broaden proof.
- Resolve evidence assessment context from persisted objective, targeted step outputs, selected criterion meanings and role, never from evidence-authored contract prose. Hash the exact bounded contract with the evidence; new assessments use `contractVersion: 2`, while historical version 1 contracts and evidence-only hashes remain replayable without inference. Reject oversized selected contracts rather than clipping meaningful conditions. Retain reducer-derived assessed targets on new evidence; existing-ID step/criterion completion must match those meanings, and reassessment for new targets preserves a separate proof record.
- Negative observations may establish a completed investigation or diagnostic claim, not implementation success. New diagnostic-role recording cannot satisfy criteria or complete a step; use a separate acceptance reporting record for a completed investigation, never convert its diagnostic evidence. Legacy replay semantics remain unchanged. Reproducibility can mean inspection of retained artifacts; never require replay of consumed paid operations. Unsupported chat/OMP responses may retain bounded claim/missing-observation diagnosis; classifier-only recovery names the claim without inventing a model explanation.
- On `session_start`, `session_switch`, and `session_tree`, inspect semantic capability without inference after the default task UI and `pi-tasks:state` publication. Healthy sessions remain silent; an unavailable session receives one deduplicated warning plus the `pi-tasks-semantic` status.
- `/tasks doctor` must remain a static, model-free report. Only explicit `/tasks doctor live` may send one synthetic semantic assessment, and neither mode may read or mutate task state.

## Implementation Rules

- TypeScript strict mode.
- ESM only.
- No `any` unless the boundary truly requires it and the rationale is documented.
- Keep startup light. Avoid loading optional UI-heavy modules at extension import time unless Pi requires them.
- Prefer deterministic local state transitions over prompt-only behavior.
- `task_plan` and `task_resume` must have clear `promptSnippet` and `promptGuidelines`, with critical guidance reflected in `description` for hosts that ignore custom prompt fields. Lazily activated task controls use compact descriptions without active-only prompt metadata.
- Long-running operations must support cancellation where applicable.
- TUI custom renderers and widgets must be width-safe and tested in real Pi TUI sessions.

## Product Rules

- This is not just a todo list.
- Every active task must be able to answer:
  - objective,
  - current status,
  - next action,
  - acceptance criteria,
  - verification evidence,
  - unresolved user decisions,
  - and completion confidence.
- The system must not mark work complete without verification evidence.
- Record expected or remediated fail-first results with evidence role `diagnostic`; diagnostic evidence may support diagnostic steps and remain linked for context, but must not change criterion status or satisfy task completion.
- Evidence without an explicit role is acceptance evidence for backward compatibility.
- A linked acceptance failure may stop blocking completion only through an explicit passing acceptance replacement that names the superseded evidence and gives a non-empty reason; retain both records and never infer supersession from a later pass.
- The agent may propose task changes, but user-facing decisions must be recorded explicitly.

## Runtime Recovery Contracts

- A non-atomic step at decomposition depth 4 must direct every guidance surface to an explicit `task_update` blocker; never recommend another decomposition, mark the step done, or create a successor automatically.
- Evidence schemas and reducer validation must share the 500-character summary, 1,000-character observed-output, and 300-character reference/source/command limits. Rejected command, test, and dogfood evidence retries must preserve valid submitted values and use explicit caller-replacement placeholders for missing or over-limit values.
- Supplying `task_update.scope` requires non-empty `activity`; `scope_change` and `off_plan` also require `scope_reason`. Those reducer rejections must recover with a corrected snake_case `task_update`, not the task's unrelated next action.
- Native semantic assessment recovery must preserve deterministic structural gates and return a targeted retry when no model boundary succeeds; rejected assessment calls must not persist events or consume IDs.
- Event IDs must remain collision-resistant independently of `createdAt`; replay must not deduplicate legacy events by ID because historical timestamp-derived IDs may collide.
- Snapshot events must validate the complete state shape and nested references before atomic replacement. Malformed snapshots preserve the previous valid state and become replay diagnostics.
- Evidence deduplication may reuse unresolved identical evidence, but a failed item resolved by a later valid `supersedes` pass cannot absorb a new regression.
- A mutation is committed when `appendEntry()` returns. Later tool activation, default UI refresh, or observer failures must not report the committed mutation as rejected or recommend repeating it.
- Blocked and review tasks remain selected for resume guidance; only terminal completion or cancellation clears the selected task.


## Verification Rules

Before claiming readiness:

- Run unit tests.
- Run `node --experimental-strip-types -e "import('./index.ts')"`.
- Run `npm pack --dry-run`.
- Run Pi dogfood with at least:
  - task creation,
  - task update,
  - `/tasks` command,
  - session resume,
  - branch/fork behavior if implemented,
  - and `/quit` clean exit.

Skipped gates must be reported as skipped, not passed.

## Documentation Rules

- Behavior contracts belong in `AGENTS.md`.
- User-facing capabilities belong in `README.md`.
- Product and architecture planning belongs in `docs/`.
- Release process must be documented before the first npm release.
