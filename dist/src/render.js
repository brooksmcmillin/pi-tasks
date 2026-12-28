import { handoffRecovery } from "./handoff.js";
import { isAtMaximumDecompositionDepth, } from "./model.js";
import { effectiveSupersedes, getStepEvidenceContract, hasFreshCriterionEvidence, unresolvedEvidenceCollision, } from "./reducer.js";
import { isSupportAction, SUPPORT_ACTIONS } from "./support-actions.js";
const STATUS_ORDER = [
    "active",
    "blocked",
    "review",
    "pending",
    "done",
    "cancelled",
];
const DETAIL_TEXT_MAX = 220;
const DETAIL_REF_MAX = 120;
export function truncateText(text, maxWidth) {
    if (maxWidth <= 0)
        return "";
    if (text.length <= maxWidth)
        return text;
    if (maxWidth === 1)
        return "…";
    return `${text.slice(0, maxWidth - 1)}…`;
}
export function formatStatusText(state, maxWidth = 80) {
    const active = state.activeTaskId
        ? state.tasks[state.activeTaskId]
        : undefined;
    if (!active)
        return undefined;
    const marker = active.status === "blocked"
        ? "blocked"
        : `${active.status} ${active.progress}%`;
    return truncateText(`Task ${active.id} ${marker} - ${active.nextAction ?? active.title}`, maxWidth);
}
export function formatWidgetLines(state, maxWidth = 80) {
    const active = state.activeTaskId
        ? state.tasks[state.activeTaskId]
        : undefined;
    if (!active)
        return undefined;
    const gaps = getVerificationGaps(active);
    const lines = [
        `Active task: ${active.id} ${active.title}`,
        `Progress: ${active.progress}% | ${active.status} | Next: ${active.nextAction ?? "unset"}`,
        `Criteria: ${countCriteria(active, "satisfied")}/${active.acceptanceCriteria.length} satisfied | Evidence: ${active.evidence.length}`,
    ];
    if (active.blockers.some((blocker) => !blocker.resolvedAt)) {
        lines.push(`Blocked: ${active.blockers.find((blocker) => !blocker.resolvedAt)?.reason ?? "unresolved blocker"}`);
    }
    if (gaps.length > 0)
        lines.push(`Gaps: ${gaps.join("; ")}`);
    return lines.slice(0, 5).map((line) => truncateText(line, maxWidth));
}
export function formatTaskList(state, options = {}) {
    const tasks = sortTasks(Object.values(state.tasks), state.activeTaskId).filter((task) => options.includeDone || task.status !== "done");
    const limited = tasks.slice(0, options.limit ?? 20);
    if (limited.length === 0)
        return "No tasks on this branch.";
    const lines = limited.flatMap((task) => {
        const unresolvedBlockerCount = task.blockers.filter((blocker) => !blocker.resolvedAt).length;
        const criteria = `${countCriteria(task, "satisfied")}/${task.acceptanceCriteria.length}`;
        const evidence = options.includeEvidence
            ? ` evidence:${task.evidence.length}`
            : "";
        const blockerText = unresolvedBlockerCount > 0 ? ` blockers:${unresolvedBlockerCount}` : "";
        const summary = `${task.id} [${task.status}] ${task.progress}% criteria:${criteria}${evidence}${blockerText} - ${task.title}`;
        if (!options.includeEvidence)
            return [summary];
        const blockerLines = task.blockers.map((blocker) => `  - blocker ${blocker.id} [${blocker.resolvedAt ? "resolved" : blocker.blockedBy}] ${compactDetail(blocker.reason)}; unblock: ${compactDetail(blocker.neededToUnblock)}`);
        const planSteps = (task.planSteps ?? []).map((step) => `  - ${step.id} step [${step.status}/${step.decompositionStatus}] ${compactDetail(step.text)}; output: ${compactDetail(step.expectedOutput)}${step.parentStepId ? `; parent:${step.parentStepId}` : ""}${step.supersededBy?.length ? `; superseded by:${step.supersededBy.join(",")}` : ""}; atomic:${step.granularityCheck.isAtomic}; planQuality:${step.planQuality.score}${step.planQuality.issues.length ? ` (${compactDetail(step.planQuality.issues.join("; "))})` : ""}${step.evidenceRequired ? "; evidence required" : ""}${step.criterionIds.length ? `; criteria:${step.criterionIds.join(",")}` : ""}${step.evidenceIds.length ? `; evidence:${step.evidenceIds.join(",")}` : ""}`);
        const decisions = task.decisions.map((decision) => `  - ${decision.id} decision [${decision.decidedBy}] ${compactDetail(decision.question)}: ${compactDetail(decision.decision)}${decision.rationale ? `; rationale: ${compactDetail(decision.rationale)}` : ""}`);
        return [
            summary,
            ...task.warnings.map((warning) => `  - warning ${warning}`),
            ...blockerLines,
            ...decisions,
            ...planSteps,
            ...task.acceptanceCriteria.map((criterion) => `  - ${criterion.id} [${criterion.status}] ${compactDetail(criterion.text)}${criterion.evidenceIds.length ? ` evidence:${criterion.evidenceIds.join(",")}` : ""}`),
            ...task.evidence.map((item) => `  - ${item.id} evidence ${item.level} ${item.passed}: ${compactDetail(item.summary)}; source:${compactRef(item.quality.source)}; reproducible:${item.quality.reproducible}; role:${item.role ?? "acceptance"}${formatEvidenceSupersession(task, item)}${item.references.length ? ` (${item.references.map(compactRef).join(", ")})` : ""}`),
        ];
    });
    const warnings = state.warnings.length > 0
        ? ["", "Warnings:", ...state.warnings.map((warning) => `- ${warning}`)]
        : [];
    return [...lines, ...warnings].join("\n");
}
function formatEvidenceSupersession(task, evidence) {
    const supersedes = effectiveSupersedes(task, evidence);
    const supersededBy = task.evidence
        .filter((item) => effectiveSupersedes(task, item).includes(evidence.id))
        .map((item) => item.id);
    return `${supersedes.length ? `; supersedes:${supersedes.join(",")}` : ""}${evidence.supersessionReason ? `; reason:${compactDetail(evidence.supersessionReason)}` : ""}${supersededBy.length ? `; superseded by:${supersededBy.join(",")}` : ""}`;
}
function compactDetail(text) {
    return truncateText(text.replace(/\s+/g, " ").trim(), DETAIL_TEXT_MAX);
}
function compactItems(items, limit = 5) {
    const visible = items.slice(0, limit).map(compactDetail);
    if (items.length > limit)
        visible.push(`${items.length - limit} more; task_list({ include_history: true }) for full details`);
    return visible;
}
function compactWarnings(state, task) {
    const warnings = task?.warnings ?? [];
    const actionable = [
        ...state.warnings,
        ...warnings.filter((warning) => /^(off_plan|scope_change):/.test(warning)),
    ];
    const history = warnings.filter((warning) => !/^(off_plan|scope_change):/.test(warning));
    return compactItems([...actionable, ...history.slice().reverse()], 3);
}
function compactRef(text) {
    return truncateText(text.replace(/\s+/g, " ").trim(), DETAIL_REF_MAX);
}
export function formatTaskFocus(state) {
    const task = state.activeTaskId ? state.tasks[state.activeTaskId] : undefined;
    if (!task)
        return buildTaskResume(state).resumeInstruction;
    const step = (task.planSteps ?? []).find((item) => item.status !== "done" && item.status !== "skipped");
    const lines = [
        `Active task: ${task.id} ${compactDetail(task.title)}`,
        `Status: ${task.status} ${task.progress}%`,
    ];
    if (step) {
        lines.push(`Current step: ${step.id} [${step.status}] ${compactDetail(step.text)}`);
        lines.push(`Granularity: ${step.decompositionStatus}`);
        const correction = semanticCorrection(step);
        if (correction)
            lines.push(correction);
        lines.push(`Atomicity reason: ${compactDetail(step.granularityCheck.reason)}`);
        lines.push(`Plan quality: ${step.planQuality.score}${step.planQuality.issues.length ? ` (${compactDetail(step.planQuality.issues.join("; "))})` : ""}`);
        if (step.parentStepId)
            lines.push(`Parent step: ${step.parentStepId}`);
        lines.push(`Expected output: ${compactDetail(step.expectedOutput)}`);
        const evidenceContract = getStepEvidenceContract(step);
        lines.push(`Evidence slot: ${evidenceContract.id}`);
        lines.push(`Claim: ${compactDetail(evidenceContract.claim)}`);
        lines.push(`Observation required: ${compactDetail(evidenceContract.observationRequirement)}`);
        lines.push(`Evidence: ${step.evidenceIds.length ? step.evidenceIds.join(",") : "none"}${step.evidenceRequired ? " (required)" : ""}`);
        if (step.criterionIds.length > 0) {
            lines.push(`Linked criteria: ${step.criterionIds.join(",")}`);
        }
        if (step.allowedActions.length > 0) {
            lines.push(`Allowed actions: ${step.allowedActions.map(compactRef).join(", ")}`);
        }
        if (isAtMaximumDecompositionDepth(step)) {
            lines.push(`Next allowed action: task_update ${step.id} to blocked; maximum decomposition depth reached`);
        }
    }
    else {
        lines.push("Current step: none open");
    }
    const resume = buildTaskResume(state);
    lines.push(`Recommended tool: ${resume.recommendedTool}`);
    lines.push(`Next allowed actions: ${resume.nextAllowedActions.join(", ")}`);
    lines.push("Review findings: use task_rework for in-scope remediation; do not force-complete known gaps.");
    if (resume.verificationGaps.length > 0)
        lines.push(`Gaps: ${resume.verificationGaps.join("; ")}`);
    if (resume.warnings.length > 0) {
        lines.push("Warnings:", ...resume.warnings.map((warning) => `- ${warning}`));
    }
    return lines.join("\n");
}
export function buildTaskResume(state) {
    const task = state.activeTaskId ? state.tasks[state.activeTaskId] : undefined;
    if (!task) {
        const hasTasks = Object.keys(state.tasks).length > 0;
        return {
            mode: "planning",
            recommendedTool: "task_plan",
            blockedTools: ["task_update", "task_evidence", "task_complete"],
            minimumParams: getTaskPlanRecoveryParams(),
            currentStepLineage: [],
            evidenceIds: [],
            criterionIds: [],
            allowedActions: [],
            nextAllowedActions: withSupportActions(hasTasks
                ? ["task_plan", "task_list", "task_rework", "task_decision"]
                : ["task_plan"]),
            verificationGaps: [],
            blockers: [],
            decisions: [],
            warnings: compactWarnings(state),
            resumeInstruction: hasTasks
                ? "No active pi-tasks task. Use task_list to find an existing task, then task_rework with findings and remediation steps when review discovers gaps (including done tasks). Create a new objective with task_plan only when needed."
                : "No active pi-tasks task. Create one with task_plan before implementation work.",
        };
    }
    const step = getCurrentOpenStep(task);
    const gaps = getVerificationGaps(task);
    const blockers = task.blockers
        .filter((blocker) => !blocker.resolvedAt)
        .map((blocker) => `${blocker.id}: ${compactDetail(blocker.reason)}`);
    const decisions = task.decisions
        .slice(-3)
        .map((decision) => `${decision.id}: ${compactDetail(decision.question)} -> ${compactDetail(decision.decision)}`);
    const reviewCollision = !step && unresolvedEvidenceCollision(task);
    const mode = getExecutionMode(task, step, blockers.length > 0 || Boolean(reviewCollision), gaps);
    const recommendedTool = getRecommendedTool(mode, step);
    const nextAllowedActions = withSupportActions([
        recommendedTool,
        ...(step ? getNextAllowedActions(step, mode === "blocked") : []),
        "task_rework",
        ...(step ? ["task_replan"] : []),
        "task_decision",
    ]);
    return {
        ...(state.activeTaskId ? { activeTaskId: state.activeTaskId } : {}),
        ...(task.handoff?.length ? { handoff: handoffRecovery(task.handoff) } : {}),
        taskId: task.id,
        title: compactDetail(task.title),
        status: task.status,
        progress: task.progress,
        mode,
        recommendedTool,
        blockedTools: getBlockedTools(mode),
        minimumParams: getMinimumParams(task, step, recommendedTool),
        ...(step
            ? {
                currentStepId: step.id,
                currentStepText: compactDetail(step.text),
                currentStepLineage: getStepLineage(task, step),
                expectedOutput: compactDetail(step.expectedOutput),
                evidenceRequired: step.evidenceRequired,
                evidenceContract: structuredClone(getStepEvidenceContract(step)),
                evidenceIds: [...step.evidenceIds],
                criterionIds: [...step.criterionIds],
                allowedActions: step.allowedActions.map(compactRef),
            }
            : {
                currentStepLineage: [],
                evidenceIds: [],
                criterionIds: [],
                allowedActions: [],
            }),
        nextAllowedActions,
        verificationGaps: compactItems(gaps),
        blockers: compactItems(blockers, 3),
        decisions,
        warnings: compactWarnings(state, task),
        resumeInstruction: buildResumeInstruction(task, step, gaps, nextAllowedActions),
    };
}
export function formatTaskResume(state) {
    const resume = buildTaskResume(state);
    const lines = ["pi-tasks resume"];
    if (!resume.taskId) {
        lines.push(`Instruction: ${resume.resumeInstruction}`);
        return lines.join("\n");
    }
    lines.push(`Task: ${resume.taskId} [${resume.status}] ${resume.progress}% - ${resume.title}`);
    if (resume.handoff) {
        lines.push(`Before execution: ${resume.handoff.nextAction}`);
        lines.push(`Historical handoff (lane nextAction is not actionable): ${JSON.stringify(resume.handoff.lanes)}`);
        lines.push(resume.handoff.instruction);
    }
    if (resume.mode)
        lines.push(`Mode: ${resume.mode}`);
    if (resume.recommendedTool) {
        lines.push(`Do now: ${resume.recommendedTool}`);
    }
    if (resume.blockedTools && resume.blockedTools.length > 0) {
        lines.push(`Do not call: ${resume.blockedTools.join(", ")}`);
    }
    if (resume.currentStepId) {
        lines.push(`Current step: ${resume.currentStepId} ${resume.currentStepText ?? ""}`);
        if (resume.currentStepLineage.length > 0) {
            lines.push(`Lineage: ${resume.currentStepLineage.map((step) => `${step.id}:${step.decompositionStatus}`).join(" > ")}`);
        }
        if (resume.expectedOutput) {
            lines.push(`Expected output: ${resume.expectedOutput}`);
        }
        if (resume.evidenceContract) {
            lines.push(`Evidence slot: ${resume.evidenceContract.id}`);
            lines.push(`Claim: ${compactDetail(resume.evidenceContract.claim)}`);
            lines.push(`Observation required: ${compactDetail(resume.evidenceContract.observationRequirement)}`);
        }
        lines.push(`Evidence: ${resume.evidenceIds.length ? resume.evidenceIds.join(",") : "none"}${resume.evidenceRequired ? " (required)" : ""}`);
        if (resume.criterionIds.length > 0) {
            lines.push(`Linked criteria: ${resume.criterionIds.join(",")}`);
        }
        if (resume.allowedActions.length > 0) {
            lines.push(`Allowed actions: ${resume.allowedActions.join(", ")}`);
        }
    }
    else {
        lines.push("Current step: none open");
    }
    if (resume.minimumParams) {
        lines.push(`Minimum params: ${formatMinimumParams(resume.minimumParams)}`);
    }
    lines.push(`Next allowed actions: ${resume.nextAllowedActions.join(", ")}`);
    if (resume.verificationGaps.length > 0) {
        lines.push(`Cannot complete yet: ${resume.verificationGaps.join("; ")}`);
    }
    if (resume.blockers.length > 0) {
        lines.push(`Blockers: ${resume.blockers.join("; ")}`);
    }
    if (resume.decisions.length > 0) {
        lines.push(`Recent decisions: ${resume.decisions.join("; ")}`);
    }
    if (resume.warnings.length > 0) {
        lines.push(`Warnings: ${resume.warnings.join("; ")}`);
    }
    lines.push(`Instruction: ${resume.resumeInstruction}`);
    return lines.join("\n");
}
export function formatTaskReceipt(state, previous, affectedTaskId) {
    const resume = buildTaskResume(state);
    const before = previous ? buildTaskResume(previous) : undefined;
    const affected = affectedTaskId && affectedTaskId !== resume.taskId
        ? state.tasks[affectedTaskId]
        : undefined;
    const affectedLines = affected
        ? [
            `Affected task: ${affected.id} [${affected.status}] ${affected.progress}% (not active)`,
            ...(affected.status === "done" || affected.status === "cancelled"
                ? []
                : taskChanges(affected, previous?.tasks[affected.id])),
            "Retained history: task_list({ include_history: true })",
        ]
        : [];
    if (!previous ||
        !resume.taskId ||
        !before?.taskId ||
        before.taskId !== resume.taskId)
        return [...affectedLines, formatTaskResume(state)].join("\n");
    const task = state.tasks[resume.taskId];
    const priorTask = previous.tasks[before.taskId];
    if (!task || !priorTask)
        return [...affectedLines, formatTaskResume(state)].join("\n");
    const lines = [
        ...affectedLines,
        `Task: ${resume.taskId} [${resume.status}] ${resume.progress}%`,
        `Current step: ${resume.currentStepId ?? "none open"}`,
        `Mode: ${resume.mode} | Do now: ${resume.recommendedTool}`,
    ];
    if (resume.blockedTools?.length)
        lines.push(`Do not call: ${resume.blockedTools.join(", ")}`);
    lines.push(`Next allowed actions: ${resume.nextAllowedActions.join(", ")}`);
    if (resume.currentStepId !== before.currentStepId ||
        resume.currentStepText !== before.currentStepText ||
        resume.expectedOutput !== before.expectedOutput ||
        JSON.stringify(resume.allowedActions) !==
            JSON.stringify(before.allowedActions) ||
        JSON.stringify(resume.criterionIds) !== JSON.stringify(before.criterionIds)) {
        if (resume.currentStepText)
            lines.push(`Step: ${resume.currentStepText}`);
        if (resume.expectedOutput)
            lines.push(`Expected output: ${resume.expectedOutput}`);
        if (resume.criterionIds.length)
            lines.push(`Linked criteria: ${resume.criterionIds.join(",")}`);
    }
    if (JSON.stringify(resume.minimumParams) !==
        JSON.stringify(before.minimumParams)) {
        lines.push(`Minimum params: ${formatMinimumParams(resume.minimumParams ?? {})}`);
    }
    if (resume.resumeInstruction !== before.resumeInstruction)
        lines.push(`Instruction: ${resume.resumeInstruction}`);
    lines.push(...taskChanges(task, priorTask));
    const newWarnings = addedItems("New replay warnings", state.warnings, previous.warnings);
    if (newWarnings)
        lines.push(newWarnings);
    lines.push("Full contract: task_resume / task_focus; retained history: task_list({ include_history: true })");
    return lines.join("\n");
}
// Diff full lists before bounding display so a new constraint beyond the old cap is visible.
function addedItems(label, current, old = []) {
    const known = new Set(old);
    const added = current.filter((item) => !known.has(item));
    return added.length
        ? `${label}: ${compactItems(added).join("; ")}`
        : undefined;
}
function taskChanges(task, previous) {
    const blockers = (value) => (value?.blockers ?? [])
        .filter((item) => !item.resolvedAt)
        .map((item) => `${item.id}: ${item.reason}; unblock: ${item.neededToUnblock}`);
    const failures = (value) => (value?.evidence ?? [])
        .filter((item) => item.passed === false)
        .map((item) => `${item.id}: ${item.summary}`);
    return [
        addedItems("New gaps", getVerificationGaps(task), previous ? getVerificationGaps(previous) : []),
        addedItems("New blockers", blockers(task), blockers(previous)),
        addedItems("New warnings", task.warnings, previous?.warnings),
        addedItems("New failed checks", failures(task), failures(previous)),
    ].filter((line) => line !== undefined);
}
export function formatTaskNext(state) {
    const resume = buildTaskResume(state);
    const lines = ["pi-tasks next"];
    if (!resume.taskId) {
        lines.push("Mode: planning");
        lines.push("Do now: task_plan");
        lines.push("Do not call: task_update, task_evidence, task_complete");
        lines.push(`Always allowed: ${SUPPORT_ACTIONS.join(", ")}`);
        lines.push(`Minimum params: ${formatMinimumParams(resume.minimumParams ?? {})}`);
        lines.push(`Stop condition: ${resume.resumeInstruction}`);
        return lines.join("\n");
    }
    lines.push(`Task: ${resume.taskId} - ${resume.title}`);
    lines.push(`Mode: ${resume.mode ?? "executing"}`);
    lines.push(`Recommended tool: ${resume.recommendedTool ?? resume.nextAllowedActions[0] ?? "task_resume"}`);
    lines.push(`Always allowed: ${SUPPORT_ACTIONS.join(", ")}`);
    if (resume.currentStepId) {
        lines.push(`Current step lock: ${resume.currentStepId}`);
    }
    if (resume.evidenceContract && resume.mode === "verifying") {
        lines.push(`Evidence slot: ${resume.evidenceContract.id}`);
        lines.push(`Claim: ${compactDetail(resume.evidenceContract.claim)}`);
        lines.push(`Observation required: ${compactDetail(resume.evidenceContract.observationRequirement)}`);
    }
    if (resume.minimumParams) {
        lines.push(`Minimum params: ${formatMinimumParams(resume.minimumParams)}`);
    }
    if (resume.blockedTools && resume.blockedTools.length > 0) {
        lines.push(`Do not call: ${resume.blockedTools.join(", ")}`);
    }
    lines.push(`Next allowed actions: ${resume.nextAllowedActions.join(", ")}`);
    lines.push("Review findings: task_rework is the explicit remediation path, even when completion is recommended.");
    lines.push(`Stop condition: ${resume.resumeInstruction}`);
    if (resume.verificationGaps.length > 0) {
        lines.push(`Gaps: ${resume.verificationGaps.join("; ")}`);
    }
    return lines.join("\n");
}
export function getVerificationGaps(task) {
    const gaps = [];
    if (unresolvedEvidenceCollision(task))
        gaps.push("evidence ID collision needs review");
    const incompleteStep = (task.planSteps ?? []).find((step) => step.status !== "done" && step.status !== "skipped");
    if (incompleteStep)
        gaps.push(`${incompleteStep.id} step pending`);
    for (const step of task.planSteps ?? []) {
        if (step.status !== "done" &&
            step.status !== "skipped" &&
            step.decompositionStatus !== "atomic") {
            gaps.push(`${step.id} needs breakdown`);
        }
    }
    for (const step of task.planSteps ?? []) {
        if (step.evidenceRequired &&
            step.status === "done" &&
            step.evidenceIds.length === 0) {
            gaps.push(`${step.id} lacks evidence`);
        }
    }
    for (const criterion of task.acceptanceCriteria) {
        if (criterion.status !== "satisfied" && criterion.status !== "skipped")
            gaps.push(`${criterion.id} pending`);
        if (criterion.status === "satisfied" &&
            (!hasActiveAcceptanceEvidence(task, criterion.evidenceIds) ||
                !hasFreshCriterionEvidence(task, criterion))) {
            gaps.push(`${criterion.id} lacks acceptance evidence`);
        }
    }
    const activeAcceptanceEvidence = task.evidence.filter((evidence) => hasActiveAcceptanceEvidence(task, [evidence.id]));
    if (activeAcceptanceEvidence.length === 0)
        gaps.push("no acceptance evidence");
    if (activeAcceptanceEvidence.length > 0 &&
        activeAcceptanceEvidence.every((evidence) => evidence.level === "not_verified")) {
        gaps.push("only not_verified acceptance evidence");
    }
    return gaps;
}
function hasActiveAcceptanceEvidence(task, evidenceIds) {
    return evidenceIds.some((evidenceId) => {
        const evidence = task.evidence.find((item) => item.id === evidenceId);
        if (!evidence || (evidence.role ?? "acceptance") !== "acceptance") {
            return false;
        }
        return !task.evidence.some((replacement) => (replacement.role ?? "acceptance") === "acceptance" &&
            replacement.passed === true &&
            Boolean(replacement.supersessionReason?.trim()) &&
            effectiveSupersedes(task, replacement).includes(evidenceId));
    });
}
function getCurrentOpenStep(task) {
    return task.planSteps.find((step) => step.status !== "done" && step.status !== "skipped");
}
function withSupportActions(actions) {
    return unique([...actions, ...SUPPORT_ACTIONS]);
}
function unique(values) {
    return [...new Set(values.filter(Boolean))];
}
function getNextAllowedActions(step, hasBlockers) {
    // Read-only support remains available even when execution is blocked.
    if (hasBlockers || isAtMaximumDecompositionDepth(step)) {
        return withSupportActions(["task_update"]);
    }
    if (step.decompositionStatus !== "atomic") {
        return withSupportActions([
            "task_decompose",
            "task_decision",
            "task_update",
        ]);
    }
    if (step.evidenceRequired && step.evidenceIds.length === 0) {
        return withSupportActions([
            ...step.allowedActions,
            "task_verify_step",
            "task_evidence",
            "task_evidence_batch",
        ].filter(Boolean));
    }
    return withSupportActions([
        "task_update",
        "task_evidence",
        "task_evidence_batch",
        ...step.allowedActions,
    ].filter(Boolean));
}
function getExecutionMode(task, step, hasBlockers, gaps) {
    if (hasBlockers || task.status === "blocked")
        return "blocked";
    if (!step)
        return gaps.length > 0 ? "verifying" : "completing";
    if (isAtMaximumDecompositionDepth(step))
        return "blocked";
    if (step.decompositionStatus !== "atomic")
        return "decomposing";
    if (step.evidenceRequired && step.evidenceIds.length === 0)
        return "verifying";
    return "executing";
}
function getRecommendedTool(mode, step) {
    if (mode === "planning")
        return "task_plan";
    if (mode === "blocked")
        return "task_update";
    if (mode === "decomposing") {
        return step && isAtMaximumDecompositionDepth(step)
            ? "task_update"
            : "task_decompose";
    }
    if (mode === "verifying")
        return step ? "task_verify_step" : "task_evidence";
    if (mode === "completing")
        return "task_complete";
    return step?.allowedActions[0] ?? "task_update";
}
function getBlockedTools(mode) {
    const blocked = getBlockedToolsForMode(mode);
    // Support actions must never be blocked, no matter the mode - they are
    // always-admissible reads/searches/discovery, not mutating task tools.
    return blocked.filter((tool) => !isSupportAction(tool));
}
function getBlockedToolsForMode(mode) {
    if (mode === "planning")
        return ["task_update", "task_evidence", "task_complete"];
    if (mode === "blocked")
        return ["task_complete", "task_decompose"];
    if (mode === "decomposing")
        return ["task_update done", "task_complete"];
    if (mode === "verifying")
        return ["task_update done", "task_complete"];
    if (mode === "completing")
        return ["task_plan", "task_decompose"];
    return ["task_complete"];
}
function getMinimumParams(task, step, recommendedTool) {
    if (recommendedTool === "task_decompose" && step) {
        return {
            task_id: task.id,
            step_id: step.id,
            reason: "<why this step needs decomposition>",
            child_steps: [recoveryPlanStep(), recoveryPlanStep()],
        };
    }
    if (recommendedTool === "task_update" &&
        step &&
        isAtMaximumDecompositionDepth(step)) {
        return {
            task_id: task.id,
            status: "blocked",
            blocker: {
                reason: `Plan step ${step.id} remains non-atomic at maximum decomposition depth`,
                blockedBy: "ambiguity",
                neededToUnblock: "Create a flat successor task carrying the remaining scope and existing evidence references",
            },
        };
    }
    if (recommendedTool === "task_evidence") {
        const contract = step ? getStepEvidenceContract(step) : undefined;
        return {
            task_id: task.id,
            ...recoveryEvidenceFields(),
            passed: "unknown",
            step_ids: step ? [step.id] : [],
            criterion_ids: step?.criterionIds ??
                task.acceptanceCriteria
                    .filter((criterion) => criterion.status !== "satisfied" &&
                    criterion.status !== "skipped")
                    .map((criterion) => criterion.id),
            ...(contract
                ? {
                    summary: `<actual observed result establishing: ${compactDetail(contract.claim)}>`,
                }
                : {}),
            references: ["<artifact path or command>"],
        };
    }
    if (recommendedTool === "task_verify_step" && step) {
        return {
            task_id: task.id,
            step_id: step.id,
            ...recoveryEvidenceFields(),
            summary: `<actual observed result establishing: ${compactDetail(getStepEvidenceContract(step).claim)}>`,
            references: ["<artifact path or command>"],
        };
    }
    if (recommendedTool === "task_update" &&
        (task.status === "blocked" ||
            task.blockers.some((blocker) => !blocker.resolvedAt))) {
        return {
            task_id: task.id,
            status: "active",
            reason: "<how the blocker was resolved>",
        };
    }
    if (recommendedTool === "task_update" && !step) {
        const warning = unresolvedEvidenceCollision(task);
        if (warning)
            return { task_id: task.id, resolve_warnings: [warning] };
    }
    if (recommendedTool === "task_update" && step) {
        return {
            task_id: task.id,
            step_id: step.id,
            step_status: "done",
            step_evidence_ids: ["<evidence id>"],
        };
    }
    if (recommendedTool === "task_complete") {
        return {
            task_id: task.id,
            summary: "<verified completion summary>",
            evidence_ids: task.evidence.map((evidence) => evidence.id),
        };
    }
    return { task_id: task.id };
}
// These are public argument scaffolds, not assessed plans or verification evidence.
export function recoveryPlanStep() {
    return {
        text: "<bounded deliverable requiring implementation>",
        expectedOutput: "<observable result and focused verification>",
        allowedActions: ["<bounded implementation and verification actions>"],
        evidenceRequired: true,
    };
}
function recoveryEvidenceFields() {
    return {
        type: "note",
        level: "not_verified",
        summary: "<replace with observed verification summary>",
        quality: {
            source: "<evidence source>",
            reproducible: false,
            verifier: "agent",
            command: "<actual command or verification action>",
            artifactRefs: ["<existing artifact or command reference>"],
            observedOutput: "<actual observed output; do not invent evidence>",
        },
    };
}
export function getTaskPlanRecoveryParams() {
    return {
        title: "<short task title>",
        objective: "<bounded objective>",
        acceptance_criteria: ["<verifiable criterion>"],
        plan_steps: [recoveryPlanStep()],
        activate: true,
    };
}
function formatMinimumParams(params) {
    return JSON.stringify(params);
}
function getStepLineage(task, step) {
    const lineage = [];
    let current = step;
    while (current) {
        lineage.unshift({
            id: current.id,
            text: compactDetail(current.text),
            status: current.status,
            decompositionStatus: current.decompositionStatus,
        });
        if (!current.parentStepId)
            break;
        const parent = task.planSteps.find((candidate) => candidate.id === current?.parentStepId);
        if (!parent) {
            lineage.unshift({
                id: current.parentStepId,
                text: "decomposed parent step",
                status: "done",
                decompositionStatus: "breaking_down",
            });
            break;
        }
        current = parent;
    }
    return lineage;
}
function semanticCorrection(step) {
    return (step.semanticAssessment?.issues ?? [])
        .filter((issue) => /^(Independent outcomes|Missing context|Smallest correction):/.test(issue))
        .slice(0, 3)
        .map((issue) => truncateText(issue, 700))
        .join("\n");
}
function buildResumeInstruction(task, step, gaps, nextAllowedActions) {
    if (task.status === "blocked") {
        return "Resolve the blocker with task_update before continuing execution. task_rework can record remediation but does not resolve blockers.";
    }
    if (!step && unresolvedEvidenceCollision(task)) {
        return "Review the recovered evidence links, then acknowledge the collision with task_update.resolve_warnings.";
    }
    if (!step) {
        return gaps.length > 0
            ? "No open step remains, but verification gaps remain. Use task_evidence for verification or task_rework with findings and remediation steps for missing implementation. Do not force-complete known gaps."
            : "No open step remains. Use task_complete only if implementation is verified; if review finds gaps, use task_rework with findings and remediation steps without requesting permission for in-scope repairs.";
    }
    if (step.decompositionStatus !== "atomic") {
        return isAtMaximumDecompositionDepth(step)
            ? `Block ${step.id} with task_update instead of decomposing again; carry the remaining scope and existing evidence references into an explicitly planned flat successor task.`
            : `For compound work, decompose ${step.id}. If already simple, use task_update with step_id and step_granularity_check (reason and all flags true) to classify it without inventing children. Do not execute or mark it done until atomic.${semanticCorrection(step) ? `\n${semanticCorrection(step)}` : ""}`;
    }
    if (step.evidenceRequired && step.evidenceIds.length === 0) {
        return step.granularityCheck.unit === "deliverable"
            ? `Resume ${step.id} within bounded scope: ${step.granularityCheck.boundedScope}. Verification: ${step.granularityCheck.verificationPlan}. Use task_evidence_batch for the required checks and final verify_step entry, or task_verify_step for a single proof.`
            : `Resume ${step.id} by performing one allowed action, then use task_verify_step to record passing evidence and advance atomically.`;
    }
    return `Resume ${step.id} with ${nextAllowedActions.join(" or ")}; keep ordered step progression.`;
}
function countCriteria(task, status) {
    return task.acceptanceCriteria.filter((criterion) => criterion.status === status).length;
}
function sortTasks(tasks, activeTaskId) {
    return [...tasks].sort((a, b) => {
        if (a.id === activeTaskId)
            return -1;
        if (b.id === activeTaskId)
            return 1;
        const statusDelta = STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
        if (statusDelta !== 0)
            return statusDelta;
        return a.createdAt.localeCompare(b.createdAt);
    });
}
