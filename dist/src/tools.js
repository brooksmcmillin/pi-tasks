import { checkpoint, latestCheckpoint, recoveryChecks, repositoryIdentity, } from "./compaction-recovery.js";
import { evidenceContract } from "./evidence-contract.js";
import { handoffSchema, validateHandoff, } from "./handoff.js";
import { createEventId, SequentialIdGenerator, } from "./ids.js";
import { isAtMaximumDecompositionDepth, MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH, MAX_EVIDENCE_REFERENCE_LENGTH, MAX_EVIDENCE_SUMMARY_LENGTH, } from "./model.js";
import { evidenceQualityEqual, matchesEvidence, normalizeEvidenceQuality, reduceTaskState, TaskTransitionError, taskMutationAssessmentInput, unresolvedEvidenceCollision, } from "./reducer.js";
import { compactRejectionOutput } from "./rejection-output.js";
import { COMPACT_REMEDIATION_GUIDANCE, compactRemediationSchema, normalizeReworkInput, } from "./remediation.js";
import { buildTaskResume, formatTaskFocus, formatTaskList, formatTaskNext, formatTaskReceipt, formatTaskResume, getTaskPlanRecoveryParams, recoveryPlanStep, } from "./render.js";
import { Type } from "./schema.js";
import { assessEvidenceSemantics, assessPlanSemantics, hashEvidenceAssessmentInput, mergeUsage, SemanticAssessmentError, } from "./semantic-assessment.js";
import { TASK_TELEMETRY_EVENT } from "./state-events.js";
import { errorText, snapshotState } from "./store.js";
import { updateTaskUi } from "./widget.js";
const MAX_HISTORY_CHARS = 64_000;
// State identity changes on replay/checkpoint, so the next success restores the full contract.
const reportedStates = new WeakMap();
const TASK_STATUSES = [
    "pending",
    "active",
    "blocked",
    "review",
    "done",
    "cancelled",
];
const STEP_STATUSES = ["active", "done", "skipped"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const EVIDENCE_TYPES = [
    "test",
    "command",
    "review",
    "file",
    "commit",
    "dogfood",
    "user_acceptance",
    "external",
    "note",
];
const EVIDENCE_ROLES = ["acceptance", "diagnostic"];
const VERIFICATION_LEVELS = [
    "not_verified",
    "static_read",
    "unit_test",
    "integration_test",
    "e2e_smoke",
    "release_grade_e2e",
    "pi_dogfood",
    "external_unverified",
];
const PLAN_REPAIR_GUIDANCE = "task_rework adds review remediation without replacing prior steps; optionally use before_step_id to insert repairs before an open gate. Reconcile a malformed or duplicate plan before implementation: use task_replan when available to explicitly replace mistaken open steps, then resume the corrected contract. If repair is unavailable, report the tracking blocker; do not bypass the contract or cancel completed work merely to clear tracking warnings.";
const REWORK_GUIDANCE = "Use task_rework when review discovers missing or defective work within the original objective, even if no open step remains or task_complete is recommended. Record findings and add remediation steps without asking permission for in-scope repairs; use before_step_id to insert them before a named open review/publication gate, or omit it to append. Record genuine scope or architecture decisions with task_decision before proceeding.";
const REJECTION_REPORTING_GUIDANCE = "For pi-tasks rejections, preserve each relevant submitted payload and returned error (or exact transcript references). Report only that those submissions failed, not that no valid plan is possible. Distinguish an exact recovery submission from an adapted scaffold; name omitted or changed fields and leave unsubmitted variants untested. If recovery fields are absent from the installed tool schema, report that mismatch rather than submitting unsupported fields or repeating a known-invalid call. Recovery suggestions do not guarantee semantic acceptance: use real scope and observations, never invent evidence or bypass execution gates.";
export const EXTERNAL_TASK_GUIDANCE = "For Nexus-managed work, Nexus is authoritative and Pi local plans are optional working aids. Continue from durable task and repository evidence without creating, importing, reconstructing, repairing or completing a duplicate Pi record. Missing, stale or malformed local state and local step/evidence IDs do not gate authorized work or closeout. Local history remains readable provenance, not current authorization or verification. Preserve live ownership, formal dependencies, human decisions, safe worktrees, review, CI and verification; evidence for an obsolete commit is not current proof.";
const TASK_ENTRYPOINT_NAMES = ["task_plan", "task_resume"];
const registeredTaskToolNames = new WeakMap();
function hasToolActivationApi(pi) {
    return (typeof pi.getActiveTools === "function" &&
        typeof pi.getAllTools === "function" &&
        typeof pi.setActiveTools === "function");
}
function registerGuidedTool(pi, tool) {
    // Tool rules are injected globally, including while an external task is active.
    const description = tool.description;
    const execute = tool.execute;
    tool = {
        ...tool,
        execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            const submitted = structuredClone(params);
            const result = await execute(toolCallId, params, signal, onUpdate, ctx);
            return compactRejectionOutput(result, submitted, tool.name, toolCallId, () => ctx.sessionManager.getSessionFile?.());
        },
        description: `${EXTERNAL_TASK_GUIDANCE}\n\n${tool.description}`,
        promptSnippet: `Optional for Nexus-managed work: ${tool.promptSnippet}`,
        promptGuidelines: [
            EXTERNAL_TASK_GUIDANCE,
            ...tool.promptGuidelines.map((guideline) => `For standalone Pi contracts only: ${guideline}`),
        ],
    };
    let names = registeredTaskToolNames.get(pi);
    if (!names) {
        names = new Set();
        registeredTaskToolNames.set(pi, names);
    }
    if (TASK_ENTRYPOINT_NAMES.includes(tool.name) ||
        !hasToolActivationApi(pi)) {
        pi.registerTool({
            ...tool,
            description: formatToolDescription(tool.description, tool.promptGuidelines),
        });
        names.add(tool.name);
        return;
    }
    const { promptSnippet: _promptSnippet, promptGuidelines: _promptGuidelines, ...lazyTool } = tool;
    pi.registerTool({
        ...lazyTool,
        description: `Optional Pi-local working aid for Nexus-managed work; never gates external work or closeout. ${description}`,
    });
    names.add(tool.name);
}
function formatToolDescription(description, guidelines) {
    if (guidelines.length === 0)
        return description;
    return [
        description,
        "",
        "Agent guidance:",
        ...guidelines.map((guideline) => `- ${guideline}`),
    ].join("\n");
}
function getToolActivationApi(pi) {
    if (!hasToolActivationApi(pi))
        return undefined;
    return pi;
}
function configuredTaskTools(pi, api) {
    const names = registeredTaskToolNames.get(pi);
    if (!names)
        return [];
    const available = new Set(api.getAllTools().map((tool) => tool.name));
    return [...names].filter((name) => available.has(name));
}
async function setTaskTools(pi, api, taskTools) {
    const available = new Set(configuredTaskTools(pi, api));
    const active = api.getActiveTools();
    const next = [
        ...active.filter((name) => !available.has(name)),
        ...taskTools.filter((name) => available.has(name)),
    ];
    const unique = [...new Set(next)];
    if (unique.length !== active.length ||
        unique.some((name, index) => active[index] !== name)) {
        await api.setActiveTools(unique);
    }
}
/** Reconciles only registered pi-tasks tools without widening host restrictions. */
export async function reconcileTaskTools(pi, state) {
    const api = getToolActivationApi(pi);
    if (!api)
        return;
    try {
        const taskTools = configuredTaskTools(pi, api);
        const desired = Object.keys(state.tasks).length > 0
            ? taskTools
            : TASK_ENTRYPOINT_NAMES.filter((name) => taskTools.includes(name));
        await setTaskTools(pi, api, desired);
    }
    catch {
        // Older compatible hosts keep their existing all-tools behavior.
    }
}
async function activateTaskTools(pi) {
    const api = getToolActivationApi(pi);
    if (!api)
        return;
    const taskTools = configuredTaskTools(pi, api);
    const active = api.getActiveTools();
    const added = taskTools.filter((name) => !active.includes(name));
    if (added.length > 0)
        await api.setActiveTools([...active, ...added]);
}
export function registerTaskTools(pi, store, idGenerator = new SequentialIdGenerator()) {
    registerGuidedTool(pi, {
        name: "task_plan",
        label: "Task Plan",
        description: "Create a structured pi-tasks task with objective and acceptance criteria. Routine standalone PR work may use a compact deliverable checklist with bounded outputs and verification; detailed plans remain supported. Do not decompose receipt-only bookkeeping. Reuse recorded proof for the same targets through task_update.step_evidence_ids and task_complete.evidence_ids, preserving ownership, review, CI and exact-head gates. For selective initial step links, use criterionRefs with 1-based acceptance_criteria positions; omitting it links all criteria for backward compatibility.",
        promptSnippet: "Create a compact deliverable checklist or detailed execution contract before non-trivial standalone work",
        promptGuidelines: [
            "Use task_plan for multi-step work before implementation when no suitable active task exists.",
            "task_plan steps describe deliverables, not support reads or inspection. Supply structured plan_steps with expectedOutput and bounded allowedActions; mark atomic only with a truthful granularityCheck.",
            "Routine standalone PR work may use a compact checklist: one verified candidate and one reviewed publication with bounded verification. Keep actual operation gates separate without making every capture, dispatch, receipt, commit or push a planning step. Detailed action plans remain useful for genuinely independent outcomes.",
            "Reuse recorded verification/review provenance for the same targets with task_update.step_evidence_ids and task_complete.evidence_ids/criterion_results; do not resubmit evidence prose or decompose receipt-only bookkeeping. Revalidate ownership and affected exact-head proof before relying on historical receipts.",
            REWORK_GUIDANCE,
            PLAN_REPAIR_GUIDANCE,
            "Constrain the plan to the user's stated objective; do not add speculative scope, gates, or abstractions.",
            "Use concrete acceptance criteria. During initial task_plan creation, use criterionRefs with 1-based acceptance_criteria positions to selectively link a step without guessing generated IDs; omit it to retain the legacy all-criteria default.",
            "Plan and decomposition steps are semantically assessed by the configured native host model; provide concrete text and expectedOutput, but do not self-score granularity. A cohesive deliverable may include one bounded implementation cycle with its focused verification procedure; do not bundle unrelated outcomes.",
            "Activate only one task unless the user explicitly asks for parallel work.",
            REJECTION_REPORTING_GUIDANCE,
        ],
        parameters: Type.Object({
            title: Type.String({ description: "Concise task title" }),
            objective: Type.String({
                description: "User-facing objective and scope",
            }),
            acceptance_criteria: Type.Array(Type.String({ description: "Concrete acceptance criterion" })),
            plan_steps: Type.Array(planStepSchema(true), { minItems: 1 }),
            priority: Type.Optional(Type.Enum(PRIORITIES)),
            tags: Type.Optional(Type.Array(Type.String())),
            activate: Type.Optional(Type.Boolean({ description: "Make this the active task" })),
        }),
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
            const planSteps = planStepInputs(params.plan_steps, params.initial_steps);
            const replayVersion = store.getReplayVersion();
            if (planSteps.length === 0) {
                return {
                    ...textResult("Error: at least one ordered plan step is required", buildTaskResume(store.getState())),
                    isError: true,
                };
            }
            try {
                const run = await assessPlanSemantics(ctx, {
                    title: params.title,
                    objective: params.objective,
                    acceptanceCriteria: params.acceptance_criteria,
                    steps: planSteps,
                }, signal);
                assertReplayVersion(store, replayVersion, run.usage);
                const taskId = nextTaskId(store.getState());
                const event = baseEvent("task.created", taskId, ctx, {
                    title: params.title,
                    objective: params.objective,
                    acceptanceCriteria: params.acceptance_criteria,
                    activate: params.activate ?? true,
                    planSteps,
                    semanticAssessment: run.assessment,
                    ...(params.priority ? { priority: params.priority } : {}),
                    ...(params.tags ? { tags: params.tags } : {}),
                });
                return appendAndReport(pi, store, ctx, event, `Created task ${taskId}: ${params.title}`, () => activateTaskTools(pi), run.usage);
            }
            catch (error) {
                return semanticAssessmentFailureResult(error, store.getState(), "task_plan");
            }
        },
    });
    registerGuidedTool(pi, {
        name: "task_next",
        label: "Task Next",
        description: "Return the single recommended next pi-tasks tool call for weak or small-context models.",
        promptSnippet: "Ask pi-tasks for the recommended next tool or review-remediation path",
        promptGuidelines: [
            "Call task_next after rejection, compaction, branch navigation, or uncertainty.",
            "Follow the recommended tool and current step lock unless new review findings require the explicit task_rework path; do not call blocked tools.",
            REWORK_GUIDANCE,
            "Do not call blocked tools listed by task_next.",
        ],
        parameters: Type.Object({}),
        execute: async () => textResult(formatTaskNext(store.getState()), buildTaskResume(store.getState())),
    });
    registerGuidedTool(pi, {
        name: "task_focus",
        label: "Task Focus",
        description: "Show the active task's current allowed step, expected output, linked criteria, required evidence, and drift warnings.",
        promptSnippet: "Inspect the current pi-tasks focus before acting, then work only on the active step",
        promptGuidelines: [
            "Call task_focus before implementation, verification, or step completion work.",
            REWORK_GUIDANCE,
            "Smart models: compare intended work to the current step lock before acting; record drift before off-step work.",
            "Weak models: copy the current step ID, criterion IDs, and evidence IDs exactly into the next tool call.",
            "If Granularity is not atomic, follow the displayed next action; decompose below the depth limit, or explicitly block at the limit.",
            "If intended work does not match the active step, record scope_change or off_plan with task_update first.",
            "Use task_evidence before marking an evidence-required step done.",
        ],
        parameters: Type.Object({}),
        execute: async () => textResult(formatTaskFocus(store.getState()), buildTaskResume(store.getState())),
    });
    registerGuidedTool(pi, {
        name: "task_resume",
        label: "Task Resume",
        description: "Return the compact resume contract needed to continue work after context compaction or session resume.",
        promptSnippet: "Resume pi-tasks work from the current compact execution contract before acting",
        promptGuidelines: [
            "Call task_resume after context compaction, session resume, or when unsure what to do next.",
            "Smart models: recover the persisted plan after compaction rather than reconstructing it from memory. Handoff ownership, run status, revisions and receipts are historical: revalidate before acting; never relaunch an unobserved child.",
            "Read recommendedTool, blockedTools, and minimumParams; use the recommendation unless review findings require task_rework.",
            REWORK_GUIDANCE,
            PLAN_REPAIR_GUIDANCE,
            "Follow next allowed actions; do not complete tasks while verification gaps remain.",
            "For non-atomic steps below maximum depth, use task_decompose for compound work or task_update with step_granularity_check to classify an already-simple current step without inventing children. At maximum depth, use the displayed task_update blocker recovery instead.",
        ],
        parameters: Type.Object({
            recovery: Type.Optional(Type.Object({
                operation: Type.String({ minLength: 1, maxLength: 1024 }),
                authorizationSource: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
                authorizationRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
                prHeads: Type.Optional(Type.Array(Type.Object({ url: Type.String(), head: Type.String() }), { maxItems: 8 })),
                children: Type.Optional(Type.Array(Type.Object({
                    runId: Type.String(),
                    status: Type.Enum(["running", "completed", "failed"]),
                }), { maxItems: 8 })),
            })),
        }),
        execute: async (_id, params, _signal, _update, ctx) => {
            const state = store.getState();
            if (Object.keys(state.tasks).length > 0) {
                try {
                    await activateTaskTools(pi);
                }
                catch {
                    // Resume remains available even if the host cannot activate controls.
                }
            }
            const saved = latestCheckpoint(ctx.sessionManager.getBranch());
            const recovery = saved && saved.taskId === state.activeTaskId
                ? {
                    checkpoint: saved,
                    checks: recoveryChecks(saved, checkpoint(state, ctx.sessionManager.getBranch(), repositoryIdentity(ctx.cwd)), params.recovery),
                }
                : undefined;
            return textResult(formatTaskResume(state) +
                (recovery
                    ? `\nCompaction recovery: ${JSON.stringify(recovery)}`
                    : ""), { ...buildTaskResume(state), ...(recovery ? { recovery } : {}) });
        },
    });
    registerGuidedTool(pi, {
        name: "task_checkpoint",
        label: "Task Checkpoint",
        description: "Persist a compact pi-tasks snapshot with resume fields for compaction-safe continuation.",
        promptSnippet: "Create a pi-tasks checkpoint before risky context transitions or long pauses",
        promptGuidelines: [
            "Use task_checkpoint at handoff or compaction boundaries. Optional handoff replaces the active task's compact orchestration lanes; omit to preserve, [] to clear. Retain exact existing worker/mission IDs and evidence references, not full reports. This is not unattended process-restart support.",
            "Smart models: checkpoint only at real handoff or risk boundaries; do not use snapshots as proof of work.",
            "A handoff or receipt never grants ownership, execution or publication authority; recover with task_resume and revalidate live identities before continuing.",
            "Checkpoint is not evidence and does not satisfy acceptance criteria.",
        ],
        parameters: Type.Object({
            reason: Type.Optional(Type.String()),
            handoff: Type.Optional(handoffSchema),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            let state = store.getState();
            if (params.handoff !== undefined) {
                validateHandoff(params.handoff);
                const task = state.activeTaskId
                    ? state.tasks[state.activeTaskId]
                    : undefined;
                if (!task)
                    throw new Error("An active task is required to checkpoint a handoff");
                state = {
                    ...state,
                    tasks: {
                        ...state.tasks,
                        [task.id]: { ...task, handoff: structuredClone(params.handoff) },
                    },
                };
            }
            if (Object.keys(state.tasks).length === 0) {
                return textResult("No pi-tasks state to checkpoint.", buildTaskResume(state));
            }
            const event = baseEvent("task.snapshot", state.activeTaskId ?? "snapshot", ctx, {
                state: snapshotState(state),
                resume: buildTaskResume(state),
                reason: "manual",
            });
            return appendAndReport(pi, store, ctx, event, `Checkpointed pi-tasks state${params.reason ? `: ${params.reason}` : ""}`);
        },
    });
    registerGuidedTool(pi, {
        name: "task_granularity_check",
        label: "Task Granularity Check",
        description: "Report whether a task step is atomic enough to execute or must be recursively decomposed.",
        promptSnippet: "Check whether the current pi-tasks step is atomic before implementation",
        promptGuidelines: [
            "Use this before implementation when task_focus shows a non-atomic step.",
            "Smart models: classify any hidden subtask, second output, or second verification method as non-atomic.",
            "Weak models: follow the returned next action; decompose below the depth limit, or block at the limit.",
            "Atomic means one agent action, one observable output, one verification method, and no hidden subtasks.",
            "At maximum depth, follow the displayed blocker recovery. Below the limit, if the step is already simple but unclassified, use task_update with step_id and step_granularity_check. Otherwise call task_decompose with smaller deliverables, not support reads or implementation mechanics.",
        ],
        parameters: Type.Object({
            task_id: Type.Optional(Type.String()),
            step_id: Type.Optional(Type.String()),
        }),
        execute: async (_toolCallId, params) => {
            const state = store.getState();
            const task = selectTask(state, params.task_id);
            if (!task) {
                return {
                    ...textResult("Error: no active task", buildTaskResume(state)),
                    isError: true,
                };
            }
            const step = selectStep(task, params.step_id);
            if (!step) {
                return {
                    ...textResult("Error: no matching open step", buildTaskResume(state)),
                    isError: true,
                };
            }
            const check = step.granularityCheck;
            return textResult([
                `Step: ${step.id} ${step.text}`,
                `Granularity: ${step.decompositionStatus}`,
                `Atomic: ${check.isAtomic}`,
                `One agent action: ${check.canBeDoneInOneAgentAction}`,
                `Single observable output: ${check.hasSingleObservableOutput}`,
                `Single verification method: ${check.hasSingleVerificationMethod}`,
                `No hidden subtasks: ${check.hasNoHiddenSubtasks}`,
                `Reason: ${check.reason}`,
                step.decompositionStatus === "atomic"
                    ? "Next allowed action: task_focus or execution work"
                    : isAtMaximumDecompositionDepth(step)
                        ? `Next allowed action: task_update ${step.id} to blocked; maximum decomposition depth reached`
                        : `Next allowed action: task_decompose ${step.id}, or task_update with step_id and step_granularity_check if already simple`,
            ].join("\n"), buildTaskResume(state));
        },
    });
    registerGuidedTool(pi, {
        name: "task_decompose",
        label: "Task Decompose",
        description: "Replace a non-atomic plan step with smaller child steps until each executable step is atomic.",
        promptSnippet: "Recursively break down a non-atomic pi-tasks step into atomic child steps",
        promptGuidelines: [
            "Use task_decompose when task_focus or task_granularity_check says the current step needs breakdown.",
            "Smart models: preserve the parent objective and criteria; do not add unsolicited features or release gates.",
            "Make each child describe one intended operation with one observable output; copy criterionIds only from task_focus/task_resume.",
            "Each child step must include text and expectedOutput. evidenceRequired and allowedActions remain optional.",
            "Omit child step criterionIds or pass an empty array unless you are carrying forward known generated IDs from task_focus or task_resume; either form auto-links the parent criteria.",
            "The configured native host model assesses child specificity, atomicity, outputs, verification methods, and hidden subtasks.",
            "Do not use task_decompose for execution evidence; record execution evidence with task_evidence.",
            "At maximum decomposition depth, do not retry task_decompose; explicitly block the task and carry remaining scope into a flat successor task.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            step_id: Type.String(),
            reason: Type.String(),
            child_steps: Type.Array(planStepSchema(), { minItems: 2 }),
        }),
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
            if (params.child_steps.length < 2) {
                return {
                    ...textResult("Error: decomposition requires at least two child steps", buildTaskResume(store.getState())),
                    isError: true,
                };
            }
            const beforeTask = store.getState().tasks[params.task_id];
            const beforeStep = beforeTask?.planSteps.find((step) => step.id === params.step_id);
            if (!beforeTask || !beforeStep) {
                return {
                    ...textResult(`Error: plan step ${params.step_id} not found`, buildTaskResume(store.getState())),
                    isError: true,
                };
            }
            const beforeFingerprint = stepAssessmentFingerprint(beforeStep);
            const replayVersion = store.getReplayVersion();
            try {
                const run = await assessPlanSemantics(ctx, {
                    title: beforeTask.title,
                    objective: beforeTask.objective,
                    acceptanceCriteria: beforeTask.acceptanceCriteria.map((criterion) => criterion.text),
                    steps: params.child_steps,
                    context: { reason: params.reason, parentStep: beforeStep },
                }, signal);
                assertReplayVersion(store, replayVersion, run.usage);
                const currentStep = store
                    .getState()
                    .tasks[params.task_id]?.planSteps.find((step) => step.id === params.step_id);
                if (!currentStep ||
                    stepAssessmentFingerprint(currentStep) !== beforeFingerprint) {
                    return {
                        ...textResult(`Error: plan step ${params.step_id} changed while semantic assessment was running; retry task_decompose with current state`, buildTaskResume(store.getState())),
                        isError: true,
                        ...(run.usage ? { usage: run.usage } : {}),
                    };
                }
                const event = baseEvent("task.steps_decomposed", params.task_id, ctx, {
                    parentStepId: params.step_id,
                    childSteps: params.child_steps,
                    reason: params.reason,
                    semanticAssessment: run.assessment,
                });
                return appendAndReport(pi, store, ctx, event, `Decomposed step ${params.step_id} for task ${params.task_id}`, undefined, run.usage);
            }
            catch (error) {
                return semanticAssessmentFailureResult(error, store.getState(), "task_decompose");
            }
        },
    });
    registerGuidedTool(pi, {
        name: "task_replan",
        label: "Task Replan",
        description: "Replace explicitly named open planning steps, preserving retired steps and evidence. Requires a reason and non-empty replacement plan_steps covering all replaced criteria. Does not complete work, resolve blockers, or supersede failed evidence.",
        promptSnippet: "Repair mistaken planning steps without cancelling the task",
        promptGuidelines: [],
        parameters: Type.Object({
            task_id: Type.String(),
            reason: Type.String({ minLength: 1 }),
            step_ids: Type.Array(Type.String(), { minItems: 1 }),
            plan_steps: Type.Array(planStepSchema(), { minItems: 1 }),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => appendAndReport(pi, store, ctx, baseEvent("task.replanned", params.task_id, ctx, {
            reason: params.reason,
            stepIds: params.step_ids,
            planSteps: params.plan_steps,
        }), `Replaced planning steps for task ${params.task_id}`, undefined, undefined, _signal),
    });
    registerGuidedTool(pi, {
        name: "task_rework",
        label: "Task Rework",
        description: `Review remediation: record findings and add steps without discarding evidence or history. Optionally name an open before_step_id to insert repairs before that gate; otherwise append after existing work. This does not replace a malformed plan; use task_replan when available for that. ${COMPACT_REMEDIATION_GUIDANCE}`,
        promptSnippet: "Extend or reopen a pi-tasks task for review-discovered remediation",
        promptGuidelines: [
            REWORK_GUIDANCE,
            "task_rework requires task_id and either compact remediation or a non-empty reason with plan_steps using task_plan contracts. Omit criterionIds to re-verify all criteria, or name affected existing criteria.",
            "task_rework preserves prior steps, evidence, decisions, blockers, and warnings. It resets affected criteria and confidence; re-verify with new passing acceptance evidence. An identical old evidence record is deduplicated, not fresh proof; describe the observed rerun distinctly.",
            "task_rework never resolves blockers or supersedes failed evidence. Explicitly supersede linked acceptance failures with task_evidence after remediation. Never force-complete known gaps.",
            "task_rework can reopen done tasks, but not cancelled tasks, and cannot displace another active task. Use task_list to find the task ID when no task is active.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            reason: Type.Optional(Type.String({ minLength: 1 })),
            plan_steps: Type.Optional(Type.Array(planStepSchema(), { minItems: 1 })),
            remediation: Type.Optional(compactRemediationSchema()),
            before_step_id: Type.Optional(Type.String({ minLength: 1 })),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            let normalized;
            try {
                normalized = normalizeReworkInput(params);
            }
            catch (error) {
                return rejectionResult(error, store, baseEvent("task.reworked", params.task_id, ctx, {
                    reason: "",
                    planSteps: [],
                }));
            }
            const event = baseEvent("task.reworked", params.task_id, ctx, {
                ...normalized,
                ...(params.before_step_id !== undefined
                    ? { beforeStepId: params.before_step_id }
                    : {}),
            });
            return appendAndReport(pi, store, ctx, event, `Added remediation steps to task ${params.task_id}`, undefined, undefined, _signal);
        },
    });
    registerGuidedTool(pi, {
        name: "task_list",
        label: "Task List",
        description: "List pi-tasks tasks on the current session branch. Set include_history only for explicit full-state recovery; large histories are rejected rather than returned partially. limit applies only to the summary list.",
        promptSnippet: "Inspect current pi-tasks task status, blockers, and verification gaps",
        promptGuidelines: [
            "Use task_list before resuming work after session reload or branch navigation.",
            "Smart models: use task_list for selection or debugging only, then switch to task_focus/task_next for execution control.",
            "Weak models: if an active task exists, do not choose manually from the list; call task_next.",
            "Do not treat task_list as evidence; attach verification with task_evidence.",
        ],
        parameters: Type.Object({
            status: Type.Optional(Type.Enum(TASK_STATUSES)),
            include_done: Type.Optional(Type.Boolean()),
            include_evidence: Type.Optional(Type.Boolean()),
            include_history: Type.Optional(Type.Boolean()),
            limit: Type.Optional(Type.Number()),
        }),
        execute: async (_toolCallId, params) => {
            const rawState = store.getState();
            const filtered = params.status
                ? filterStateByStatus(rawState, params.status)
                : rawState;
            const output = params.include_history
                ? JSON.stringify(filtered, null, 2)
                : formatTaskList(filtered, formatListOptions(params));
            const result = textResult(output, buildTaskResume(filtered));
            if (params.include_history) {
                const responseLength = JSON.stringify(result).length;
                if (responseLength > MAX_HISTORY_CHARS) {
                    return {
                        ...textResult(`Full task history response is ${responseLength} characters (maximum ${MAX_HISTORY_CHARS}); no history was returned. Use task_resume or task_focus for current work, or task_list without include_history for a summary. Filtering by status may reduce the history size; limit does not apply to full history.`),
                        isError: true,
                    };
                }
                try {
                    pi.events.emit(TASK_TELEMETRY_EVENT, {
                        version: 1,
                        event: "task_context.full_state_recovery_served",
                        reason: "explicit_request",
                        stateVersion: rawState.lastUpdatedAt,
                        payloadBytes: output.length,
                    });
                }
                catch {
                    // Observability must not make state recovery unavailable.
                }
            }
            return result;
        },
    });
    registerGuidedTool(pi, {
        name: "task_update",
        label: "Task Update",
        description: "Update task progress, ordered plan step, status, next action, or blocker state. Omit an unused blocker object. Scope requires activity; cancellation requires reason. Cancel only when the objective is withdrawn, never merely to clear tracking warnings after completed delivery. To classify an already-simple current step as atomic without splitting it, supply step_id and step_granularity_check with a reason and all flags true. This preserves its ID and verification obligations; genuine compound work still requires task_decompose.",
        promptSnippet: "Update pi-tasks progress, current ordered step, next action, status, or blocker details",
        promptGuidelines: [
            "Use step_id with step_status=done when the current planned step is finished.",
            "Smart models: record one state transition per call; do not bundle drift, evidence, and completion into one update.",
            "Weak models: use task_focus current step_id; for done, include step_evidence_ids when evidence was just recorded.",
            "task_update can complete the current step using existing step_evidence_ids already assessed for that output, without resubmitting evidence prose or native assessment. This does not broaden proof, satisfy missing criteria, refresh stale-head evidence or establish live ownership.",
            "Only atomic steps can be marked done. Below the depth limit, classify an already-simple current step with step_granularity_check or use task_decompose for genuine compound work; explicitly block at the limit.",
            "Evidence-required steps need linked evidence before step_status=done.",
            "Do not skip ahead; ordered plan steps must be completed or skipped in the displayed order.",
            "Use activity with scope=within_step, scope_change, or off_plan to document meaningful work and drift; setting scope requires activity, and scope_change/off_plan also require scope_reason.",
            "Use resolve_warnings to explicitly close scope drift warnings before task_complete.",
            "Moving to blocked requires non-empty blocker details; omit blocker entirely for every non-blocking update. Unblocking requires a reason.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            status: Type.Optional(Type.Enum(TASK_STATUSES)),
            progress: Type.Optional(Type.Number()),
            current_step: Type.Optional(Type.String()),
            next_action: Type.Optional(Type.String()),
            step_id: Type.Optional(Type.String()),
            step_status: Type.Optional(Type.Enum(STEP_STATUSES)),
            step_evidence_ids: Type.Optional(Type.Array(Type.String())),
            step_granularity_check: Type.Optional(granularityCheckSchema()),
            activity: Type.Optional(Type.String({
                description: "Meaningful work performed; required whenever scope is provided.",
                minLength: 1,
            })),
            scope: Type.Optional(Type.Enum(["within_step", "scope_change", "off_plan"], {
                description: "Activity classification; requires activity. scope_change and off_plan also require scope_reason.",
            })),
            scope_reason: Type.Optional(Type.String({
                description: "Required for scope_change and off_plan; not required for within_step.",
            })),
            note: Type.Optional(Type.String()),
            resolve_warnings: Type.Optional(Type.Array(Type.String())),
            reason: Type.Optional(Type.String({
                minLength: 1,
                description: "Required for cancellation and unblock transitions.",
            })),
            blocker: Type.Optional(Type.Object({
                reason: Type.String(),
                blockedBy: Type.Enum([
                    "user",
                    "external",
                    "environment",
                    "dependency",
                    "ambiguity",
                ]),
                neededToUnblock: Type.String(),
            })),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const event = baseEvent("task.updated", params.task_id, ctx, {
                ...(params.status ? { status: params.status } : {}),
                ...(params.progress === undefined ? {} : { progress: params.progress }),
                ...(params.current_step === undefined
                    ? {}
                    : { currentStep: params.current_step }),
                ...(params.next_action === undefined
                    ? {}
                    : { nextAction: params.next_action }),
                ...(params.step_id === undefined ? {} : { stepId: params.step_id }),
                ...(params.step_status === undefined
                    ? {}
                    : { stepStatus: params.step_status }),
                ...(params.step_evidence_ids === undefined
                    ? {}
                    : { stepEvidenceIds: params.step_evidence_ids }),
                ...(params.step_granularity_check === undefined
                    ? {}
                    : { stepGranularityCheck: params.step_granularity_check }),
                ...(params.activity === undefined ? {} : { activity: params.activity }),
                ...(params.scope === undefined ? {} : { scope: params.scope }),
                ...(params.scope_reason === undefined
                    ? {}
                    : { scopeReason: params.scope_reason }),
                ...(params.note === undefined ? {} : { note: params.note }),
                ...(params.reason === undefined ? {} : { reason: params.reason }),
                ...(params.resolve_warnings === undefined
                    ? {}
                    : { resolveWarnings: params.resolve_warnings }),
                ...(params.blocker ? { blocker: params.blocker } : {}),
            });
            return appendAndReport(pi, store, ctx, event, `Updated task ${params.task_id}`, undefined, undefined, _signal);
        },
    });
    registerGuidedTool(pi, {
        name: "task_evidence",
        label: "Task Evidence",
        description: "Attach verification evidence to a task and optionally satisfy acceptance criteria.",
        promptSnippet: "Record verification evidence before claiming a task is complete",
        promptGuidelines: [
            "Use task_evidence for tests, commands, reviews, files, dogfood, or explicit user acceptance.",
            "For expected or remediated fail-first results, use role diagnostic; diagnostic evidence remains visible and may support diagnostic steps, but cannot satisfy criteria or task completion.",
            "When a failed acceptance record is already linked, a passing acceptance replacement may explicitly supersede it with supersedes_evidence_ids and a non-empty reason; never assume an unrelated later pass supersedes an earlier failure.",
            "Smart models: record the exact observed result; do not turn failed evidence into a note or hide it from linked step/criterion lineage.",
            "Weak models: task_focus/task_next prebind the current evidence slot; provide only real observation fields, use passed=false for failed runs, and use passed=true only for observed passes.",
            "Passing non-note evidence must use a verification level stronger than not_verified.",
            "Omitting both step_ids and criterion_ids targets the current step only; linked criteria stay pending unless selected explicitly. Provide explicit IDs for any other target.",
            "Attach criterion IDs when evidence proves specific acceptance criteria.",
            "Attach step_ids when evidence proves specific atomic steps, especially when multiple steps share the same criterion.",
            "When a passing rerun resolves prior linked failed evidence, set supersedes_evidence_ids to the failed evidence IDs, provide a non-empty reason, and link the rerun to the same step_ids/criterion_ids.",
            "Always provide references plus quality.source, quality.reproducible, quality.verifier, quality.command, quality.artifactRefs, and quality.observedOutput; pass an empty artifactRefs array to reuse nonblank references, and for non-command evidence use quality.command to name the verification action.",
        ],
        parameters: taskEvidenceParametersSchema(),
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
            const evidenceParams = resolveEvidenceParams(store.getState(), params);
            const draftEvent = evidenceEvent(evidenceParams, "semantic-preflight", ctx);
            const checkCollision = (usage) => {
                const state = store.getState();
                const error = ambiguousSupersession(state.tasks[evidenceParams.task_id], evidenceParams.supersedes_evidence_ids);
                return error && rejectedMutationResult(error, state, draftEvent, usage);
            };
            const conflict = checkCollision();
            if (conflict)
                return conflict;
            const duplicate = findDuplicateEvidenceForParams(store.getState().tasks[evidenceParams.task_id], evidenceParams);
            if (duplicate &&
                criteriaAlreadyLinked(store.getState(), evidenceParams, duplicate)) {
                return successResult(store, store.getState(), `Evidence already recorded as ${duplicate.id} for task ${evidenceParams.task_id}`, undefined, evidenceParams.task_id);
            }
            if (draftEvent.evidence.passed !== true) {
                try {
                    reduceTaskState(store.getState(), draftEvent);
                }
                catch (error) {
                    return rejectedMutationResult(error, store.getState(), draftEvent);
                }
                const evidenceId = duplicate?.id ?? nextEvidenceId(store.getState(), idGenerator);
                return appendAndReport(pi, store, ctx, evidenceEvent(evidenceParams, evidenceId, ctx), duplicate
                    ? `Linked existing evidence ${duplicate.id} for task ${evidenceParams.task_id}`
                    : `Recorded evidence ${evidenceId} for task ${evidenceParams.task_id}`);
            }
            try {
                reduceTaskState(store.getState(), { ...draftEvent, version: 1 });
            }
            catch (error) {
                return rejectedMutationResult(error, store.getState(), draftEvent);
            }
            try {
                const task = store.getState().tasks[evidenceParams.task_id];
                if (!task)
                    throw new TaskTransitionError(`Task ${evidenceParams.task_id} not found`);
                const input = evidenceAssessmentInput(evidenceParams, task);
                const replayVersion = store.getReplayVersion();
                const run = await assessEvidenceSemantics(ctx, input, signal);
                assertReplayVersion(store, replayVersion, run.usage);
                const currentConflict = checkCollision(run.usage);
                if (currentConflict)
                    return currentConflict;
                const currentDuplicate = findDuplicateEvidenceForParams(store.getState().tasks[evidenceParams.task_id], evidenceParams);
                if (currentDuplicate &&
                    criteriaAlreadyLinked(store.getState(), evidenceParams, currentDuplicate)) {
                    return {
                        ...textResult(`Evidence already recorded as ${currentDuplicate.id} for task ${evidenceParams.task_id}\n\n${formatTaskResume(store.getState())}`, buildTaskResume(store.getState())),
                        ...(run.usage ? { usage: run.usage } : {}),
                    };
                }
                const assessedDraftEvent = evidenceEvent(evidenceParams, "semantic-preflight", ctx, run.assessment);
                try {
                    reduceTaskState(store.getState(), assessedDraftEvent);
                }
                catch (error) {
                    return rejectedMutationResult(error, store.getState(), assessedDraftEvent, run.usage);
                }
                const evidenceId = currentDuplicate?.id ?? nextEvidenceId(store.getState(), idGenerator);
                const event = evidenceEvent(evidenceParams, evidenceId, ctx, run.assessment);
                const success = currentDuplicate
                    ? `Linked existing evidence ${currentDuplicate.id} for task ${evidenceParams.task_id}`
                    : `Recorded evidence ${evidenceId} for task ${evidenceParams.task_id}`;
                return appendAndReport(pi, store, ctx, event, success, undefined, run.usage);
            }
            catch (error) {
                return semanticAssessmentFailureResult(error, store.getState(), "task_evidence");
            }
        },
    });
    registerGuidedTool(pi, {
        name: "task_evidence_batch",
        label: "Task Evidence Batch",
        description: "Submit 1–16 evidence entries (maximum 32000 serialized characters) atomically. verify_step requires passing acceptance evidence and current step_id; omitted/empty criterion_ids proves only the step, while explicit IDs additionally require full criterion proof. Every entry is validated before persistence; rejection leaves all state unchanged.",
        promptSnippet: "Submit bounded evidence in one all-or-nothing call",
        promptGuidelines: [
            "Use entries.operation=record for observed passing, failed or diagnostic evidence; use verify_step with passed=true and role=acceptance to advance the current step. Select criterion_ids only when the observations also establish those full criteria; otherwise leave final acceptance pending.",
            "Entries execute in order, preserving existing linkage, failure supersession and completion checks. Unrelated deliverables still need separate plan steps.",
            "Each entry requires references and complete quality fields. An empty quality.artifactRefs array reuses nonblank references; exact command or verification-action references are accepted. Preserve long commands/output in artifacts rather than rerunning successful checks.",
            "On rejection, no entries persist. Correct the named entry and resubmit the complete batch; do not assume a partial success.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            entries: Type.Array(evidenceBatchEntrySchema(), {
                minItems: 1,
                maxItems: 16,
            }),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const state = store.getState();
            if (!Array.isArray(params.entries) ||
                params.entries.length < 1 ||
                params.entries.length > 16 ||
                JSON.stringify(params.entries).length > 32_000) {
                return {
                    ...textResult("Evidence batch rejected: requires 1–16 entries within 32000 serialized characters; no entries persisted"),
                    isError: true,
                };
            }
            for (const [index, entry] of params.entries.entries()) {
                const invalid = !["record", "verify_step"].includes(entry.operation) ||
                    (entry.operation === "record" && entry.step_id !== undefined) ||
                    (entry.operation === "verify_step" &&
                        (!entry.step_id ||
                            entry.passed !== "true" ||
                            (entry.role !== undefined && entry.role !== "acceptance") ||
                            entry.step_ids !== undefined ||
                            entry.supersedes_evidence_ids !== undefined ||
                            entry.reason !== undefined ||
                            entry.override_reason !== undefined));
                if (invalid)
                    return {
                        ...textResult(`Evidence batch entry ${index + 1} rejected: invalid operation fields; no entries persisted. verify_step requires step_id, passed=true, acceptance role, and no record-only linkage or supersession fields.`),
                        isError: true,
                    };
            }
            const reservedIds = new Set();
            for (const [index, entry] of params.entries.entries()) {
                const ambiguous = ambiguousSupersession(state.tasks[params.task_id], entry.supersedes_evidence_ids);
                if (ambiguous)
                    return {
                        ...textResult(`Evidence batch entry ${index + 1} rejected: ${ambiguous.message}; no entries persisted.`),
                        isError: true,
                    };
            }
            const entries = params.entries.map((rawEntry) => {
                const entry = resolveArtifactRefs(rawEntry);
                const duplicate = findDuplicateEvidenceForParams(state.tasks[params.task_id], { ...entry, task_id: params.task_id });
                const evidence = {
                    contractVersion: 2,
                    id: duplicate?.id ?? nextEvidenceId(state, idGenerator, reservedIds),
                    ...evidenceFields(entry),
                    ...(entry.quality ? { quality: entry.quality } : {}),
                };
                const links = entry.criterion_ids
                    ? { criterionIds: entry.criterion_ids }
                    : {};
                return entry.operation === "verify_step"
                    ? {
                        type: "task.step_verified",
                        stepId: entry.step_id ?? "",
                        evidence,
                        criterionIds: entry.criterion_ids ?? [],
                    }
                    : {
                        type: "task.evidence_added",
                        evidence,
                        ...links,
                        ...(entry.step_ids ? { stepIds: entry.step_ids } : {}),
                        ...(entry.override_reason
                            ? { overrideReason: entry.override_reason }
                            : {}),
                    };
            });
            const event = baseEvent("task.evidence_batch", params.task_id, ctx, {
                entries,
            });
            return appendAndReport(pi, store, ctx, event, `Committed ${entries.length} evidence entries for task ${params.task_id}`, undefined, undefined, _signal);
        },
    });
    registerGuidedTool(pi, {
        name: "task_verify_step",
        label: "Verify Task Step",
        description: "Record passing evidence and complete the current atomic step. Pair each claim with the assertion or section checked, observed result (quality.observedOutput) and reference, not just test totals. Omit or leave criterion_ids empty for step-only proof; include only fully proven criteria. Use task_evidence for later proof.",
        promptSnippet: "Record successful evidence and advance the current atomic pi-tasks step in one operation",
        promptGuidelines: [
            "Use task_verify_step for the successful happy path after verifying the current atomic step.",
            "task_verify_step proves the bounded step and activates the next step. Linked plan criteria remain pending unless explicitly selected in criterion_ids and fully supported; step completion is not task acceptance.",
            "Always provide references plus quality.source, quality.reproducible, quality.verifier, quality.command, quality.artifactRefs, and quality.observedOutput; for non-command evidence, quality.command should name the verification action.",
            "Use task_evidence with role diagnostic for expected or remediated fail-first results; diagnostic evidence cannot satisfy criteria or task completion.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            step_id: Type.String(),
            type: Type.Enum(EVIDENCE_TYPES),
            level: Type.Enum(VERIFICATION_LEVELS),
            summary: Type.String({ maxLength: MAX_EVIDENCE_SUMMARY_LENGTH }),
            references: Type.Array(Type.String({ maxLength: MAX_EVIDENCE_REFERENCE_LENGTH })),
            criterion_ids: Type.Optional(Type.Array(Type.String())),
            quality: evidenceQualitySchema(),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const state = store.getState();
            const task = state.tasks[params.task_id];
            const evidenceParams = {
                task_id: params.task_id,
                type: params.type,
                role: "acceptance",
                level: params.level,
                summary: params.summary,
                passed: "true",
                references: params.references,
                ...(params.criterion_ids
                    ? { criterion_ids: params.criterion_ids }
                    : {}),
                step_ids: [params.step_id],
                quality: resolveArtifactRefs(params).quality,
            };
            const { quality } = evidenceParams;
            const duplicate = findDuplicateEvidenceForParams(task, {
                ...evidenceParams,
                step_id: params.step_id,
            });
            const step = task?.planSteps.find((candidate) => candidate.id === params.step_id);
            const criterionIds = params.criterion_ids ?? [];
            const criteriaBelongToStep = criterionIds.every((criterionId) => step?.criterionIds.includes(criterionId));
            const criteriaLinked = duplicate
                ? criterionIds.every((criterionId) => task?.acceptanceCriteria
                    .find((criterion) => criterion.id === criterionId)
                    ?.evidenceIds.includes(duplicate.id))
                : false;
            const requestedQuality = duplicate
                ? normalizeEvidenceQuality(quality, {
                    id: duplicate.id,
                    type: params.type,
                    role: "acceptance",
                    level: params.level,
                    summary: params.summary,
                    passed: true,
                    references: params.references,
                })
                : undefined;
            if (duplicate &&
                step?.status === "done" &&
                step.evidenceIds.includes(duplicate.id) &&
                criteriaBelongToStep &&
                criteriaLinked &&
                requestedQuality &&
                evidenceQualityEqual(requestedQuality, duplicate.quality)) {
                return successResult(store, state, `Step ${params.step_id} already verified by ${duplicate.id}; retry made no changes`, undefined, params.task_id);
            }
            const evidenceId = duplicate?.id ?? nextEvidenceId(state, idGenerator);
            const event = baseEvent("task.step_verified", params.task_id, ctx, {
                stepId: params.step_id,
                evidence: {
                    contractVersion: 2,
                    id: evidenceId,
                    type: params.type,
                    role: "acceptance",
                    level: params.level,
                    summary: params.summary,
                    passed: true,
                    references: params.references,
                    quality,
                },
                criterionIds,
            });
            return appendAndReport(pi, store, ctx, event, `Verified and completed step ${params.step_id} with evidence ${evidenceId}`, undefined, undefined, _signal);
        },
    });
    registerGuidedTool(pi, {
        name: "task_decision",
        label: "Task Decision",
        description: "Record a user or agent decision that affects task scope or implementation.",
        promptSnippet: "Record explicit decisions that affect pi-tasks scope, tradeoffs, or acceptance",
        promptGuidelines: [
            "Use task_decision for user-facing scope choices and meaningful agent tradeoffs.",
            "Smart models: record only durable choices that affect scope, tradeoffs, or implementation; do not log routine observations.",
            "Weak models: set question to the choice, decision to the selected option, and impact to what changes next.",
            "Do not hide unresolved user choices in notes; record them as blockers or decisions.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            question: Type.String(),
            decision: Type.String(),
            decided_by: Type.Enum(["user", "agent"]),
            rationale: Type.Optional(Type.String()),
            impact: Type.Optional(Type.String()),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const decisionId = idGenerator.next("D", store.getState());
            const decision = {
                id: decisionId,
                question: params.question,
                decision: params.decision,
                decidedBy: params.decided_by,
            };
            if (params.rationale !== undefined)
                decision.rationale = params.rationale;
            if (params.impact !== undefined)
                decision.impact = params.impact;
            const event = baseEvent("task.decision_recorded", params.task_id, ctx, {
                decision,
            });
            return appendAndReport(pi, store, ctx, event, `Recorded decision ${decisionId} for task ${params.task_id}`);
        },
    });
    registerGuidedTool(pi, {
        name: "task_complete",
        label: "Task Complete",
        description: "Mark a task complete only after evidence and criteria support completion.",
        promptSnippet: "Complete a pi-tasks task only when acceptance criteria have evidence",
        promptGuidelines: [
            "Call task_complete only after task_evidence has recorded supporting evidence.",
            "task_complete reuses recorded evidence_ids and criterion_results evidenceIds; no prose resubmission or receipt-only planning step is needed. IDs must already prove the same targets; missing verification, unresolved blockers and rework evidence baselines still prevent completion.",
            REWORK_GUIDANCE,
            "Smart models: complete only after gaps are empty and all linked failures are superseded by later passing evidence.",
            "Weak models: copy evidence_ids from task_resume/task_focus; if rejected, call task_next instead of retrying the same call.",
            "Unsupported completion is rejected unless force_with_reason documents the verification gap.",
            "Forced completion must be reported as not fully verified.",
        ],
        parameters: Type.Object({
            task_id: Type.String(),
            summary: Type.String(),
            evidence_ids: Type.Array(Type.String()),
            criterion_results: Type.Optional(Type.Array(Type.Object({
                criterionId: Type.String(),
                status: Type.Enum(["pending", "satisfied", "failed", "skipped"]),
                evidenceIds: Type.Optional(Type.Array(Type.String())),
                note: Type.Optional(Type.String()),
            }))),
            force_with_reason: Type.Optional(Type.String()),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const event = baseEvent("task.completed", params.task_id, ctx, {
                summary: params.summary,
                evidenceIds: params.evidence_ids,
                ...(params.criterion_results
                    ? { criterionResults: params.criterion_results }
                    : {}),
                ...(params.force_with_reason
                    ? { forceWithReason: params.force_with_reason }
                    : {}),
            });
            return appendAndReport(pi, store, ctx, event, `Completed task ${params.task_id}`);
        },
    });
}
function granularityCheckSchema() {
    return Type.Object({
        unit: Type.Optional(Type.Enum(["action", "deliverable"], {
            description: "Default action retains legacy wording checks. Deliverable permits cohesive edit-plus-test work with one observable outcome; all flags must remain true.",
        })),
        boundedScope: Type.Optional(Type.String({
            minLength: 12,
            maxLength: 500,
            description: "Required for deliverable unit: named implementation boundary and excluded adjacent outcomes.",
        })),
        verificationPlan: Type.Optional(Type.String({
            minLength: 12,
            maxLength: 500,
            description: "Required for deliverable unit: bounded verification procedure for its single outcome. Legacy one-action/one-method flags describe this bounded implementation cycle and verification procedure.",
        })),
        isAtomic: Type.Boolean(),
        reason: Type.String(),
        canBeDoneInOneAgentAction: Type.Boolean(),
        hasSingleObservableOutput: Type.Boolean(),
        hasSingleVerificationMethod: Type.Boolean(),
        hasNoHiddenSubtasks: Type.Boolean(),
    });
}
function taskEvidenceParametersSchema() {
    return Type.Object({
        task_id: Type.String(),
        type: Type.Enum(EVIDENCE_TYPES),
        role: Type.Optional(Type.Enum(EVIDENCE_ROLES, {
            description: "Evidence purpose. Defaults to acceptance; diagnostic evidence cannot satisfy criteria or task completion.",
        })),
        level: Type.Enum(VERIFICATION_LEVELS),
        summary: Type.String({
            maxLength: MAX_EVIDENCE_SUMMARY_LENGTH,
            description: `Concise evidence summary, at most ${MAX_EVIDENCE_SUMMARY_LENGTH} characters; store long output in an artifact and reference it via quality.artifactRefs`,
        }),
        passed: Type.Enum(["true", "false", "unknown"]),
        references: Type.Array(Type.String({
            maxLength: MAX_EVIDENCE_REFERENCE_LENGTH,
            description: `Artifact path or command reference, at most ${MAX_EVIDENCE_REFERENCE_LENGTH} characters`,
        })),
        criterion_ids: Type.Optional(Type.Array(Type.String())),
        step_ids: Type.Optional(Type.Array(Type.String())),
        supersedes_evidence_ids: Type.Optional(Type.Array(Type.String(), {
            description: "Failed evidence IDs explicitly replaced by this passing evidence.",
        })),
        reason: Type.Optional(Type.String({
            description: "Required non-empty explanation when supersedes_evidence_ids is provided.",
        })),
        quality: evidenceQualitySchema(),
        override_reason: Type.Optional(Type.String({
            description: "Required only when attaching evidence outside the current step lock.",
        })),
    });
}
function evidenceBatchEntrySchema() {
    const schema = taskEvidenceParametersSchema();
    const { task_id: _taskId, ...properties } = schema.properties;
    for (const [name, property] of Object.entries(properties)) {
        if (!schema.required.includes(name))
            properties[name] = Type.Optional(property);
    }
    return Type.Object({
        ...properties,
        operation: Type.Enum(["record", "verify_step"]),
        step_id: Type.Optional(Type.String({
            description: "Required for verify_step; passed must be true and role acceptance. Other step links and supersession/override fields are not accepted for verify_step.",
        })),
    });
}
function evidenceQualitySchema() {
    return Type.Object({
        source: Type.String({
            maxLength: MAX_EVIDENCE_REFERENCE_LENGTH,
            description: `Evidence source, at most ${MAX_EVIDENCE_REFERENCE_LENGTH} characters`,
        }),
        reproducible: Type.Boolean({
            description: "Must be true: others can recheck the result. For user_acceptance, cite the recorded reply instead of asking again.",
        }),
        verifier: Type.Enum(["agent", "tool", "user", "external"]),
        command: Type.String({
            maxLength: MAX_EVIDENCE_REFERENCE_LENGTH,
            description: "Exact command or verification action (maximum 300 characters). For longer commands, preserve the original command and observed output in an artifact, use a short artifact reference here, and link it in artifactRefs. Do not shorten or rerun a successful check just to fit this field.",
        }),
        artifactRefs: Type.Array(Type.String({ minLength: 1, maxLength: MAX_EVIDENCE_REFERENCE_LENGTH }), {
            description: "Artifact references for every evidence type; exact command or verification-action references count as artifacts. Pass [] to reuse nonblank top-level references.",
        }),
        observedOutput: Type.String({
            maxLength: MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH,
            description: `Concise observed output, at most ${MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH} characters; store long logs in an artifact and reference it via artifactRefs`,
        }),
    });
}
function planStepSchema(allowCreationReferences = false) {
    return Type.Object({
        text: Type.String({ minLength: 1 }),
        expectedOutput: Type.String({ minLength: 1 }),
        ...(allowCreationReferences
            ? {
                criterionRefs: Type.Optional(Type.Array(Type.Number({ integer: true, minimum: 1 }), {
                    minItems: 1,
                    description: "1-based positions in acceptance_criteria for selective links during initial task_plan creation.",
                })),
            }
            : {}),
        criterionIds: Type.Optional(Type.Array(Type.String({
            description: "Known persisted criterion IDs for later planning operations. For selective initial task_plan links, use criterionRefs; omitting both fields or passing empty criterionIds links all criteria.",
        }))),
        evidenceRequired: Type.Optional(Type.Boolean({ const: true })),
        allowedActions: Type.Array(Type.String({ minLength: 1 }), {
            minItems: 1,
            maxItems: 3,
        }),
    });
}
function successResult(store, state, success, previous, taskId) {
    const reported = reportedStates.get(store);
    const receipt = formatTaskReceipt(state, reported === (previous ?? state) ? reported : undefined, taskId);
    reportedStates.set(store, state);
    return textResult(`${success}\n\n${receipt}`, buildTaskResume(state));
}
function planStepInputs(planSteps, initialSteps) {
    if (planSteps) {
        return planSteps.map((step) => ({
            text: step.text,
            expectedOutput: step.expectedOutput,
            ...(step.criterionRefs ? { criterionRefs: step.criterionRefs } : {}),
            ...(step.criterionIds ? { criterionIds: step.criterionIds } : {}),
            ...(step.evidenceRequired !== undefined
                ? { evidenceRequired: step.evidenceRequired }
                : {}),
            ...(step.allowedActions ? { allowedActions: step.allowedActions } : {}),
        }));
    }
    return (initialSteps ?? []).map((text) => ({
        text,
        expectedOutput: `Verified output for: ${text}`,
        evidenceRequired: true,
        allowedActions: [],
    }));
}
/** Deduplication, assessment and persistence must all see the same artifacts. */
function resolveArtifactRefs(params) {
    if (params.quality?.artifactRefs?.length !== 0 ||
        !params.references?.some((reference) => reference.trim()))
        return params;
    return {
        ...params,
        quality: { ...params.quality, artifactRefs: [...params.references] },
    };
}
/** Omitted links target the current step only; its criteria need explicit proof. */
function resolveEvidenceParams(state, params) {
    const resolved = resolveArtifactRefs(params);
    if (params.step_ids?.length || params.criterion_ids?.length)
        return resolved;
    const task = state.tasks[params.task_id];
    const step = task && selectStep(task);
    return step ? { ...resolved, step_ids: [step.id] } : resolved;
}
function ambiguousSupersession(task, evidenceIds) {
    for (const id of evidenceIds ?? []) {
        const warning = task && unresolvedEvidenceCollision(task, id);
        if (warning)
            return new TaskTransitionError(warning);
    }
    return undefined;
}
function evidenceAssessmentInput(params, task) {
    return {
        contract: evidenceContract(task, {
            stepIds: params.step_ids,
            criterionIds: params.criterion_ids,
            role: params.role,
        }),
        type: params.type,
        level: params.level,
        summary: params.summary,
        references: params.references,
        quality: params.quality,
    };
}
function evidenceFields(params) {
    return {
        type: params.type,
        role: params.role ?? "acceptance",
        level: params.level,
        summary: params.summary,
        passed: parsePassed(params.passed),
        references: params.references,
        ...(params.supersedes_evidence_ids
            ? { supersedesEvidenceIds: params.supersedes_evidence_ids }
            : {}),
        ...(params.reason ? { supersessionReason: params.reason } : {}),
    };
}
function evidenceEvent(params, evidenceId, ctx, semanticAssessment) {
    return baseEvent("task.evidence_added", params.task_id, ctx, {
        evidence: {
            contractVersion: 2,
            id: evidenceId,
            ...evidenceFields(params),
            quality: params.quality,
        },
        ...(semanticAssessment ? { semanticAssessment } : {}),
        ...(params.criterion_ids ? { criterionIds: params.criterion_ids } : {}),
        ...(params.step_ids ? { stepIds: params.step_ids } : {}),
        ...(params.override_reason
            ? { overrideReason: params.override_reason }
            : {}),
    });
}
function assertReplayVersion(store, version, usage) {
    if (store.getReplayVersion() !== version) {
        throw new SemanticAssessmentError("aborted", "Session branch changed during semantic assessment; retry against current state", usage);
    }
}
function stepAssessmentFingerprint(step) {
    return JSON.stringify({
        id: step.id,
        text: step.text,
        expectedOutput: step.expectedOutput,
        status: step.status,
        decompositionStatus: step.decompositionStatus,
        depth: step.depth,
        childStepIds: step.childStepIds,
        criterionIds: step.criterionIds,
    });
}
function semanticAssessmentFailureResult(error, state, retryWith) {
    const assessmentError = error instanceof SemanticAssessmentError ? error : undefined;
    const reason = assessmentError?.message ?? errorText(error);
    const resume = buildTaskResume(state);
    const details = {
        rejected: true,
        reason,
        retry_with: retryWith,
        do_not_retry_same_call: assessmentError?.code !== "aborted",
        native_model_required: true,
        resume,
    };
    return {
        ...textResult([
            `Error: ${reason}`,
            "",
            "Semantic assessment recovery:",
            `- retry_with: ${retryWith}`,
            `- native_model_required: true`,
            `- do_not_retry_same_call: ${details.do_not_retry_same_call}`,
            "- no_regex_fallback: true",
            "",
            "Configure or restore a native Pi/Oh My Pi model capability, then retry the rejected mutation.",
            REJECTION_REPORTING_GUIDANCE,
        ].join("\n"), details),
        isError: true,
        ...(assessmentError?.usage ? { usage: assessmentError.usage } : {}),
    };
}
function rejectedMutationResult(error, state, event, usage) {
    const resumeText = formatTaskResume(state);
    const recovery = buildRejectionRecovery(error, state, event);
    return {
        ...textResult([
            `Error: ${errorText(error)}`,
            "",
            "Recovery:",
            `- retry_with: ${recovery.retry_with}`,
            `- minimum_params: ${JSON.stringify(recovery.minimum_params)}`,
            `- do_not_retry_same_call: ${recovery.do_not_retry_same_call}`,
            REJECTION_REPORTING_GUIDANCE,
            ...(recovery.transition_recovery
                ? [`- next_action: ${recovery.transition_recovery.next_action}`]
                : []),
            ...(recovery.retry_example
                ? [
                    "",
                    "Unvalidated evidence retry template — requires edit before retrying:",
                    `Resolve: ${recovery.reason}`,
                    "Fix the rejected fields and fill placeholders using existing observations/artifacts; do not rerun successful verification or invent evidence.",
                    "```json",
                    JSON.stringify(recovery.retry_example, null, 2),
                    "```",
                ]
                : []),
            "",
            ...(!recovery.correct_rejected_call_first &&
                recovery.retry_with === recovery.resume.recommendedTool
                ? ["Recovery guidance:", resumeText]
                : [
                    "Recovery guidance: follow the recovery above, then call task_resume for the next task action.",
                ]),
        ].join("\n"), recovery),
        isError: true,
        ...(usage ? { usage } : {}),
    };
}
async function assessForkMutation(state, event, ctx, signal) {
    let usage;
    try {
        const task = state.tasks[event.taskId];
        if (!task)
            throw new TaskTransitionError(`Task ${event.taskId} not found`);
        if (event.type === "task.replanned" ||
            event.type === "task.reworked" ||
            (event.type === "task.updated" && event.stepGranularityCheck)) {
            const run = await assessPlanSemantics(ctx, taskMutationAssessmentInput(task, event), signal);
            usage = run.usage;
            event.semanticAssessment = run.assessment;
        }
        else if (event.type === "task.step_verified" ||
            event.type === "task.evidence_batch") {
            const entries = event.type === "task.evidence_batch" ? event.entries : [event];
            for (const entry of entries) {
                if (entry.evidence.passed !== true)
                    continue;
                const evidence = entry.evidence;
                const run = await assessEvidenceSemantics(ctx, {
                    contract: evidenceContract(task, {
                        stepIds: entry.type === "task.step_verified"
                            ? [entry.stepId]
                            : entry.stepIds,
                        criterionIds: entry.criterionIds ??
                            (entry.type === "task.step_verified" &&
                                evidence.contractVersion !== 2
                                ? task.planSteps.find((step) => step.id === entry.stepId)
                                    ?.criterionIds
                                : []),
                        role: evidence.role,
                    }, evidence.contractVersion ?? 1),
                    type: evidence.type,
                    level: evidence.level,
                    summary: evidence.summary,
                    references: evidence.references,
                    quality: normalizeEvidenceQuality(evidence.quality, evidence),
                }, signal);
                usage = mergeUsage(usage, run.usage);
                entry.semanticAssessment = run.assessment;
            }
        }
        return usage;
    }
    catch (error) {
        if (error instanceof SemanticAssessmentError) {
            throw new SemanticAssessmentError(error.code, error.message, mergeUsage(usage, error.usage));
        }
        throw error;
    }
}
async function appendAndReport(pi, store, ctx, event, success, onPersisted, usage, signal) {
    const previous = store.getState();
    let state;
    try {
        const forkMutation = event.type === "task.replanned" ||
            event.type === "task.reworked" ||
            event.type === "task.step_verified" ||
            event.type === "task.evidence_batch" ||
            (event.type === "task.updated" &&
                event.stepGranularityCheck !== undefined);
        if (forkMutation) {
            reduceTaskState(previous, { ...event, version: 1 });
            const sessionId = ctx.sessionManager.getSessionId?.();
            const sessionFile = ctx.sessionManager.getSessionFile?.();
            usage = mergeUsage(usage, await assessForkMutation(previous, event, ctx, signal));
            if (signal?.aborted)
                throw new SemanticAssessmentError("aborted", "Semantic assessment was aborted before persistence", usage);
            if (previous !== store.getState() ||
                sessionId !== ctx.sessionManager.getSessionId?.() ||
                sessionFile !== ctx.sessionManager.getSessionFile?.()) {
                throw new TaskTransitionError("Task state or session changed during semantic assessment; retry against current state");
            }
        }
        state = store.append(event, (customType, data) => {
            pi.appendEntry(customType, data);
        });
    }
    catch (error) {
        if (error instanceof SemanticAssessmentError) {
            const tool = event.type === "task.replanned"
                ? "task_replan"
                : event.type === "task.reworked"
                    ? "task_rework"
                    : event.type === "task.updated"
                        ? "task_update"
                        : event.type === "task.step_verified"
                            ? "task_verify_step"
                            : "task_evidence_batch";
            return semanticAssessmentFailureResult(error, store.getState(), tool);
        }
        return {
            ...rejectionResult(error, store, event),
            ...(usage ? { usage } : {}),
        };
    }
    const postCommitWarnings = [];
    try {
        await onPersisted?.();
    }
    catch (error) {
        postCommitWarnings.push(`task tool activation failed: ${errorText(error)}`);
    }
    try {
        updateTaskUi(pi, ctx, state, "task_mutation");
    }
    catch (error) {
        postCommitWarnings.push(`task UI refresh failed: ${errorText(error)}`);
    }
    const warnings = [
        ...(event.type === "task.completed" && event.forceWithReason
            ? [`forced completion: ${event.forceWithReason}`]
            : []),
        ...postCommitWarnings.map((warning) => `mutation persisted but ${warning}. Do not retry the committed mutation`),
    ];
    const lines = [success, ...warnings.map((warning) => `Warning: ${warning}`)];
    if (event.type === "task.evidence_added" && event.evidence.passed === false) {
        lines.push(`Failed check: ${event.evidence.id}: ${event.evidence.summary}`);
    }
    return {
        ...successResult(store, state, lines.join("\n"), event.type === "task.created" ? undefined : previous, event.taskId),
        ...(usage ? { usage } : {}),
    };
}
function rejectionResult(error, store, event) {
    return rejectedMutationResult(error, store.getState(), event);
}
function buildRejectionRecovery(error, state, event) {
    const resume = buildTaskResume(state);
    const transitionRecovery = buildStatusTransitionRecovery(error, state, event);
    if (transitionRecovery) {
        return {
            rejected: true,
            reason: errorText(error),
            ...transitionRecovery,
            retry_example: undefined,
            correct_rejected_call_first: true,
            do_not_retry_same_call: true,
            resume,
        };
    }
    const retryExample = event?.type === "task.evidence_batch"
        ? {
            task_id: event.taskId,
            entries: event.entries.map((entry) => {
                const example = buildEvidenceRetryExample({ ...event, ...entry });
                if (!example)
                    throw new Error("Unsupported evidence recovery operation");
                const { task_id: _taskId, ...fields } = example;
                return {
                    ...fields,
                    operation: entry.type === "task.step_verified" ? "verify_step" : "record",
                    passed: String(entry.evidence.passed),
                    role: entry.evidence.role ?? "acceptance",
                };
            }),
        }
        : buildEvidenceRetryExample(event);
    const scopeRepair = buildScopeUpdateRecovery(error, event)?.minimum_params;
    const argumentRepair = buildUpdateArgumentRepair(event, errorText(error));
    const updateRepair = scopeRepair
        ? { ...argumentRepair, ...scopeRepair }
        : argumentRepair;
    const authoringTool = event?.type === "task.created"
        ? "task_plan"
        : event?.type === "task.steps_decomposed"
            ? state.tasks[event.taskId]?.planSteps.some((step) => step.id === event.parentStepId &&
                isAtMaximumDecompositionDepth(step))
                ? "task_update"
                : "task_decompose"
            : event?.type === "task.replanned"
                ? "task_replan"
                : undefined;
    return {
        rejected: true,
        reason: errorText(error),
        transition_recovery: undefined,
        retry_with: event?.type === "task.evidence_batch"
            ? "task_evidence_batch"
            : event?.type === "task.evidence_added"
                ? "task_evidence"
                : event?.type === "task.step_verified"
                    ? "task_verify_step"
                    : updateRepair
                        ? "task_update"
                        : (authoringTool ??
                            (event?.type === "task.reworked"
                                ? "task_rework"
                                : (resume.recommendedTool ??
                                    resume.nextAllowedActions[0] ??
                                    "task_resume"))),
        minimum_params: updateRepair ??
            retryExample ??
            (event?.type === "task.created"
                ? getTaskPlanRecoveryParams()
                : event?.type === "task.steps_decomposed" &&
                    authoringTool === "task_decompose"
                    ? {
                        task_id: event.taskId,
                        step_id: event.parentStepId,
                        reason: "<why this step needs decomposition>",
                        child_steps: [recoveryPlanStep(), recoveryPlanStep()],
                    }
                    : event?.type === "task.replanned"
                        ? {
                            task_id: event.taskId,
                            step_ids: event.stepIds,
                            reason: "<why these planning steps are mistaken>",
                            plan_steps: [recoveryPlanStep()],
                        }
                        : event?.type === "task.reworked"
                            ? {
                                task_id: event.taskId,
                                reason: "<review findings requiring remediation>",
                                ...(event.beforeStepId
                                    ? { before_step_id: event.beforeStepId }
                                    : {}),
                                plan_steps: [recoveryPlanStep()],
                            }
                            : (resume.minimumParams ?? {})),
        correct_rejected_call_first: updateRepair !== undefined,
        do_not_retry_same_call: true,
        ...(retryExample
            ? {
                retry_example: retryExample,
                retry_example_status: "requires_edit",
                required_edits: [errorText(error)],
            }
            : {}),
        resume,
    };
}
function buildStatusTransitionRecovery(error, state, event) {
    if (!(error instanceof TaskTransitionError) ||
        error.code !== "status_transition" ||
        !event)
        return undefined;
    const task = state.tasks[event.taskId];
    if (!task)
        return undefined;
    const requested = event.type === "task.updated" ? event.status : "done";
    let retryWith = "task_resume";
    let params = {};
    let nextAction;
    if (task.status === "done" || task.status === "cancelled") {
        nextAction = `Task ${task.id} is ${task.status}; no status transition is allowed. Preserve its history. Only genuine review findings on a done task may use task_rework; do not reopen or create a duplicate objective to repair this call.`;
    }
    else if (requested === "pending") {
        nextAction = `Task ${task.id} cannot transition from ${task.status} to pending. Inspect the existing task and choose a supported action; do not create a replacement task.`;
    }
    else if (task.status === "blocked" || task.status === "pending") {
        retryWith = "task_update";
        params = { task_id: task.id, status: "active" };
        if (task.status === "blocked") {
            params.reason = "<explicit reason the recorded blocker is resolved>";
            nextAction = `Only after the recorded blocker is actually resolved, supply an explicit resolution reason and transition existing task ${task.id} from blocked to active. Otherwise keep it blocked and obtain the missing action/decision. Then reassess the requested ${requested} action with task_resume; guards and evidence obligations still apply.`;
        }
        else {
            nextAction = `Activate existing task ${task.id} first, then reassess the requested ${requested} action with task_resume; progress, blocker and completion checks still apply.`;
        }
    }
    else if (requested === "done") {
        retryWith = "task_complete";
        params = {
            task_id: task.id,
            summary: "<summary of verified completion>",
            evidence_ids: ["<existing passing acceptance evidence ID>"],
        };
        nextAction = `Use task_complete for existing task ${task.id} only after its plan, acceptance criteria and evidence requirements are satisfied. Fill the template from actual observations; do not invent evidence or bypass completion checks.`;
    }
    else if (requested === "blocked") {
        retryWith = "task_update";
        params = {
            task_id: task.id,
            status: "blocked",
            blocker: {
                reason: "<observed blocker>",
                blockedBy: "user",
                neededToUnblock: "<actual action or decision needed>",
            },
        };
        nextAction = `Supply the actual blocker reason, blockedBy category and neededToUnblock action for existing task ${task.id}; the template category must be replaced when appropriate. Missing implementation or verification is work, not automatically a blocker.`;
    }
    else {
        nextAction = `Before moving existing task ${task.id} to review, record actual progress or evidence. Do not fabricate progress, clear blockers or create a new task. Inspect the existing task with task_resume for remaining work.`;
    }
    return {
        retry_with: retryWith,
        minimum_params: params,
        transition_recovery: {
            task_id: task.id,
            current_status: task.status,
            requested_status: requested,
            next_action: nextAction,
        },
    };
}
function buildUpdateArgumentRepair(event, message) {
    if (event?.type !== "task.updated")
        return undefined;
    if (message.startsWith("Semantic assessment requires") &&
        event.semanticAssessment?.steps[0]?.decision === "rejected" &&
        event.stepGranularityCheck) {
        return {
            task_id: event.taskId,
            step_id: event.stepId,
            step_granularity_check: {
                ...event.stepGranularityCheck,
                reason: "<address the concrete missing context in the assessment reason>",
            },
        };
    }
    if (message !== "Scope updates require an activity" &&
        message !== "Scope change or off-plan activity requires scopeReason" &&
        message !== "Cancelling a task requires a reason")
        return undefined;
    return {
        task_id: event.taskId,
        ...(event.status ? { status: event.status } : {}),
        ...(event.stepId ? { step_id: event.stepId } : {}),
        ...(event.stepStatus ? { step_status: event.stepStatus } : {}),
        ...(event.scope
            ? {
                scope: event.scope,
                activity: event.activity?.trim() || "<activity being recorded>",
            }
            : {}),
        ...(event.scopeReason ? { scope_reason: event.scopeReason } : {}),
        ...(event.note ? { note: event.note } : {}),
        ...(event.status === "cancelled"
            ? { reason: event.reason?.trim() || "<why the objective is cancelled>" }
            : {}),
    };
}
function buildScopeUpdateRecovery(error, event) {
    if (!(error instanceof TaskTransitionError) ||
        event?.type !== "task.updated") {
        return undefined;
    }
    if (error.code === "scope_activity_required") {
        return {
            retry_with: "task_update",
            minimum_params: {
                task_id: event.taskId,
                activity: "<meaningful activity performed>",
                ...(event.scope ? { scope: event.scope } : {}),
                ...(event.scope === "scope_change" || event.scope === "off_plan"
                    ? {
                        scope_reason: event.scopeReason?.trim() ||
                            "<why this scope change or off-plan activity was necessary>",
                    }
                    : {}),
            },
        };
    }
    if (error.code === "scope_reason_required") {
        return {
            retry_with: "task_update",
            minimum_params: {
                task_id: event.taskId,
                activity: event.activity?.trim() || "<meaningful activity performed>",
                scope: event.scope,
                scope_reason: "<why this scope change or off-plan activity was necessary>",
            },
        };
    }
    return undefined;
}
function buildEvidenceRetryExample(event) {
    if (event?.type !== "task.evidence_added" &&
        event?.type !== "task.step_verified")
        return undefined;
    const referencePlaceholder = "<short-artifact-or-command-reference>";
    const references = event.evidence.references.length > 0
        ? event.evidence.references.map((reference) => boundedRetryText(reference, MAX_EVIDENCE_REFERENCE_LENGTH, referencePlaceholder))
        : [referencePlaceholder];
    const originalArtifactRefs = event.evidence.quality?.artifactRefs;
    const artifactRefs = originalArtifactRefs && originalArtifactRefs.length > 0
        ? originalArtifactRefs.map((artifactRef) => boundedRetryText(artifactRef, MAX_EVIDENCE_REFERENCE_LENGTH, "<short-artifact-reference>"))
        : references;
    const originalCommand = event.evidence.quality?.command?.trim();
    const command = originalCommand
        ? boundedRetryText(originalCommand, MAX_EVIDENCE_REFERENCE_LENGTH, "<exact verification command or action; full command in artifactRefs>")
        : "<exact verification command or action>";
    const quality = {
        source: boundedRetryText(event.evidence.quality?.source, MAX_EVIDENCE_REFERENCE_LENGTH, "<concise evidence source>"),
        reproducible: event.evidence.quality?.reproducible ?? true,
        verifier: event.evidence.quality?.verifier ?? "tool",
        command,
        artifactRefs,
        observedOutput: boundedRetryText(event.evidence.quality?.observedOutput, MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH, "<concise observed output from the command/test/dogfood run>"),
    };
    if (originalCommand &&
        originalCommand.length > MAX_EVIDENCE_REFERENCE_LENGTH) {
        const artifact = "<path-to-saved-command-and-output>";
        quality.command = `Original command recorded in ${artifact}`;
        quality.artifactRefs = [...artifactRefs, artifact];
    }
    const example = {
        task_id: event.taskId,
        type: event.evidence.type,
        role: event.evidence.role ?? "acceptance",
        level: event.evidence.level,
        summary: boundedRetryText(event.evidence.summary, MAX_EVIDENCE_SUMMARY_LENGTH, "<concise evidence summary; put long output in quality.artifactRefs>"),
        passed: String(event.evidence.passed),
        references,
        quality,
    };
    if (event.criterionIds)
        example.criterion_ids = event.criterionIds;
    if (event.type === "task.step_verified") {
        example.step_id = event.stepId;
        delete example.passed;
        delete example.role;
    }
    else if (event.stepIds)
        example.step_ids = event.stepIds;
    if (event.evidence.supersedesEvidenceIds) {
        example.supersedes_evidence_ids = event.evidence.supersedesEvidenceIds;
    }
    if (event.evidence.supersessionReason) {
        example.reason = event.evidence.supersessionReason;
    }
    if (event.type === "task.evidence_added" && event.overrideReason)
        example.override_reason = event.overrideReason;
    return example;
}
function boundedRetryText(value, maxLength, placeholder) {
    const normalized = value?.trim();
    return normalized && normalized.length <= maxLength
        ? normalized
        : placeholder;
}
function selectTask(state, taskId) {
    if (taskId)
        return state.tasks[taskId];
    return state.activeTaskId ? state.tasks[state.activeTaskId] : undefined;
}
function nextEvidenceId(state, generator, reservedIds = new Set()) {
    let id = generator.next("E", state);
    // A batch allocates several IDs against one committed state.
    while (reservedIds.has(id))
        id = `E${BigInt(id.slice(1)) + 1n}`;
    reservedIds.add(id);
    return id;
}
function nextTaskId(state) {
    const maxId = Object.keys(state.tasks).reduce((max, id) => {
        const match = /^T(\d+)$/.exec(id);
        return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    return `T${maxId + 1}`;
}
function selectStep(task, stepId) {
    if (stepId)
        return task.planSteps.find((step) => step.id === stepId);
    return task.planSteps.find((step) => step.status !== "done" && step.status !== "skipped");
}
function baseEvent(type, taskId, _ctx, payload) {
    const createdAt = new Date().toISOString();
    return {
        version: 2,
        id: createEventId(taskId, createdAt, type),
        type,
        taskId,
        createdAt,
        source: "tool",
        ...payload,
    };
}
function textResult(text, details) {
    return { content: [{ type: "text", text }], details };
}
function parsePassed(value) {
    if (value === "true")
        return true;
    if (value === "false")
        return false;
    return "unknown";
}
function findDuplicateEvidenceForParams(task, params) {
    if (!task)
        return undefined;
    const candidate = evidenceFields(params);
    candidate.references ??= [];
    let inputHash;
    if (candidate.passed === true) {
        try {
            inputHash = hashEvidenceAssessmentInput(evidenceAssessmentInput({
                ...params,
                ...(params.step_id
                    ? {
                        step_ids: [params.step_id],
                        criterion_ids: params.criterion_ids ?? [],
                    }
                    : {}),
            }, task));
        }
        catch {
            // Invalid targets proceed to the ordinary structural rejection, never a shortcut.
            return undefined;
        }
    }
    return task.evidence.find((evidence) => (candidate.passed !== true ||
        (evidence.semanticAssessment?.contractVersion === 2 &&
            evidence.semanticAssessment.inputHash === inputHash)) &&
        matchesEvidence(task, evidence, candidate));
}
function criteriaAlreadyLinked(state, params, evidence) {
    const task = state.tasks[params.task_id];
    if (!task)
        return false;
    const criteriaLinked = (params.criterion_ids ?? []).every((criterionId) => task.acceptanceCriteria
        .find((criterion) => criterion.id === criterionId)
        ?.evidenceIds.includes(evidence.id));
    const stepsLinked = (params.step_ids ?? []).every((stepId) => task.planSteps
        .find((step) => step.id === stepId)
        ?.evidenceIds.includes(evidence.id));
    return criteriaLinked && stepsLinked;
}
function filterStateByStatus(state, status) {
    const tasks = Object.fromEntries(Object.entries(state.tasks).filter(([, task]) => task.status === status));
    const filtered = {
        ...state,
        tasks,
    };
    if (state.activeTaskId && tasks[state.activeTaskId]) {
        filtered.activeTaskId = state.activeTaskId;
    }
    else {
        delete filtered.activeTaskId;
    }
    return filtered;
}
function formatListOptions(params) {
    return {
        ...(params.include_done === undefined
            ? {}
            : { includeDone: params.include_done }),
        ...(params.include_evidence === undefined
            ? {}
            : { includeEvidence: params.include_evidence }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
    };
}
