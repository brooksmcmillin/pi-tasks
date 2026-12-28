import { evidenceContract, evidenceSupportsTarget, } from "./evidence-contract.js";
import { validateHandoff } from "./handoff.js";
import { createEmptyState, EVIDENCE_CONTRACT_VERSION, isAtMaximumDecompositionDepth, MAX_DECOMPOSITION_DEPTH, MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH, MAX_EVIDENCE_REFERENCE_LENGTH, MAX_EVIDENCE_SUMMARY_LENGTH, } from "./model.js";
import { deriveEvidenceSemanticResult, EVIDENCE_PROMPT_VERSION, EVIDENCE_RECHECK_PROMPT_VERSION, formatStepJudgmentDiagnostics, hashEvidenceAssessmentInput, hashPlanAssessmentInput, hashStepSemanticInput, isolatedStepInput, MIN_SEMANTIC_CONFIDENCE, planDiagnosisIssues, planStepSemanticIssues, semanticProvenanceProblem, } from "./semantic-assessment.js";
import { snapshotStateIssue } from "./snapshot-validation.js";
import { classifyMechanicStep, mechanicStepMessage, } from "./support-actions.js";
const TERMINAL_STATUSES = ["done", "cancelled"];
const EVIDENCE_SEMANTIC_ISSUES = new Set([
    "missing_observation",
    "hedged_claim",
    "result_not_tied_to_claim",
    "contradictory_result",
    "uncertain",
]);
const PLAN_REPAIR_GUIDANCE = "Name the target and one observable result; retain related read-only checks in allowedActions for that result. For review/publication, use separate steps for candidate capture, reviewer dispatch, completed-result assessment, ledger persistence, commit, push, and PR creation as applicable. Keep each mutation's preconditions and immediate receipt checks with that mutation. Do not split individual reads into artificial deliverables or infer permission from a template. See docs/review-publication-contracts.md; replace example identities with verified scope and resubmit for native assessment.";
export class TaskTransitionError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.name = "TaskTransitionError";
        this.code = code;
    }
}
export function reduceTaskState(state, event, options = {}) {
    validateEventEnvelope(event);
    const baseState = event.type === "task.snapshot"
        ? applySnapshot(event)
        : applyEvent(cloneState(state), event, options.replay ?? false);
    baseState.events = [...state.events, event];
    baseState.lastUpdatedAt = event.createdAt;
    return baseState;
}
export function replayTaskEvents(events) {
    return events.reduce((state, event) => reduceTaskState(state, event, { replay: true }), createEmptyState());
}
function applyEvent(state, event, replay) {
    switch (event.type) {
        case "task.created":
            return createTask(state, event, replay);
        case "task.updated":
            return updateTask(state, event, replay);
        case "task.steps_decomposed":
            return decomposeStep(state, event, replay);
        case "task.reworked":
            return reworkTask(state, event, replay);
        case "task.replanned":
            return replanTask(state, event, replay);
        case "task.evidence_added":
            return addEvidence(state, event);
        case "task.step_verified":
            return verifyStep(state, event);
        case "task.evidence_batch": {
            if (!Array.isArray(event.entries) ||
                event.entries.length < 1 ||
                event.entries.length > 16 ||
                JSON.stringify(event.entries).length > 32_000) {
                throw new TaskTransitionError("Evidence batch requires 1–16 entries within 32000 serialized characters; no entries persisted");
            }
            for (const [index, entry] of event.entries.entries()) {
                try {
                    if (!entry ||
                        !["task.evidence_added", "task.step_verified"].includes(entry.type)) {
                        throw new TaskTransitionError("Invalid evidence operation");
                    }
                    // Only the outer event is persisted; existing transitions validate each entry.
                    const child = {
                        ...entry,
                        version: event.version,
                        id: event.id,
                        taskId: event.taskId,
                        createdAt: event.createdAt,
                        source: event.source,
                    };
                    state =
                        child.type === "task.evidence_added"
                            ? addEvidence(state, child)
                            : verifyStep(state, child);
                }
                catch (error) {
                    throw new TaskTransitionError(`Evidence batch entry ${index + 1} rejected; no entries persisted: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            return state;
        }
        case "task.decision_recorded":
            return recordDecision(state, event);
        case "task.completed":
            return completeTask(state, event);
        case "task.cancelled":
            return cancelTask(state, event);
        case "task.snapshot":
            return applySnapshot(event);
        default:
            return unreachable(event);
    }
}
function createTask(state, event, replay) {
    if (state.tasks[event.taskId]) {
        throw new TaskTransitionError(`Task ${event.taskId} already exists`);
    }
    if (!event.title.trim())
        throw new TaskTransitionError("Task title is required");
    if (!event.objective.trim())
        throw new TaskTransitionError("Task objective is required");
    if (event.acceptanceCriteria.length === 0) {
        throw new TaskTransitionError("At least one acceptance criterion is required");
    }
    const acceptanceCriteria = event.acceptanceCriteria.map((text, index) => {
        if (!text.trim())
            throw new TaskTransitionError("Acceptance criteria cannot be blank");
        return {
            id: `${event.taskId}-AC${index + 1}`,
            text,
            status: "pending",
            evidenceIds: [],
        };
    });
    const criterionIds = acceptanceCriteria.map((criterion) => criterion.id);
    const stepInputs = resolvePlanStepInputs(event.planSteps, event.initialSteps, criterionIds);
    const assessmentInput = {
        title: event.title,
        objective: event.objective,
        acceptanceCriteria: event.acceptanceCriteria,
        steps: stepInputs,
    };
    validatePlanSemanticAssessment(event.semanticAssessment, assessmentInput, event.version === 2);
    const planSteps = createPlanSteps(event.taskId, stepInputs, criterionIds, event.createdAt, event.activate ?? true, event.semanticAssessment, { replay });
    const task = {
        id: event.taskId,
        title: event.title,
        objective: event.objective,
        status: event.activate ? "active" : "pending",
        priority: event.priority ?? "normal",
        progress: event.activate ? 1 : 0,
        planSteps,
        acceptanceCriteria,
        evidence: [],
        decisions: [],
        blockers: [],
        dependencies: event.dependencies ?? [],
        tags: event.tags ?? [],
        linkedFiles: event.linkedFiles ?? [],
        linkedCommits: [],
        confidence: 0,
        createdAt: event.createdAt,
        updatedAt: event.createdAt,
        warnings: [],
    };
    const activeStep = getActiveStep(task);
    if (activeStep) {
        task.currentStep = activeStep.text;
        task.nextAction = activeStep.text;
    }
    if (event.parentId)
        task.parentId = event.parentId;
    for (const existing of Object.values(state.tasks)) {
        if (event.activate && existing.status === "active")
            existing.status = "pending";
    }
    state.tasks[task.id] = task;
    if (event.activate)
        state.activeTaskId = task.id;
    return state;
}
function decomposeStep(state, event, replay) {
    const task = requireTask(state, event.taskId);
    if (!event.reason.trim())
        throw new TaskTransitionError("Decomposition reason is required");
    if (event.childSteps.length < 2) {
        throw new TaskTransitionError("Decomposition requires at least two child steps");
    }
    const parentIndex = task.planSteps.findIndex((step) => step.id === event.parentStepId);
    if (parentIndex === -1) {
        throw new TaskTransitionError(`Plan step ${event.parentStepId} not found`);
    }
    const parent = task.planSteps[parentIndex];
    if (!parent) {
        throw new TaskTransitionError(`Plan step ${event.parentStepId} not found`);
    }
    if (parent.status === "done" || parent.status === "skipped") {
        throw new TaskTransitionError(`Plan step ${parent.id} is already closed and cannot be decomposed`);
    }
    if (parent.depth >= MAX_DECOMPOSITION_DEPTH) {
        throw new TaskTransitionError(`Plan step ${parent.id} reached maximum decomposition depth ${MAX_DECOMPOSITION_DEPTH}`);
    }
    const assessmentInput = taskMutationAssessmentInput(task, event);
    validatePlanSemanticAssessment(event.semanticAssessment, assessmentInput, event.version === 2);
    const children = createPlanSteps(task.id, event.childSteps, task.acceptanceCriteria.map((criterion) => criterion.id), event.createdAt, false, event.semanticAssessment, {
        replay,
        parentStepId: parent.id,
        parentStatus: parent.status,
        startIndex: 1,
        depth: parent.depth + 1,
        idPrefix: parent.id,
    });
    const firstChild = children[0];
    if (!firstChild) {
        throw new TaskTransitionError("Decomposition produced no child steps");
    }
    firstChild.status = parent.status;
    if (parent.startedAt)
        firstChild.startedAt = parent.startedAt;
    parent.childStepIds = children.map((child) => child.id);
    parent.decompositionStatus = "breaking_down";
    task.planSteps.splice(parentIndex, 1, ...children);
    task.warnings.push(`decomposed ${parent.id}: ${event.reason.trim()} -> ${children.map((child) => child.id).join(",")}`);
    const activeStep = getCurrentOpenStep(task);
    if (activeStep) {
        task.currentStep = activeStep.text;
        task.nextAction =
            activeStep.decompositionStatus === "atomic"
                ? activeStep.text
                : isAtMaximumDecompositionDepth(activeStep)
                    ? `Block ${activeStep.id}; maximum decomposition depth reached`
                    : `Break down ${activeStep.id}`;
    }
    else {
        delete task.currentStep;
        delete task.nextAction;
    }
    recalculateProgress(task);
    task.updatedAt = event.createdAt;
    return state;
}
function replanTask(state, event, replay) {
    const task = requireTask(state, event.taskId);
    if (!event.reason?.trim())
        throw new TaskTransitionError("Replan reason is required");
    if (TERMINAL_STATUSES.includes(task.status)) {
        throw new TaskTransitionError("Only nonterminal tasks can be replanned");
    }
    if (state.activeTaskId && state.activeTaskId !== task.id) {
        throw new TaskTransitionError("Select the intended task with task_update before replanning");
    }
    if (!event.stepIds.length ||
        unique(event.stepIds).length !== event.stepIds.length) {
        throw new TaskTransitionError("Replan requires distinct step_ids to replace");
    }
    const targets = event.stepIds.map((id) => {
        const step = task.planSteps.find((candidate) => candidate.id === id);
        if (!step || step.status === "done" || step.status === "skipped") {
            throw new TaskTransitionError(`Replan target ${id} must be an open plan step`);
        }
        return step;
    });
    validateReworkSteps(event.planSteps);
    validatePlanSemanticAssessment(event.semanticAssessment, taskMutationAssessmentInput(task, event), event.version === 2);
    const replacements = createPlanSteps(task.id, event.planSteps, task.acceptanceCriteria.map((criterion) => criterion.id), event.createdAt, false, event.semanticAssessment, { startIndex: nextRootStepNumber(task), replay });
    const covered = new Set(replacements.flatMap((step) => step.criterionIds));
    if (targets.some((step) => step.criterionIds.some((id) => !covered.has(id)))) {
        throw new TaskTransitionError("Replacement steps must cover all replaced criterion links");
    }
    const index = Math.min(...targets.map((step) => task.planSteps.indexOf(step)));
    for (const step of targets) {
        step.status = "skipped";
        step.supersededBy = replacements.map((replacement) => replacement.id);
    }
    task.planSteps.splice(index, 0, ...replacements);
    const current = getCurrentOpenStep(task);
    if (current) {
        current.status = "active";
        current.startedAt ??= event.createdAt;
        task.currentStep = current.text;
        task.nextAction =
            current.decompositionStatus === "atomic"
                ? current.text
                : `Break down ${current.id}`;
    }
    task.confidence = 0;
    task.progress = deriveProgress(task);
    task.warnings.push(`replan: ${event.reason.trim()} -> ${replacements.map((step) => step.id).join(",")}`);
    task.updatedAt = event.createdAt;
    return state;
}
export function taskMutationAssessmentInput(task, event) {
    if (event.type === "task.updated") {
        return taskPlanAssessmentInput(task, task.planSteps
            .filter((step) => step.id === event.stepId)
            .map((step) => ({
            ...step,
            ...(event.stepGranularityCheck
                ? { granularityCheck: event.stepGranularityCheck }
                : {}),
        })));
    }
    const input = taskPlanAssessmentInput(task, event.type === "task.steps_decomposed" ? event.childSteps : event.planSteps);
    const parentStep = event.type === "task.steps_decomposed"
        ? task.planSteps.find((step) => step.id === event.parentStepId)
        : undefined;
    input.context = {
        reason: event.reason,
        ...(parentStep ? { parentStep } : {}),
    };
    return input;
}
export function taskPlanAssessmentInput(task, steps) {
    return {
        title: task.title,
        objective: task.objective,
        acceptanceCriteria: task.acceptanceCriteria.map((criterion) => criterion.text),
        steps,
    };
}
function nextRootStepNumber(task) {
    // Decomposed roots survive in child IDs; retired roots also reserve their IDs.
    return (Math.max(0, ...task.planSteps.map((step) => Number(step.id.slice(`${task.id}-S`.length).split(".")[0]))) + 1);
}
function reworkTask(state, event, replay) {
    const task = requireTask(state, event.taskId);
    if (typeof event.reason !== "string" || !event.reason.trim()) {
        throw new TaskTransitionError("Rework reason with review findings is required");
    }
    if (task.status === "cancelled") {
        throw new TaskTransitionError("Cancelled tasks cannot be reworked; create a new task");
    }
    if ((state.activeTaskId && state.activeTaskId !== task.id) ||
        Object.values(state.tasks).some((other) => other.id !== task.id && other.status === "active")) {
        throw new TaskTransitionError("Rework cannot displace another active task; select the intended task with task_update first");
    }
    let insertionIndex = task.planSteps.length;
    if (event.beforeStepId !== undefined) {
        if (typeof event.beforeStepId !== "string" || !event.beforeStepId.trim()) {
            throw new TaskTransitionError("Rework beforeStepId must name an open plan step");
        }
        insertionIndex = task.planSteps.findIndex((step) => step.id === event.beforeStepId);
        const target = task.planSteps[insertionIndex];
        if (!target || target.status === "done" || target.status === "skipped") {
            throw new TaskTransitionError(`Rework target ${event.beforeStepId} must be an open plan step. Choose an explicit open target from: ${task.planSteps
                .filter((step) => step.status !== "done" && step.status !== "skipped")
                .map((step) => step.id)
                .join(", ") || "none"}; omit before_step_id only if appending is intended. No steps were added.`);
        }
    }
    const previousCurrent = getCurrentOpenStep(task);
    validateReworkSteps(event.planSteps);
    const nextStepNumber = nextRootStepNumber(task);
    validatePlanSemanticAssessment(event.semanticAssessment, taskMutationAssessmentInput(task, event), event.version === 2);
    const steps = createPlanSteps(task.id, event.planSteps, task.acceptanceCriteria.map((criterion) => criterion.id), event.createdAt, !previousCurrent, event.semanticAssessment, { startIndex: nextStepNumber, replay });
    const affectedIds = new Set(steps.flatMap((step) => step.criterionIds));
    for (const criterion of task.acceptanceCriteria) {
        if (!affectedIds.has(criterion.id))
            continue;
        criterion.status = "pending";
        criterion.evidenceBaseline = task.evidence.length;
    }
    task.planSteps.splice(insertionIndex, 0, ...steps);
    task.status =
        task.status === "blocked" ||
            task.blockers.some((blocker) => !blocker.resolvedAt)
            ? "blocked"
            : "active";
    state.activeTaskId = task.id;
    task.confidence = 0;
    delete task.completedAt;
    delete task.completionSummary;
    const current = getCurrentOpenStep(task);
    if (previousCurrent &&
        previousCurrent !== current &&
        previousCurrent.status === "active") {
        previousCurrent.status = "pending";
    }
    if (current) {
        current.status = "active";
        current.startedAt ??= event.createdAt;
        task.currentStep = current.text;
        task.nextAction =
            current.decompositionStatus === "atomic"
                ? current.text
                : `Break down ${current.id}`;
    }
    task.progress = deriveProgress(task);
    task.warnings.push(`rework: ${event.reason.trim()} -> ${steps.map((step) => step.id).join(",")}`);
    task.updatedAt = event.createdAt;
    return state;
}
function validateReworkSteps(steps) {
    if (!Array.isArray(steps) || steps.length === 0) {
        throw new TaskTransitionError("Rework requires at least one remediation plan step");
    }
    for (const step of steps) {
        if (!step ||
            typeof step !== "object" ||
            typeof step.text !== "string" ||
            typeof step.expectedOutput !== "string" ||
            (step.evidenceRequired !== undefined && step.evidenceRequired !== true)) {
            throw new TaskTransitionError("Rework steps require text, expectedOutput, and evidenceRequired=true");
        }
        for (const [field, values] of [
            ["criterionIds", step.criterionIds],
            ["allowedActions", step.allowedActions],
        ]) {
            if (values !== undefined &&
                (!Array.isArray(values) ||
                    (field === "allowedActions" && values.length === 0) ||
                    values.some((value) => typeof value !== "string" || !value.trim()))) {
                throw new TaskTransitionError("Rework criterionIds must contain non-empty strings; allowedActions must be a non-empty string array");
            }
        }
        if (step.decompositionStatus !== undefined &&
            !["needs_breakdown", "breaking_down", "atomic", "deferred"].includes(step.decompositionStatus)) {
            throw new TaskTransitionError("Invalid rework decompositionStatus");
        }
        const check = step.granularityCheck;
        if (check !== undefined &&
            (!check ||
                typeof check !== "object" ||
                typeof check.reason !== "string" ||
                [
                    check.isAtomic,
                    check.canBeDoneInOneAgentAction,
                    check.hasSingleObservableOutput,
                    check.hasSingleVerificationMethod,
                    check.hasNoHiddenSubtasks,
                ].some((value) => typeof value !== "boolean"))) {
            throw new TaskTransitionError("Rework granularityCheck requires a reason and boolean flags");
        }
    }
}
function normalizeTaskUpdateBlocker(blocker, replay) {
    if (!blocker)
        return undefined;
    const reason = blocker.reason.trim();
    const neededToUnblock = blocker.neededToUnblock.trim();
    // Some hosts serialize an unselected optional object with empty strings.
    if (!reason && !neededToUnblock)
        return undefined;
    // Histories that recorded a partial blocker must keep their other updates.
    if (replay)
        return { ...blocker, reason, neededToUnblock };
    if (!reason)
        throw new TaskTransitionError("Blocker reason is required");
    if (!neededToUnblock) {
        throw new TaskTransitionError("Blocker neededToUnblock is required");
    }
    return { ...blocker, reason, neededToUnblock };
}
function updateTask(state, event, replay) {
    const task = requireTask(state, event.taskId);
    const previousStatus = task.status;
    const blocker = normalizeTaskUpdateBlocker(event.blocker, replay);
    if (event.status)
        validateStatusTransition(task, event.status, event, blocker);
    if (event.stepGranularityCheck) {
        classifyCurrentStep(state, task, event, replay);
    }
    else if (event.stepId || event.stepStatus)
        updatePlanStep(task, event);
    recordScopeSignal(task, event);
    if (event.progress !== undefined)
        task.progress = clampProgress(event.progress);
    if (event.currentStep !== undefined) {
        validateCurrentStepUpdate(task, event.currentStep);
        task.currentStep = event.currentStep;
    }
    if (event.nextAction !== undefined)
        task.nextAction = event.nextAction;
    if (blocker) {
        task.blockers.push({
            id: `${task.id}-B${task.blockers.length + 1}`,
            taskId: task.id,
            reason: blocker.reason,
            blockedBy: blocker.blockedBy,
            neededToUnblock: blocker.neededToUnblock,
            since: event.createdAt,
        });
    }
    if (event.resolveWarnings)
        resolveTaskWarnings(task, event.resolveWarnings);
    if (event.status)
        applyStatusChange(state, task, event.status, event.createdAt);
    if (previousStatus === "blocked" && event.status === "active") {
        for (const blocker of task.blockers) {
            if (!blocker.resolvedAt)
                blocker.resolvedAt = event.createdAt;
        }
    }
    recalculateProgress(task);
    task.updatedAt = event.createdAt;
    return state;
}
function classifyCurrentStep(state, task, event, replay) {
    const step = getCurrentOpenStep(task);
    if (state.activeTaskId !== task.id ||
        task.status !== "active" ||
        !step ||
        event.stepId !== step.id) {
        throw new TaskTransitionError("Atomic classification requires the active task's current open step_id");
    }
    if (event.stepStatus || event.stepEvidenceIds || event.status) {
        throw new TaskTransitionError("Classify atomicity separately from status or evidence updates");
    }
    const check = event.stepGranularityCheck;
    if (!check ||
        !check.reason?.trim() ||
        [
            check.isAtomic,
            check.canBeDoneInOneAgentAction,
            check.hasSingleObservableOutput,
            check.hasSingleVerificationMethod,
            check.hasNoHiddenSubtasks,
        ].some((value) => value !== true)) {
        throw new TaskTransitionError("Atomic classification requires a reason and all atomicity flags true; decompose genuine compound work");
    }
    validatePlanSemanticAssessment(event.semanticAssessment, taskMutationAssessmentInput(task, event), event.version === 2);
    const assessment = event.semanticAssessment?.steps[0];
    if (assessment && assessment.decision !== "atomic") {
        throw new TaskTransitionError(`Semantic assessment requires decomposition or clarification; current step was not classified atomic: ${assessment.issues.join("; ")}. ${PLAN_REPAIR_GUIDANCE}`);
    }
    const mechanic = classifyMechanicStep(step.text, true);
    if (mechanic)
        throw new TaskTransitionError(mechanicStepMessage(mechanic, step.text));
    const candidate = {
        ...step,
        decompositionStatus: "atomic",
        granularityCheck: assessment
            ? semanticGranularityCheck(assessment, event.semanticAssessment?.descriptiveContextVersion === 1
                ? check
                : undefined)
            : check,
    };
    candidate.planQuality = legacyPlanQuality(candidate);
    validateGranularityContract(candidate, 0, replay);
    step.decompositionStatus = candidate.decompositionStatus;
    step.granularityCheck = structuredClone(candidate.granularityCheck);
    if (assessment)
        step.semanticAssessment = assessment;
    step.planQuality = candidate.planQuality;
    task.nextAction = step.text;
}
// The prefix doubles as the stable resolve_warnings key across snapshots.
const COLLISION_WARNING = "evidence_id_collision: ";
function collisionKey(id, alias) {
    return `${COLLISION_WARNING}${id} -> ${alias === undefined ? "" : `${alias}.`}`;
}
export function unresolvedEvidenceCollision(task, id) {
    const prefix = id === undefined ? COLLISION_WARNING : collisionKey(id);
    return task.warnings.find((warning) => warning.startsWith(prefix));
}
function addEvidence(state, event) {
    const task = requireTask(state, event.taskId);
    const evidence = materializeEvidence(task, event.evidence, event.createdAt);
    if (event.semanticAssessment)
        evidence.semanticAssessment = event.semanticAssessment;
    validateEventEvidence(task, event, evidence);
    const duplicate = findDuplicateEvidence(task, evidence);
    // Rework baselines and contract-bound proof need unique IDs; legacy collisions are aliased below.
    if (!duplicate &&
        (evidence.assessedContract ||
            task.acceptanceCriteria.some((criterion) => criterion.evidenceBaseline !== undefined)) &&
        task.evidence.some((existing) => existing.id === evidence.id)) {
        throw new TaskTransitionError(`Evidence ID ${evidence.id} already exists with different content`);
    }
    if (!duplicate) {
        // Older extension instances restarted their counters at E1. Content
        // retries above still reuse their original links. Never take a future En.
        if (task.evidence.some((item) => item.id === evidence.id)) {
            const original = evidence.id;
            const used = new Set(task.evidence.map((item) => item.id));
            let suffix = 2;
            while (used.has(`${original}~${suffix}`))
                suffix++;
            evidence.id = `${original}~${suffix}`;
            task.warnings.push(`${collisionKey(original, evidence.id)} Review links and use task_update.resolve_warnings before superseding ${original}.`);
        }
        validateEvidenceSupersession(task, evidence);
        task.evidence.push(evidence);
    }
    const resolvedEvidence = duplicate ?? evidence;
    linkEvidenceToCriteria(task, resolvedEvidence, event.criterionIds ?? []);
    linkEvidenceToSteps(task, resolvedEvidence, event.stepIds ?? [], event.overrideReason);
    if (evidence.contractVersion !== 2 &&
        (!event.stepIds || event.stepIds.length === 0)) {
        linkEvidenceToMatchingSteps(task, resolvedEvidence, event.criterionIds ?? [], event.overrideReason);
    }
    recalculateProgress(task);
    task.updatedAt = event.createdAt;
    return state;
}
function validateEventEvidence(task, event, evidence) {
    delete evidence.assessedContract;
    if (evidence.semanticAssessment?.contractVersion !== undefined) {
        evidence.assessedContract = evidenceContract(task, {
            stepIds: event.type === "task.step_verified" ? [event.stepId] : event.stepIds,
            criterionIds: event.criterionIds ??
                (event.type === "task.step_verified" && evidence.contractVersion !== 2
                    ? requireStep(task, event.stepId).criterionIds
                    : []),
            role: evidence.role,
        }, evidence.semanticAssessment.contractVersion);
    }
    validateEvidence(evidence, event.version === 2, evidence.assessedContract, task, event.type === "task.step_verified"
        ? [event.stepId]
        : (event.stepIds ?? []), event.criterionIds ?? []);
}
function materializeEvidence(task, evidenceInput, createdAt) {
    return {
        ...evidenceInput,
        taskId: task.id,
        role: evidenceInput.role ?? "acceptance",
        summary: evidenceInput.summary.trim(),
        references: evidenceInput.references ?? [],
        quality: normalizeEvidenceQuality(evidenceInput.quality, evidenceInput),
        supersedesEvidenceIds: unique(evidenceInput.supersedesEvidenceIds ?? []),
        ...(evidenceInput.supersessionReason === undefined
            ? {}
            : { supersessionReason: evidenceInput.supersessionReason.trim() }),
        createdAt,
    };
}
function verifyStep(state, event) {
    const task = requireTask(state, event.taskId);
    const step = requireStep(task, event.stepId);
    const evidence = materializeEvidence(task, event.evidence, event.createdAt);
    if (event.semanticAssessment)
        evidence.semanticAssessment = event.semanticAssessment;
    if (evidence.passed !== true || getEvidenceRole(evidence) !== "acceptance") {
        throw new TaskTransitionError("task.step_verified requires passing acceptance evidence");
    }
    validateEventEvidence(task, event, evidence);
    const criterionIds = event.criterionIds ??
        (evidence.contractVersion === 2 ? [] : step.criterionIds);
    const invalidCriterionIds = criterionIds.filter((criterionId) => !step.criterionIds.includes(criterionId));
    if (invalidCriterionIds.length > 0) {
        throw new TaskTransitionError(`Verification criteria must belong to plan step ${step.id}: ${invalidCriterionIds.join(",")}`);
    }
    const duplicate = findDuplicateEvidence(task, evidence);
    if (step.status === "done" &&
        duplicate &&
        step.evidenceIds.includes(duplicate.id)) {
        const criteriaLinked = criterionIds.every((criterionId) => task.acceptanceCriteria
            .find((criterion) => criterion.id === criterionId)
            ?.evidenceIds.includes(duplicate.id));
        if (evidence.id === duplicate.id &&
            evidenceQualityEqual(evidence.quality, duplicate.quality) &&
            criteriaLinked) {
            return state;
        }
        throw new TaskTransitionError(`Plan step ${step.id} is already done; refusing conflicting verification retry`);
    }
    if (step.status === "done" || step.status === "skipped") {
        throw new TaskTransitionError(`Plan step ${step.id} is already ${step.status}; refusing conflicting verification retry`);
    }
    addEvidence(state, {
        ...event,
        type: "task.evidence_added",
        criterionIds,
        stepIds: [step.id],
    });
    const resolvedEvidence = findDuplicateEvidence(task, evidence);
    if (!resolvedEvidence) {
        throw new TaskTransitionError("Verified evidence was not recorded");
    }
    const { semanticAssessment: _assessment, ...updateEvent } = event;
    updatePlanStep(task, {
        ...updateEvent,
        type: "task.updated",
        stepStatus: "done",
        stepEvidenceIds: [resolvedEvidence.id],
    });
    recalculateProgress(task);
    task.updatedAt = event.createdAt;
    return state;
}
function linkEvidenceToCriteria(task, evidence, criterionIds) {
    for (const criterionId of criterionIds) {
        const criterion = requireCriterion(task, criterionId);
        if (getEvidenceRole(evidence) === "diagnostic") {
            criterion.evidenceIds = unique([...criterion.evidenceIds, evidence.id]);
            continue;
        }
        if (evidence.passed === true) {
            if (criterion.evidenceBaseline === undefined ||
                task.evidence.indexOf(evidence) >= criterion.evidenceBaseline) {
                criterion.status = "satisfied";
            }
            criterion.evidenceIds = unique([...criterion.evidenceIds, evidence.id]);
        }
        else if (evidence.passed === false) {
            criterion.status = "failed";
            criterion.evidenceIds = unique([...criterion.evidenceIds, evidence.id]);
        }
    }
}
function linkEvidenceToMatchingSteps(task, evidence, criterionIds, overrideReason) {
    if (criterionIds.length === 0)
        return;
    const matchingSteps = task.planSteps.filter((step) => step.criterionIds.some((criterionId) => criterionIds.includes(criterionId)));
    if (matchingSteps.length === 1) {
        const step = matchingSteps[0];
        if (step) {
            validateEvidenceStepLock(task, [step.id], overrideReason);
            step.evidenceIds = unique([...step.evidenceIds, evidence.id]);
        }
    }
}
function linkEvidenceToSteps(task, evidence, stepIds, overrideReason) {
    validateEvidenceStepLock(task, stepIds, overrideReason);
    for (const stepId of stepIds) {
        const step = requireStep(task, stepId);
        step.evidenceIds = unique([...step.evidenceIds, evidence.id]);
    }
}
function validateEvidenceStepLock(task, stepIds, overrideReason) {
    if (stepIds.length === 0)
        return;
    const currentStep = getCurrentOpenStep(task);
    if (!currentStep)
        return;
    const outsideCurrentStep = stepIds.filter((stepId) => stepId !== currentStep.id);
    if (outsideCurrentStep.length > 0 && !overrideReason?.trim()) {
        throw new TaskTransitionError(`Evidence step_ids must target current step ${currentStep.id}; overrideReason is required for ${outsideCurrentStep.join(",")}`);
    }
}
// Keep the declared links for content deduplication, but only honor links
// that predate a target's first unresolved collision. The first alias can
// itself be a valid rerun of the only failure known at that point.
export function effectiveSupersedes(task, evidence) {
    const links = evidence.supersedesEvidenceIds ?? [];
    if (!links.length || !task.warnings.length)
        return links;
    return links.filter((id) => {
        const conflict = unresolvedEvidenceCollision(task, id);
        if (!conflict)
            return true;
        for (const item of task.evidence) {
            if (item.id === evidence.id)
                return true;
            if (conflict.startsWith(collisionKey(id, item.id)))
                return false;
        }
        // Not yet appended: it may itself be the first alias.
        return conflict.startsWith(collisionKey(id, evidence.id));
    });
}
function recordDecision(state, event) {
    const task = requireTask(state, event.taskId);
    if (!event.decision.question.trim())
        throw new TaskTransitionError("Decision question is required");
    if (!event.decision.decision.trim())
        throw new TaskTransitionError("Decision text is required");
    task.decisions.push({
        ...event.decision,
        taskId: task.id,
        createdAt: event.createdAt,
    });
    recalculateProgress(task);
    task.updatedAt = event.createdAt;
    return state;
}
function completeTask(state, event) {
    const task = requireTask(state, event.taskId);
    validateStatusTransition(task, "done", event);
    for (const result of event.criterionResults ?? []) {
        const criterion = requireCriterion(task, result.criterionId);
        if (result.status === "satisfied" &&
            (!result.evidenceIds || result.evidenceIds.length === 0)) {
            throw new TaskTransitionError(`Criterion ${criterion.id} cannot be satisfied without evidence`);
        }
        if (result.status === "skipped" && !result.note?.trim()) {
            throw new TaskTransitionError(`Criterion ${criterion.id} skipped status requires a note`);
        }
        criterion.status = result.status;
        criterion.evidenceIds = unique([
            ...criterion.evidenceIds,
            ...(result.evidenceIds ?? []),
        ]);
        if (result.note !== undefined)
            criterion.note = result.note;
    }
    const completionEvidenceIds = unique(event.evidenceIds);
    validateCompletion(task, completionEvidenceIds, event.forceWithReason);
    applyStatusChange(state, task, "done", event.createdAt);
    task.progress = 100;
    task.completedAt = event.createdAt;
    task.completionSummary = event.summary;
    task.confidence = event.forceWithReason
        ? Math.min(task.confidence ?? 60, 79)
        : Math.max(task.confidence ?? 0, 90);
    if (event.forceWithReason) {
        task.warnings.push(`Forced completion: ${event.forceWithReason}`);
    }
    task.updatedAt = event.createdAt;
    return state;
}
function cancelTask(state, event) {
    if (!event.reason.trim())
        throw new TaskTransitionError("Cancellation reason is required");
    const task = requireTask(state, event.taskId);
    validateStatusTransition(task, "cancelled", event);
    applyStatusChange(state, task, "cancelled", event.createdAt);
    task.cancelledAt = event.createdAt;
    task.updatedAt = event.createdAt;
    return state;
}
function applySnapshot(event) {
    const issue = snapshotStateIssue(event.state);
    if (issue)
        throw new TaskTransitionError(`Invalid task snapshot: ${issue}`);
    for (const task of Object.values(event.state.tasks)) {
        if (task.handoff !== undefined)
            validateHandoff(task.handoff);
    }
    const state = cloneState({ ...event.state, events: [] });
    state.lastUpdatedAt = event.createdAt;
    return state;
}
function resolvePlanStepInputs(planSteps, initialSteps, criterionIds) {
    const steps = planSteps ??
        initialSteps?.map((text) => ({
            text,
            expectedOutput: `Verified output for: ${text}`,
            criterionIds,
            evidenceRequired: true,
            allowedActions: [],
        })) ??
        [];
    if (steps.length === 0) {
        throw new TaskTransitionError("At least one ordered plan step is required");
    }
    return steps;
}
function validatePlanSemanticAssessment(assessment, input, required) {
    if (!assessment ||
        typeof assessment !== "object" ||
        Array.isArray(assessment)) {
        if (required) {
            throw new TaskTransitionError("Version 2 plan mutations require a native semantic assessment");
        }
        return;
    }
    validateSemanticProvenance(assessment.provenance, "Semantic assessment");
    if (assessment.descriptiveContextVersion !== undefined &&
        assessment.descriptiveContextVersion !== 1) {
        throw new TaskTransitionError("Unsupported descriptive context version");
    }
    if (!Array.isArray(assessment.steps)) {
        throw new TaskTransitionError("Semantic assessment steps are invalid");
    }
    const expectedBatchHash = hashPlanAssessmentInput(input, assessment.provenance.promptVersion);
    if (assessment.provenance.inputHash !== expectedBatchHash) {
        throw new TaskTransitionError("Semantic assessment input hash does not match the plan mutation");
    }
    if (assessment.steps.length !== input.steps.length) {
        throw new TaskTransitionError(`Semantic assessment has ${assessment.steps.length} results for ${input.steps.length} plan steps`);
    }
    for (const [index, step] of input.steps.entries()) {
        const result = assessment.steps[index];
        if (!result ||
            typeof result !== "object" ||
            Array.isArray(result) ||
            result.index !== index) {
            throw new TaskTransitionError(`Semantic assessment result ${index + 1} has an invalid index`);
        }
        if (result.inputHash !==
            hashStepSemanticInput(step, assessment.provenance.promptVersion)) {
            throw new TaskTransitionError(`Semantic assessment result ${index + 1} does not match its plan step`);
        }
        validateStepSemanticAssessment(result, index, input);
    }
}
function validateStepSemanticAssessment(assessment, index, input) {
    if (typeof assessment.specific?.value !== "boolean" ||
        typeof assessment.hiddenSubtasks?.value !== "boolean" ||
        !isSemanticCountChoice(assessment.actionCount?.value) ||
        !isSemanticCountChoice(assessment.outputCount?.value) ||
        !isSemanticCountChoice(assessment.verificationCount?.value) ||
        !Array.isArray(assessment.issues) ||
        !assessment.issues.every((issue) => typeof issue === "string")) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has invalid judgments`);
    }
    const confidences = [
        assessment.specific.confidence,
        assessment.actionCount.confidence,
        assessment.outputCount.confidence,
        assessment.verificationCount.confidence,
        assessment.hiddenSubtasks.confidence,
        assessment.confidence,
    ];
    if (confidences.some((value) => !isSemanticConfidence(value))) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has invalid confidence`);
    }
    if (!hasExpectedPlanSemanticIssues(assessment)) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has inconsistent issues`);
    }
    validateStepSemanticRecheck(assessment, index, input);
    const minimumConfidence = Math.min(...confidences.slice(0, 5));
    if (assessment.confidence !== minimumConfidence) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has inconsistent confidence`);
    }
    const uncertain = assessment.actionCount.value === "unclear" ||
        assessment.outputCount.value === "unclear" ||
        assessment.verificationCount.value === "unclear";
    const rejected = !assessment.specific.value ||
        assessment.confidence < MIN_SEMANTIC_CONFIDENCE ||
        uncertain;
    const atomic = assessment.actionCount.value === "one" &&
        assessment.outputCount.value === "one" &&
        assessment.verificationCount.value === "one" &&
        !assessment.hiddenSubtasks.value;
    const expectedDecision = rejected
        ? "rejected"
        : atomic
            ? "atomic"
            : "needs_breakdown";
    if (assessment.decision !== expectedDecision) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has inconsistent decision ${assessment.decision}`);
    }
}
function hasExpectedPlanSemanticIssues(assessment) {
    const judgmentIssues = planStepSemanticIssues(assessment);
    const diagnosisIssues = planDiagnosisIssues(assessment.diagnosis, assessment.decision);
    if (sameStrings(assessment.issues, [...judgmentIssues, ...diagnosisIssues]))
        return true;
    if (assessment.confidence >= MIN_SEMANTIC_CONFIDENCE)
        return false;
    const legacyIssues = [
        ...judgmentIssues.slice(0, -1),
        `semantic assessment confidence ${assessment.confidence.toFixed(2)} is below ${MIN_SEMANTIC_CONFIDENCE.toFixed(2)}`,
        ...diagnosisIssues,
    ];
    return sameStrings(assessment.issues, legacyIssues);
}
function sameStrings(left, right) {
    return (left.length === right.length &&
        left.every((value, index) => value === right[index]));
}
function validateStepSemanticRecheck(assessment, index, input) {
    if (assessment.recheck === undefined)
        return;
    if (!assessment.recheck ||
        typeof assessment.recheck !== "object" ||
        Array.isArray(assessment.recheck)) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} has invalid recheck metadata`);
    }
    validateSemanticProvenance(assessment.recheck.provenance, "Semantic step recheck");
    const step = input.steps[index];
    if (!step)
        return;
    if (assessment.recheck.provenance.inputHash !==
        hashPlanAssessmentInput(isolatedStepInput(input, step), assessment.recheck.provenance.promptVersion)) {
        throw new TaskTransitionError(`Semantic assessment result ${index + 1} recheck input hash does not match its step`);
    }
}
function createPlanSteps(taskId, steps, criterionIds, createdAt, activate, semanticAssessment, options = {}) {
    const createdSteps = [];
    const validationErrors = [];
    for (const [index, step] of steps.entries()) {
        try {
            createdSteps.push(createPlanStep(taskId, step, index, criterionIds, createdAt, activate, semanticAssessment?.steps[index], {
                ...options,
                preserveDescriptiveContext: semanticAssessment?.descriptiveContextVersion === 1,
            }));
        }
        catch (error) {
            if (!(error instanceof TaskTransitionError))
                throw error;
            const prefix = `Plan step ${index + 1}`;
            validationErrors.push(error.message.startsWith(prefix)
                ? error.message
                : `${prefix}: ${error.message}`);
        }
    }
    if (validationErrors.length === 1) {
        throw new TaskTransitionError(validationErrors.join(""));
    }
    if (validationErrors.length > 1) {
        throw new TaskTransitionError(`Plan validation failed:\n- ${validationErrors.join("\n- ")}`);
    }
    return createdSteps;
}
function createPlanStep(taskId, step, index, criterionIds, createdAt, activate, semanticAssessment, options) {
    const text = step.text.trim();
    const expectedOutput = step.expectedOutput.trim();
    if (!text)
        throw new TaskTransitionError("Plan steps cannot be blank");
    if (!expectedOutput) {
        throw new TaskTransitionError("Plan step expectedOutput is required");
    }
    const mechanicKind = classifyMechanicStep(text, !options.replay);
    if (mechanicKind) {
        throw new TaskTransitionError(mechanicStepMessage(mechanicKind, text));
    }
    if (step.criterionRefs !== undefined && step.criterionIds !== undefined) {
        throw new TaskTransitionError(`Plan step ${index + 1} must use criterionRefs or criterionIds, not both`);
    }
    const linkedCriteria = unique(step.criterionRefs === undefined
        ? step.criterionIds?.length
            ? step.criterionIds
            : criterionIds
        : step.criterionRefs.map((reference) => {
            if (!Number.isInteger(reference) ||
                reference < 1 ||
                reference > criterionIds.length) {
                throw new TaskTransitionError(`Plan step ${index + 1} criterionRefs must be 1-based positions from 1 to ${criterionIds.length}; received ${reference}`);
            }
            return criterionIds[reference - 1];
        }));
    for (const criterionId of linkedCriteria) {
        if (!criterionIds.includes(criterionId)) {
            throw new TaskTransitionError(`Plan step references unknown criterion ${criterionId}`);
        }
    }
    if (semanticAssessment?.decision === "rejected") {
        const issues = semanticAssessment.issues.join("; ") ||
            "model confidence was insufficient";
        const diagnostics = semanticAssessment.confidence >= MIN_SEMANTIC_CONFIDENCE
            ? `; judgments: ${formatStepJudgmentDiagnostics(semanticAssessment)}`
            : "";
        throw new TaskTransitionError(`Plan step ${index + 1} failed semantic assessment: ${issues}${diagnostics}. ${PLAN_REPAIR_GUIDANCE}`);
    }
    const granularityCheck = semanticAssessment
        ? semanticGranularityCheck(semanticAssessment, options.preserveDescriptiveContext ? step.granularityCheck : undefined)
        : normalizeGranularityCheck(step);
    const decompositionStatus = semanticAssessment
        ? semanticAssessment.decision === "atomic"
            ? "atomic"
            : "needs_breakdown"
        : (step.decompositionStatus ??
            (granularityCheck.isAtomic ? "atomic" : "needs_breakdown"));
    const planQuality = semanticAssessment
        ? {
            score: Math.round(semanticAssessment.confidence * 100),
            issues: [...semanticAssessment.issues],
        }
        : legacyPlanQuality({
            criterionIds: linkedCriteria,
            evidenceRequired: step.evidenceRequired ?? true,
            allowedActions: step.allowedActions ?? [],
            decompositionStatus,
            granularityCheck,
        });
    if (options.replay &&
        !semanticAssessment &&
        decompositionStatus === "atomic" &&
        !step.allowedActions?.length) {
        throw new TaskTransitionError(`Atomic plan step ${index + 1} failed replay invariants`);
    }
    validateGranularityContract({
        ...step,
        text,
        expectedOutput,
        criterionIds: linkedCriteria,
        decompositionStatus,
        granularityCheck,
        planQuality,
        allowedActions: step.allowedActions ?? [],
        evidenceRequired: step.evidenceRequired ?? true,
    }, index, options.replay);
    const status = index === 0 && (activate || options.parentStatus)
        ? (options.parentStatus ?? "active")
        : "pending";
    const idPrefix = options.idPrefix ?? taskId;
    const stepNumber = (options.startIndex ?? 1) + index;
    const id = options.idPrefix
        ? `${idPrefix}.${stepNumber}`
        : `${taskId}-S${stepNumber}`;
    return {
        id,
        taskId,
        text,
        expectedOutput,
        status,
        decompositionStatus,
        granularityCheck,
        ...(options.parentStepId ? { parentStepId: options.parentStepId } : {}),
        childStepIds: [],
        depth: options.depth ?? 0,
        evidenceIds: [],
        criterionIds: linkedCriteria,
        evidenceRequired: step.evidenceRequired ?? true,
        allowedActions: step.allowedActions ?? [],
        planQuality,
        evidenceContract: createStepEvidenceContract(id, expectedOutput, linkedCriteria, step.allowedActions ?? []),
        ...(semanticAssessment ? { semanticAssessment } : {}),
        ...(status === "active" ? { startedAt: createdAt } : {}),
    };
}
function createStepEvidenceContract(stepId, expectedOutput, criterionIds, verificationHints) {
    return {
        version: EVIDENCE_CONTRACT_VERSION,
        id: `${stepId}-V1`,
        stepId,
        claim: expectedOutput,
        observationRequirement: "Record the actual observed result of the verification action and show how it establishes the claim.",
        criterionIds: [...criterionIds],
        verificationHints: [...verificationHints],
    };
}
export function getStepEvidenceContract(step) {
    return (step.evidenceContract ??
        createStepEvidenceContract(step.id, step.expectedOutput, step.criterionIds, step.allowedActions));
}
function semanticGranularityCheck(assessment, context) {
    return {
        ...(context?.unit !== undefined ? { unit: context.unit } : {}),
        ...(context?.boundedScope !== undefined
            ? { boundedScope: context.boundedScope.trim() }
            : {}),
        ...(context?.verificationPlan !== undefined
            ? { verificationPlan: context.verificationPlan.trim() }
            : {}),
        isAtomic: assessment.decision === "atomic",
        reason: context?.reason.trim() ||
            (assessment.issues.length > 0
                ? assessment.issues.join("; ")
                : "Native semantic assessment found one action, one output, one verification method, and no hidden subtasks"),
        canBeDoneInOneAgentAction: assessment.actionCount.value === "one",
        hasSingleObservableOutput: assessment.outputCount.value === "one",
        hasSingleVerificationMethod: assessment.verificationCount.value === "one",
        hasNoHiddenSubtasks: !assessment.hiddenSubtasks.value,
    };
}
function legacyPlanQuality(step) {
    const issues = [];
    if (step.allowedActions.length > 3)
        issues.push("allowedActions are too broad; use at most three");
    if (step.criterionIds.length === 0)
        issues.push("at least one criterion link is required");
    if (!step.evidenceRequired)
        issues.push("evidenceRequired must be true");
    if (step.decompositionStatus === "atomic" &&
        (!step.granularityCheck.isAtomic ||
            !step.granularityCheck.canBeDoneInOneAgentAction ||
            !step.granularityCheck.hasSingleObservableOutput ||
            !step.granularityCheck.hasSingleVerificationMethod ||
            !step.granularityCheck.hasNoHiddenSubtasks)) {
        issues.push("atomic step has failing granularity flags");
    }
    return {
        score: Math.max(0, 100 - issues.length * 12),
        issues,
    };
}
function normalizeGranularityCheck(step) {
    if (step.granularityCheck) {
        return {
            ...(step.granularityCheck.unit
                ? { unit: step.granularityCheck.unit }
                : {}),
            ...(step.granularityCheck.boundedScope !== undefined
                ? { boundedScope: step.granularityCheck.boundedScope.trim() }
                : {}),
            ...(step.granularityCheck.verificationPlan !== undefined
                ? { verificationPlan: step.granularityCheck.verificationPlan.trim() }
                : {}),
            isAtomic: step.granularityCheck.isAtomic,
            reason: step.granularityCheck.reason.trim(),
            canBeDoneInOneAgentAction: step.granularityCheck.canBeDoneInOneAgentAction,
            hasSingleObservableOutput: step.granularityCheck.hasSingleObservableOutput,
            hasSingleVerificationMethod: step.granularityCheck.hasSingleVerificationMethod,
            hasNoHiddenSubtasks: step.granularityCheck.hasNoHiddenSubtasks,
        };
    }
    return {
        isAtomic: false,
        reason: "Legacy event has no persisted semantic assessment",
        canBeDoneInOneAgentAction: false,
        hasSingleObservableOutput: false,
        hasSingleVerificationMethod: false,
        hasNoHiddenSubtasks: false,
    };
}
function isBoundedDeliverable(check) {
    return (check.unit === "deliverable" &&
        [check.boundedScope, check.verificationPlan].every((value) => typeof value === "string" &&
            value.trim().length >= 12 &&
            value.length <= 500));
}
function validateGranularityContract(step, index, _replay = false) {
    if (step.granularityCheck.unit !== undefined &&
        !["action", "deliverable"].includes(step.granularityCheck.unit)) {
        throw new TaskTransitionError("Granularity unit must be action or deliverable");
    }
    if (step.granularityCheck.unit === "deliverable" &&
        !isBoundedDeliverable(step.granularityCheck)) {
        throw new TaskTransitionError("Deliverable granularity requires boundedScope and verificationPlan (12–500 characters each)");
    }
    if (!step.granularityCheck.reason.trim()) {
        throw new TaskTransitionError(`Plan step ${index + 1} granularityCheck.reason is required`);
    }
    if (step.allowedActions.length > 3) {
        throw new TaskTransitionError(`Plan step ${index + 1} allowedActions are too broad; use at most three`);
    }
    if (step.criterionIds.length === 0) {
        throw new TaskTransitionError(`Plan step ${index + 1} requires at least one criterion link`);
    }
    if (!step.evidenceRequired) {
        throw new TaskTransitionError(`Plan step ${index + 1} evidenceRequired must be true`);
    }
    if (step.decompositionStatus === "atomic" &&
        (!step.granularityCheck.isAtomic ||
            !step.granularityCheck.canBeDoneInOneAgentAction ||
            !step.granularityCheck.hasSingleObservableOutput ||
            !step.granularityCheck.hasSingleVerificationMethod ||
            !step.granularityCheck.hasNoHiddenSubtasks)) {
        throw new TaskTransitionError(`Plan step ${index + 1} atomic granularity flags are inconsistent`);
    }
}
function isSemanticConfidence(value) {
    return Number.isFinite(value) && value >= 0 && value <= 1;
}
function updatePlanStep(task, event) {
    if (!event.stepId || !event.stepStatus) {
        throw new TaskTransitionError("Updating a plan step requires stepId and stepStatus");
    }
    const currentStep = getCurrentOpenStep(task);
    if (!currentStep) {
        throw new TaskTransitionError(`Task ${task.id} has no open plan steps`);
    }
    if (event.stepId !== currentStep.id) {
        throw new TaskTransitionError(`Plan step ${event.stepId} cannot be updated before ${currentStep.id}`);
    }
    if (event.stepStatus === "pending") {
        throw new TaskTransitionError("Plan steps cannot move back to pending");
    }
    if (event.stepStatus === "done" &&
        currentStep.decompositionStatus !== "atomic") {
        if (isAtMaximumDecompositionDepth(currentStep)) {
            throw new TaskTransitionError(`Plan step ${currentStep.id} reached maximum decomposition depth while still non-atomic; block the task and carry the remaining scope into a flat successor task`);
        }
        throw new TaskTransitionError(`Plan step ${currentStep.id} is ${currentStep.decompositionStatus}; use task_decompose until it is atomic before done`);
    }
    if (event.stepStatus === "skipped" &&
        !event.reason?.trim() &&
        !event.note?.trim()) {
        throw new TaskTransitionError("Skipping a plan step requires a reason");
    }
    for (const evidenceId of event.stepEvidenceIds ?? []) {
        requireEvidence(task, evidenceId);
    }
    // The observation itself supplied authoritative step links. A later
    // bare ID in an old step update must not pull in a different step's run.
    const nextEvidenceIds = unique([
        ...currentStep.evidenceIds,
        ...(event.stepEvidenceIds ?? []).filter((id) => !unresolvedEvidenceCollision(task, id)),
    ]);
    if (event.stepStatus === "done" &&
        currentStep.evidenceRequired &&
        nextEvidenceIds.length === 0) {
        throw new TaskTransitionError(`Plan step ${currentStep.id} requires evidence before done`);
    }
    // Version 1 is also the model-free structural preflight before new proof is assessed.
    if (event.version === 2 &&
        event.stepStatus === "done" &&
        currentStep.evidenceRequired) {
        validateBoundStepEvidence(task, currentStep, nextEvidenceIds);
    }
    currentStep.status = event.stepStatus;
    currentStep.evidenceIds = nextEvidenceIds;
    if (event.note !== undefined)
        currentStep.note = event.note;
    if (event.stepStatus === "active") {
        currentStep.startedAt ??= event.createdAt;
        task.currentStep = currentStep.text;
        task.nextAction = currentStep.text;
        return;
    }
    currentStep.completedAt = event.createdAt;
    const nextStep = getCurrentOpenStep(task);
    if (nextStep) {
        nextStep.status = "active";
        nextStep.startedAt ??= event.createdAt;
        task.currentStep = nextStep.text;
        task.nextAction = nextStep.text;
        return;
    }
    delete task.currentStep;
    delete task.nextAction;
}
function validateBoundStepEvidence(task, step, evidenceIds) {
    const records = evidenceIds.map((id) => requireEvidence(task, id));
    if (records.some((item) => item.contractVersion !== undefined ||
        item.semanticAssessment?.contractVersion !== undefined) &&
        !records.some((item) => item.passed === true &&
            isActiveAcceptanceEvidence(task, item) &&
            evidenceSupportsTarget(task, item, step))) {
        throw new TaskTransitionError(`Plan step ${step.id} requires passing acceptance evidence assessed for its output; record proof for this target, not reuse unrelated or diagnostic evidence`);
    }
}
function recordScopeSignal(task, event) {
    if (!event.activity && !event.scope)
        return;
    if (!event.activity?.trim()) {
        throw new TaskTransitionError("Scope updates require an activity", "scope_activity_required");
    }
    const scope = event.scope ?? "within_step";
    if ((scope === "scope_change" || scope === "off_plan") &&
        !event.scopeReason?.trim()) {
        throw new TaskTransitionError("Scope change or off-plan activity requires scopeReason", "scope_reason_required");
    }
    if (scope === "scope_change" || scope === "off_plan") {
        task.warnings.push(`${scope}: ${event.activity.trim()} (${event.scopeReason?.trim()})`);
    }
}
function resolveTaskWarnings(task, warnings) {
    for (const warning of warnings) {
        const trimmed = warning.trim();
        if (!trimmed)
            continue;
        const before = task.warnings.length;
        // Acknowledgement permits new explicit links. It must not retroactively
        // validate ambiguous references from the old session.
        if (task.warnings.some((w) => w.startsWith(COLLISION_WARNING) && w.startsWith(trimmed))) {
            for (const evidence of task.evidence) {
                if (evidence.supersedesEvidenceIds?.length)
                    evidence.supersedesEvidenceIds = effectiveSupersedes(task, evidence);
            }
        }
        task.warnings = task.warnings.filter((existing) => existing !== trimmed && !existing.startsWith(trimmed));
        if (task.warnings.length === before) {
            throw new TaskTransitionError(`Warning not found: ${trimmed}`);
        }
    }
}
function validateCurrentStepUpdate(task, currentStep) {
    const openStep = getCurrentOpenStep(task);
    if (openStep && currentStep.trim() !== openStep.text) {
        throw new TaskTransitionError(`Current step must remain ${openStep.id}: ${openStep.text}`);
    }
}
function getActiveStep(task) {
    return task.planSteps.find((step) => step.status === "active");
}
function getCurrentOpenStep(task) {
    return task.planSteps.find((step) => step.status !== "done" && step.status !== "skipped");
}
function validateCompletion(task, evidenceIds, forceReason) {
    const unresolvedBlockers = task.blockers.filter((blocker) => !blocker.resolvedAt);
    if (unresolvedBlockers.length > 0 && !forceReason) {
        throw new TaskTransitionError(`Task ${task.id} has unresolved blockers`);
    }
    const incompleteStep = task.planSteps.find((step) => step.status !== "done" && step.status !== "skipped");
    if (incompleteStep && !forceReason) {
        throw new TaskTransitionError(`Plan step ${incompleteStep.id} is not complete`);
    }
    if (task.evidence.length === 0 && !forceReason)
        throw new TaskTransitionError(`Task ${task.id} has no evidence`);
    const collision = unresolvedEvidenceCollision(task);
    if (collision && !forceReason) {
        throw new TaskTransitionError(`Task ${task.id} needs evidence review: ${collision}`);
    }
    const unresolvedDriftWarning = task.warnings.find((warning) => /^(off_plan|scope_change):/.test(warning));
    if (unresolvedDriftWarning && !forceReason) {
        throw new TaskTransitionError(`Task ${task.id} has unresolved scope drift warning: ${unresolvedDriftWarning}`);
    }
    const selectedEvidence = evidenceIds.length > 0
        ? evidenceIds.map((id) => requireEvidence(task, id))
        : task.evidence;
    const evidence = selectedEvidence.filter((item) => isActiveAcceptanceEvidence(task, item));
    if (!forceReason && evidence.length === 0) {
        throw new TaskTransitionError("Completion requires active acceptance evidence");
    }
    if (!forceReason && evidence.every((item) => item.level === "not_verified")) {
        throw new TaskTransitionError("Completion requires verification stronger than not_verified");
    }
    for (const criterion of task.acceptanceCriteria) {
        if (criterion.status !== "satisfied" &&
            criterion.status !== "skipped" &&
            !forceReason) {
            throw new TaskTransitionError(`Criterion ${criterion.id} is not satisfied`);
        }
        const criterionEvidence = criterion.evidenceIds
            .map((evidenceId) => requireEvidence(task, evidenceId))
            .filter((item) => isActiveAcceptanceEvidence(task, item) &&
            evidenceSupportsTarget(task, item, criterion));
        if (criterion.status === "satisfied" && criterionEvidence.length === 0) {
            throw new TaskTransitionError(`Criterion ${criterion.id} is satisfied without active acceptance evidence`);
        }
        if (criterion.status === "satisfied" &&
            criterionEvidence.some((item) => item.contractVersion === 2) &&
            !criterionEvidence.some((item) => item.passed === true) &&
            !forceReason) {
            throw new TaskTransitionError(`Criterion ${criterion.id} requires passing acceptance evidence assessed for its meaning`);
        }
        if (criterion.status === "satisfied" &&
            !hasFreshCriterionEvidence(task, criterion) &&
            !forceReason) {
            throw new TaskTransitionError(`Criterion ${criterion.id} requires passing acceptance evidence recorded after rework`);
        }
        for (const evidenceItem of criterionEvidence) {
            if (evidenceItem.passed === false && !forceReason) {
                throw new TaskTransitionError(`Criterion ${criterion.id} has failing evidence ${evidenceItem.id}`);
            }
        }
    }
    for (const step of task.planSteps) {
        if (step.status === "done" && step.evidenceRequired && !forceReason)
            validateBoundStepEvidence(task, step, step.evidenceIds);
        const stepEvidence = step.evidenceIds
            .map((evidenceId) => requireEvidence(task, evidenceId))
            .filter((item) => isActiveAcceptanceEvidence(task, item));
        if (step.evidenceRequired &&
            step.status === "done" &&
            step.evidenceIds.length === 0 &&
            !forceReason) {
            throw new TaskTransitionError(`Plan step ${step.id} is done without step evidence`);
        }
        for (const evidenceItem of stepEvidence) {
            validateEvidenceQualityScore(evidenceItem);
            if (evidenceItem.passed === false && !forceReason) {
                throw new TaskTransitionError(`Plan step ${step.id} has failing evidence ${evidenceItem.id}`);
            }
        }
    }
    if (!forceReason) {
        for (const evidenceItem of evidence)
            validateEvidenceQualityScore(evidenceItem);
    }
}
function validateStatusTransition(task, nextStatus, event, blocker) {
    const current = task.status;
    if (current === nextStatus)
        return;
    if (TERMINAL_STATUSES.includes(current)) {
        throw new TaskTransitionError(`Task ${task.id} is ${current} and cannot transition to ${nextStatus}`, "status_transition");
    }
    const allowed = {
        pending: ["active", "cancelled"],
        active: ["blocked", "review", "done", "cancelled"],
        blocked: ["active", "cancelled"],
        review: ["active", "done", "blocked", "cancelled"],
        done: [],
        cancelled: [],
    };
    if (!allowed[current].includes(nextStatus)) {
        throw new TaskTransitionError(`Invalid transition for ${task.id}: ${current} -> ${nextStatus}`, "status_transition");
    }
    if (nextStatus === "done" && event.type === "task.updated") {
        throw new TaskTransitionError("Use task_complete to mark a task done", "status_transition");
    }
    if (nextStatus === "cancelled" &&
        event.type === "task.updated" &&
        !event.reason?.trim()) {
        throw new TaskTransitionError("Cancelling a task requires a reason");
    }
    if (nextStatus === "blocked" && event.type === "task.updated" && !blocker) {
        throw new TaskTransitionError("Blocking a task requires blocker details", "status_transition");
    }
    if (nextStatus === "active" &&
        current === "blocked" &&
        event.type === "task.updated" &&
        !event.reason?.trim()) {
        throw new TaskTransitionError("Unblocking a task requires a reason", "status_transition");
    }
    if (nextStatus === "review" &&
        task.progress === 0 &&
        task.evidence.length === 0 &&
        event.type === "task.updated") {
        throw new TaskTransitionError("Moving to review requires progress or evidence", "status_transition");
    }
}
function applyStatusChange(state, task, status, timestamp) {
    if (status === "active") {
        for (const existing of Object.values(state.tasks)) {
            if (existing.id !== task.id && existing.status === "active")
                existing.status = "pending";
        }
        state.activeTaskId = task.id;
    }
    else if (TERMINAL_STATUSES.includes(status) &&
        state.activeTaskId === task.id) {
        delete state.activeTaskId;
    }
    task.status = status;
    if (status === "done")
        task.progress = 100;
    task.updatedAt = timestamp;
}
function recalculateProgress(task) {
    if (task.status === "done") {
        task.progress = 100;
        return;
    }
    if (task.status === "cancelled")
        return;
    const derived = deriveProgress(task);
    if (derived > task.progress)
        task.progress = derived;
}
function deriveProgress(task) {
    const floor = task.status === "active" ? 1 : 0;
    const planSteps = (task.planSteps ?? []).filter((step) => !step.supersededBy?.length);
    if (planSteps.length > 0) {
        // Deliverable plan-step closure is the dominant, limiting factor for
        // progress: acceptance criteria can be safety invariants unrelated to
        // deliverable completion, and "evidence exists" alone proves nothing
        // about how much deliverable work remains. Neither may pull progress
        // up past what the open plan steps justify.
        const closedSteps = planSteps.filter((step) => step.status === "done" || step.status === "skipped").length;
        const stepRatio = closedSteps / planSteps.length;
        return Math.max(floor, Math.min(99, Math.round(stepRatio * 99)));
    }
    // No plan steps: fall back to the previous criteria/evidence-based logic.
    const scores = [];
    if (task.acceptanceCriteria.length > 0) {
        const closedCriteria = task.acceptanceCriteria.filter((criterion) => criterion.status === "satisfied" || criterion.status === "skipped").length;
        scores.push(closedCriteria / task.acceptanceCriteria.length);
    }
    if (task.evidence.some((evidence) => isActiveAcceptanceEvidence(task, evidence))) {
        scores.push(1);
    }
    if (scores.length === 0)
        return floor;
    const average = scores.reduce((sum, score) => sum + score, 0) / scores.length;
    return Math.max(floor, Math.min(99, Math.round(average * 99)));
}
function getEvidenceRole(evidence) {
    return evidence.role ?? "acceptance";
}
function validateEvidenceSupersession(task, evidence) {
    if (!evidence.supersedesEvidenceIds?.length) {
        if (evidence.supersessionReason) {
            throw new TaskTransitionError("Evidence supersession reason requires supersedes_evidence_ids");
        }
        return;
    }
    if (evidence.passed !== true) {
        throw new TaskTransitionError("Evidence supersession requires a passing replacement");
    }
    if (getEvidenceRole(evidence) !== "acceptance") {
        throw new TaskTransitionError("Evidence supersession requires an acceptance replacement");
    }
    if (!evidence.supersessionReason) {
        throw new TaskTransitionError("Evidence supersession reason is required");
    }
    for (const supersededId of effectiveSupersedes(task, evidence)) {
        if (supersededId === evidence.id) {
            throw new TaskTransitionError("Evidence cannot supersede itself");
        }
        const superseded = requireEvidence(task, supersededId);
        if (superseded.passed !== false) {
            throw new TaskTransitionError(`Evidence ${supersededId} is not failing and cannot be superseded`);
        }
        if (getEvidenceRole(superseded) !== "acceptance") {
            throw new TaskTransitionError(`Evidence ${supersededId} is diagnostic and cannot be superseded`);
        }
        const existingReplacement = task.evidence.find((item) => effectiveSupersedes(task, item).includes(supersededId));
        if (existingReplacement) {
            throw new TaskTransitionError(`Evidence ${supersededId} is already superseded by ${existingReplacement.id}`);
        }
    }
}
export function isEvidenceSuperseded(task, evidenceId) {
    return task.evidence.some((item) => getEvidenceRole(item) === "acceptance" &&
        item.passed === true &&
        Boolean(item.supersessionReason?.trim()) &&
        effectiveSupersedes(task, item).includes(evidenceId));
}
export function hasFreshCriterionEvidence(task, criterion) {
    if (criterion.evidenceBaseline === undefined)
        return true;
    return task.evidence
        .slice(criterion.evidenceBaseline)
        .some((evidence) => criterion.evidenceIds.includes(evidence.id) &&
        evidence.passed === true &&
        isActiveAcceptanceEvidence(task, evidence) &&
        evidenceSupportsTarget(task, evidence, criterion));
}
function isActiveAcceptanceEvidence(task, evidence) {
    return (getEvidenceRole(evidence) === "acceptance" &&
        !isEvidenceSuperseded(task, evidence.id));
}
function validateEvidence(evidence, requireSemanticAssessment, contract, task, stepIds, criterionIds) {
    if (evidence.contractVersion !== undefined &&
        evidence.contractVersion !== 1 &&
        evidence.contractVersion !== 2) {
        throw new TaskTransitionError("Unsupported evidence record contract version");
    }
    if (!evidence.summary.trim())
        throw new TaskTransitionError("Evidence summary is required");
    if (evidence.summary.length > MAX_EVIDENCE_SUMMARY_LENGTH) {
        throw new TaskTransitionError(`Evidence summary exceeds ${MAX_EVIDENCE_SUMMARY_LENGTH} characters; put long output in artifactRefs`);
    }
    for (const reference of evidence.references) {
        if (reference.length > MAX_EVIDENCE_REFERENCE_LENGTH) {
            throw new TaskTransitionError(`Evidence reference exceeds ${MAX_EVIDENCE_REFERENCE_LENGTH} characters; use a shorter artifact path or command reference`);
        }
    }
    for (const artifactRef of evidence.quality.artifactRefs) {
        if (artifactRef.length > MAX_EVIDENCE_REFERENCE_LENGTH) {
            throw new TaskTransitionError(`Evidence artifactRef exceeds ${MAX_EVIDENCE_REFERENCE_LENGTH} characters; use a shorter artifact path`);
        }
    }
    if (evidence.quality.source.length > MAX_EVIDENCE_REFERENCE_LENGTH) {
        throw new TaskTransitionError(`Evidence source exceeds ${MAX_EVIDENCE_REFERENCE_LENGTH} characters`);
    }
    if (evidence.quality.command &&
        evidence.quality.command.length > MAX_EVIDENCE_REFERENCE_LENGTH) {
        throw new TaskTransitionError(`Evidence command exceeds ${MAX_EVIDENCE_REFERENCE_LENGTH} characters; store full command in an artifact if needed`);
    }
    if (evidence.quality.observedOutput &&
        evidence.quality.observedOutput.length > MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH) {
        throw new TaskTransitionError(`Evidence observedOutput exceeds ${MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH} characters; store long logs in artifactRefs`);
    }
    if (evidence.passed === true &&
        evidence.type !== "note" &&
        evidence.level === "not_verified") {
        throw new TaskTransitionError("Passing evidence requires a verification level stronger than not_verified");
    }
    validateEvidenceQualityScore(evidence);
    if (evidence.passed === true) {
        if (evidence.contractVersion === 2 &&
            evidence.semanticAssessment?.contractVersion !== 2 &&
            requireSemanticAssessment) {
            throw new TaskTransitionError("Explicit-target evidence requires a version 2 contract assessment");
        }
        validateEvidenceSemanticAssessment(evidence.semanticAssessment, evidence, requireSemanticAssessment, contract, task, stepIds, criterionIds);
    }
    if (evidence.type !== "note" && evidence.references.length === 0) {
        throw new TaskTransitionError("Evidence requires at least one reference for traceability");
    }
}
export function normalizeEvidenceQuality(quality, evidence) {
    const artifactRefs = quality?.artifactRefs ?? evidence.references ?? [];
    return {
        source: quality?.source?.trim() || evidence.type,
        reproducible: quality?.reproducible ?? artifactRefs.length > 0,
        verifier: quality?.verifier ?? "agent",
        ...(quality?.command ? { command: quality.command.trim() } : {}),
        artifactRefs,
        ...(quality?.observedOutput
            ? { observedOutput: quality.observedOutput.trim() }
            : {}),
    };
}
export function evidenceQualityEqual(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
function validateEvidenceQualityScore(evidence) {
    const issues = getEvidenceQualityIssues(evidence);
    if (issues.length > 0) {
        throw new TaskTransitionError(`Evidence ${evidence.id} failed quality gate: ${issues.join("; ")}`);
    }
}
function getEvidenceQualityIssues(evidence) {
    const issues = [];
    if (!evidence.quality.source.trim())
        issues.push("source is required");
    if (!evidence.quality.reproducible) {
        issues.push(evidence.type === "user_acceptance"
            ? "evidence must be reproducible: cite the recorded reply and describe how to verify it before setting quality.reproducible to true"
            : "evidence must be reproducible");
    }
    if (evidence.quality.artifactRefs.length === 0)
        issues.push("artifactRefs are required");
    if ((evidence.type === "command" ||
        evidence.type === "test" ||
        evidence.type === "dogfood") &&
        !evidence.quality.observedOutput?.trim()) {
        issues.push("observedOutput is required for command/test/dogfood evidence");
    }
    if (evidence.type === "command" && !evidence.quality.command?.trim()) {
        issues.push("command is required for command evidence");
    }
    return issues;
}
function validateEvidenceSemanticAssessment(assessment, evidence, required, contract, task, stepIds, criterionIds) {
    if (!assessment ||
        typeof assessment !== "object" ||
        Array.isArray(assessment)) {
        if (required) {
            throw new TaskTransitionError("Version 2 passing evidence requires a native semantic assessment");
        }
        return;
    }
    validateSemanticProvenance(assessment.provenance, "Evidence semantic assessment");
    if (!isEvidenceSemanticDecision(assessment.decision) ||
        !Array.isArray(assessment.issues) ||
        !assessment.issues.every((issue) => typeof issue === "string")) {
        throw new TaskTransitionError("Evidence semantic assessment shape is invalid");
    }
    if (!isSemanticConfidence(assessment.confidence)) {
        throw new TaskTransitionError("Evidence semantic assessment confidence is invalid");
    }
    if (assessment.issues.some((issue) => !EVIDENCE_SEMANTIC_ISSUES.has(issue)) ||
        new Set(assessment.issues).size !== assessment.issues.length) {
        throw new TaskTransitionError("Evidence semantic assessment has invalid issues");
    }
    if (assessment.decision === "supported" && assessment.issues.length > 0) {
        throw new TaskTransitionError("Supported evidence semantic assessment cannot contain issues");
    }
    if (assessment.decision === "unsupported" && assessment.issues.length === 0) {
        throw new TaskTransitionError("Unsupported evidence semantic assessment requires an issue");
    }
    if (assessment.decision === "uncertain" &&
        !assessment.issues.includes("uncertain")) {
        throw new TaskTransitionError("Uncertain evidence semantic assessment requires the uncertain issue");
    }
    if (assessment.contractVersion !== undefined &&
        assessment.contractVersion !== 1 &&
        assessment.contractVersion !== 2) {
        throw new TaskTransitionError("Unsupported evidence contract version");
    }
    if (assessment.diagnosis &&
        (!assessment.diagnosis.claim?.trim() ||
            !assessment.diagnosis.missingObservation?.trim() ||
            assessment.diagnosis.claim.length > 500 ||
            assessment.diagnosis.missingObservation.length > 1000)) {
        throw new TaskTransitionError("Evidence semantic diagnosis is invalid");
    }
    const structuredPrompt = assessment.provenance.promptVersion === EVIDENCE_PROMPT_VERSION ||
        assessment.provenance.promptVersion === EVIDENCE_RECHECK_PROMPT_VERSION;
    if (assessment.judgments) {
        let derived;
        try {
            derived = deriveEvidenceSemanticResult(assessment.judgments);
        }
        catch {
            throw new TaskTransitionError("Evidence semantic assessment judgments are invalid");
        }
        if (derived.decision !== assessment.decision ||
            derived.confidence !== assessment.confidence ||
            !sameStrings(derived.issues, assessment.issues)) {
            throw new TaskTransitionError("Evidence semantic assessment is inconsistent with its judgments");
        }
    }
    else if (structuredPrompt) {
        throw new TaskTransitionError("Structured evidence semantic assessment requires typed judgments");
    }
    if (assessment.contract) {
        // Upstream single-step contracts are replayed, never newly recorded here.
        const { stepId } = assessment.contract;
        if (stepIds.length > 0 && !stepIds.includes(stepId)) {
            throw new TaskTransitionError("Evidence contract does not target a linked plan step");
        }
        validateEvidenceContract(assessment.contract, stepIds.length === 1
            ? task.planSteps.find((step) => step.id === stepId)
            : undefined, criterionIds);
    }
    else if (structuredPrompt &&
        stepIds.length > 0 &&
        assessment.contractVersion === undefined) {
        throw new TaskTransitionError("Structured evidence semantic assessment requires the linked step contract");
    }
    const expectedHash = hashEvidenceAssessmentInput({
        ...(contract ? { contract } : {}),
        type: evidence.type,
        level: evidence.level,
        summary: evidence.summary,
        references: evidence.references,
        ...(assessment.contract ? { stepContract: assessment.contract } : {}),
        quality: evidence.quality,
    });
    if (assessment.inputHash !== expectedHash ||
        assessment.provenance.inputHash !== expectedHash) {
        throw new TaskTransitionError("Evidence semantic assessment input hash does not match the evidence mutation");
    }
    if (assessment.decision !== "supported" ||
        assessment.confidence < MIN_SEMANTIC_CONFIDENCE) {
        const reason = assessment.decision === "unsupported"
            ? "unsupported: the observed result does not establish the passing claim"
            : "uncertain: could not determine whether the observed result supports the passing claim";
        throw new TaskTransitionError(`Passing evidence failed semantic assessment: ${[reason, ...assessment.issues.filter((issue) => issue !== "uncertain")].join("; ")}. Unsupported claim: ${assessment.diagnosis?.claim ?? evidence.summary}. Missing or contradicting observation: ${assessment.diagnosis?.missingObservation ?? "supply a specific inspected result supporting the targeted step output and linked criterion meanings; references or expectations alone do not establish the claim"}. Inspect retained artifacts; do not replay a consumed paid operation.`);
    }
}
function validateEvidenceContract(contract, linkedStep, criterionIds) {
    if (!contract ||
        typeof contract !== "object" ||
        Array.isArray(contract) ||
        contract.version !== EVIDENCE_CONTRACT_VERSION ||
        typeof contract.id !== "string" ||
        !contract.id.trim() ||
        typeof contract.stepId !== "string" ||
        !contract.stepId.trim() ||
        typeof contract.claim !== "string" ||
        !contract.claim.trim() ||
        typeof contract.observationRequirement !== "string" ||
        !contract.observationRequirement.trim() ||
        !Array.isArray(contract.criterionIds) ||
        !contract.criterionIds.every((value) => typeof value === "string") ||
        !Array.isArray(contract.verificationHints) ||
        !contract.verificationHints.every((value) => typeof value === "string")) {
        throw new TaskTransitionError("Evidence contract is invalid");
    }
    if (!linkedStep)
        return;
    const expected = getStepEvidenceContract(linkedStep);
    if (contract.id !== expected.id ||
        contract.stepId !== expected.stepId ||
        contract.claim !== expected.claim ||
        contract.observationRequirement !== expected.observationRequirement ||
        !sameStrings(contract.criterionIds, expected.criterionIds) ||
        !sameStrings(contract.verificationHints, expected.verificationHints) ||
        (criterionIds.length > 0 &&
            !criterionIds.every((criterionId) => contract.criterionIds.includes(criterionId)))) {
        throw new TaskTransitionError("Evidence contract does not match the linked plan step");
    }
}
function validateSemanticProvenance(provenance, label) {
    const problem = semanticProvenanceProblem(provenance);
    if (!problem)
        return;
    if (problem === "unsupported_version") {
        const value = provenance;
        throw new TaskTransitionError(`Unsupported semantic assessment version: ${String(value.version)}`);
    }
    throw new TaskTransitionError(`${label} provenance is invalid`);
}
function isSemanticCountChoice(value) {
    return value === "one" || value === "multiple" || value === "unclear";
}
function isEvidenceSemanticDecision(value) {
    return (value === "supported" || value === "unsupported" || value === "uncertain");
}
// Callers separately enforce assessment provenance for live requests and replay.
export function matchesEvidence(task, existing, evidence) {
    return (existing.passed === evidence.passed &&
        (existing.passed !== false || !isEvidenceSuperseded(task, existing.id)) &&
        existing.type === evidence.type &&
        getEvidenceRole(existing) === getEvidenceRole(evidence) &&
        existing.level === evidence.level &&
        existing.summary.trim() === evidence.summary.trim() &&
        normalizedReferences(existing.references) ===
            normalizedReferences(evidence.references) &&
        normalizedReferences(existing.supersedesEvidenceIds ?? []) ===
            normalizedReferences(evidence.supersedesEvidenceIds ?? []) &&
        (existing.supersessionReason?.trim() ?? "") ===
            (evidence.supersessionReason?.trim() ?? ""));
}
function findDuplicateEvidence(task, evidence) {
    const matches = (existing) => (!evidence.assessedContract ||
        existing.semanticAssessment?.inputHash ===
            evidence.semanticAssessment?.inputHash) &&
        matchesEvidence(task, existing, evidence);
    return (task.evidence.find((existing) => existing.id === evidence.id && matches(existing)) ?? task.evidence.find(matches));
}
export function normalizedReferences(references) {
    return unique(references.map((reference) => reference.trim()).filter(Boolean))
        .sort()
        .join("\n");
}
function validateEventEnvelope(event) {
    if (event.version !== 1 && event.version !== 2)
        throw new TaskTransitionError(`Unsupported task event version: ${event.version}`);
    if (!event.id.trim())
        throw new TaskTransitionError("Event ID is required");
    if (!event.taskId.trim())
        throw new TaskTransitionError("Event taskId is required");
    if (!event.createdAt.trim())
        throw new TaskTransitionError("Event createdAt is required");
}
function requireTask(state, taskId) {
    const task = state.tasks[taskId];
    if (!task)
        throw new TaskTransitionError(`Task ${taskId} not found`);
    task.planSteps ??= [];
    return task;
}
function requireCriterion(task, criterionId) {
    const criterion = task.acceptanceCriteria.find((item) => item.id === criterionId);
    if (!criterion)
        throw new TaskTransitionError(`Criterion ${criterionId} not found`);
    return criterion;
}
function requireEvidence(task, evidenceId) {
    const evidence = task.evidence.find((item) => item.id === evidenceId);
    if (!evidence)
        throw new TaskTransitionError(`Evidence ${evidenceId} not found`);
    return evidence;
}
function requireStep(task, stepId) {
    const step = task.planSteps.find((item) => item.id === stepId);
    if (!step)
        throw new TaskTransitionError(`Plan step ${stepId} not found`);
    return step;
}
function clampProgress(progress) {
    if (!Number.isFinite(progress))
        throw new TaskTransitionError("Progress must be a finite number");
    return Math.max(0, Math.min(100, Math.round(progress)));
}
function cloneState(state) {
    return structuredClone({ ...state, events: [] });
}
function unique(values) {
    return [...new Set(values)];
}
function unreachable(value) {
    throw new TaskTransitionError(`Unsupported event: ${JSON.stringify(value)}`);
}
