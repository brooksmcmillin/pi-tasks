import type { EvidenceContract } from "./evidence-contract.ts";
import type { handoffRecovery, OrchestrationHandoff } from "./handoff.ts";
export declare const TASK_EVENT_CUSTOM_TYPE = "pi-tasks:event";
export declare const TASK_SNAPSHOT_CUSTOM_TYPE = "pi-tasks:snapshot";
export type TaskStatus = "pending" | "active" | "blocked" | "review" | "done" | "cancelled";
export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TaskStepStatus = "pending" | "active" | "done" | "skipped";
export type TaskStepGranularityStatus = "needs_breakdown" | "breaking_down" | "atomic" | "deferred";
export declare const MAX_DECOMPOSITION_DEPTH = 4;
export declare const MAX_EVIDENCE_SUMMARY_LENGTH = 500;
export declare const MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH = 1000;
export declare const MAX_EVIDENCE_REFERENCE_LENGTH = 300;
export type VerificationLevel = "not_verified" | "static_read" | "unit_test" | "integration_test" | "e2e_smoke" | "release_grade_e2e" | "pi_dogfood" | "external_unverified";
export type EvidenceType = "test" | "command" | "review" | "file" | "commit" | "dogfood" | "user_acceptance" | "external" | "note";
export type EvidenceRole = "acceptance" | "diagnostic";
export declare const SEMANTIC_ASSESSMENT_VERSION = 1;
export type SemanticAssessmentStrategy = "pi_classifier" | "pi_chat" | "omp_ephemeral";
export interface SemanticAssessmentProvenance {
    version: typeof SEMANTIC_ASSESSMENT_VERSION;
    strategy: SemanticAssessmentStrategy;
    provider: string;
    model: string;
    promptVersion: string;
    inputHash: string;
    assessedAt: string;
}
export interface SemanticBooleanJudgment {
    value: boolean;
    confidence: number;
}
export interface SemanticChoiceJudgment<TChoice extends "one" | "multiple" | "unclear"> {
    value: TChoice;
    confidence: number;
}
export type PlanSemanticDecision = "atomic" | "needs_breakdown" | "rejected";
export interface PlanSemanticDiagnosis {
    independentOutcomes: string[];
    missingContext: string[];
    correction: string;
}
export interface SemanticStepRecheck {
    provenance: SemanticAssessmentProvenance;
}
export interface StepSemanticAssessment {
    index: number;
    inputHash: string;
    decision: PlanSemanticDecision;
    specific: SemanticBooleanJudgment;
    actionCount: SemanticChoiceJudgment<"one" | "multiple" | "unclear">;
    outputCount: SemanticChoiceJudgment<"one" | "multiple" | "unclear">;
    verificationCount: SemanticChoiceJudgment<"one" | "multiple" | "unclear">;
    hiddenSubtasks: SemanticBooleanJudgment;
    confidence: number;
    issues: string[];
    diagnosis?: PlanSemanticDiagnosis;
    recheck?: SemanticStepRecheck;
}
export interface PlanSemanticAssessment {
    descriptiveContextVersion?: 1;
    provenance: SemanticAssessmentProvenance;
    steps: StepSemanticAssessment[];
}
export type EvidenceSemanticDecision = "supported" | "unsupported" | "uncertain";
export declare const EVIDENCE_CONTRACT_VERSION = 1;
export interface StepEvidenceContract {
    version: typeof EVIDENCE_CONTRACT_VERSION;
    id: string;
    stepId: string;
    claim: string;
    observationRequirement: string;
    criterionIds: string[];
    verificationHints: string[];
}
export interface EvidenceSemanticJudgments {
    actualObservation: SemanticBooleanJudgment;
    sourceTraceable: SemanticBooleanJudgment;
    claimSupported: SemanticBooleanJudgment;
    contradictionFree: SemanticBooleanJudgment;
}
export interface EvidenceSemanticAssessment {
    contractVersion?: 1 | 2;
    diagnosis?: {
        claim: string;
        missingObservation: string;
    };
    provenance: SemanticAssessmentProvenance;
    inputHash: string;
    decision: EvidenceSemanticDecision;
    confidence: number;
    issues: string[];
    contract?: StepEvidenceContract;
    judgments?: EvidenceSemanticJudgments;
}
export interface TaskEvidence {
    /** Includes model-free failure/unknown authoring; omission preserves legacy replay. */
    contractVersion?: 1 | 2;
    /** Derived from the assessed event targets; never authored by evidence callers. */
    assessedContract?: EvidenceContract;
    id: string;
    taskId: string;
    type: EvidenceType;
    role?: EvidenceRole;
    level: VerificationLevel;
    summary: string;
    passed: boolean | "unknown";
    references: string[];
    quality: EvidenceQuality;
    supersedesEvidenceIds?: string[];
    supersessionReason?: string;
    createdAt: string;
    semanticAssessment?: EvidenceSemanticAssessment;
}
export interface EvidenceQuality {
    source: string;
    reproducible: boolean;
    verifier: "agent" | "tool" | "user" | "external";
    command?: string;
    artifactRefs: string[];
    observedOutput?: string;
}
export interface AcceptanceCriterion {
    /** Evidence before this append-only index cannot re-verify a reworked criterion. */
    evidenceBaseline?: number;
    id: string;
    text: string;
    status: "pending" | "satisfied" | "failed" | "skipped";
    evidenceIds: string[];
    note?: string;
}
export interface TaskDecision {
    id: string;
    taskId: string;
    question: string;
    decision: string;
    decidedBy: "user" | "agent";
    rationale?: string;
    impact?: string;
    createdAt: string;
}
export interface TaskBlocker {
    id: string;
    taskId: string;
    reason: string;
    blockedBy: "user" | "external" | "environment" | "dependency" | "ambiguity";
    neededToUnblock: string;
    since: string;
    resolvedAt?: string;
}
export interface TaskStep {
    /** Retired planning entry; replacement steps retain its acceptance obligations. */
    supersededBy?: string[];
    id: string;
    taskId: string;
    text: string;
    expectedOutput: string;
    status: TaskStepStatus;
    decompositionStatus: TaskStepGranularityStatus;
    granularityCheck: TaskGranularityCheck;
    parentStepId?: string;
    childStepIds: string[];
    depth: number;
    evidenceIds: string[];
    criterionIds: string[];
    evidenceRequired: boolean;
    allowedActions: string[];
    planQuality: PlanQuality;
    evidenceContract?: StepEvidenceContract;
    semanticAssessment?: StepSemanticAssessment;
    note?: string;
    startedAt?: string;
    completedAt?: string;
}
export declare function isAtMaximumDecompositionDepth(step: Pick<TaskStep, "decompositionStatus" | "depth">): boolean;
export interface TaskStepInput {
    text: string;
    expectedOutput: string;
    criterionIds?: string[];
    criterionRefs?: number[];
    evidenceRequired?: boolean;
    allowedActions?: string[];
    decompositionStatus?: TaskStepGranularityStatus;
    granularityCheck?: TaskGranularityCheck;
    planQuality?: PlanQuality;
}
export interface PlanQuality {
    score: number;
    issues: string[];
}
export interface TaskGranularityCheck {
    unit?: "action" | "deliverable";
    boundedScope?: string;
    verificationPlan?: string;
    isAtomic: boolean;
    reason: string;
    canBeDoneInOneAgentAction: boolean;
    hasSingleObservableOutput: boolean;
    hasSingleVerificationMethod: boolean;
    hasNoHiddenSubtasks: boolean;
}
export interface Task {
    handoff?: OrchestrationHandoff[];
    id: string;
    title: string;
    objective: string;
    status: TaskStatus;
    priority: TaskPriority;
    progress: number;
    currentStep?: string;
    nextAction?: string;
    planSteps: TaskStep[];
    acceptanceCriteria: AcceptanceCriterion[];
    evidence: TaskEvidence[];
    decisions: TaskDecision[];
    blockers: TaskBlocker[];
    parentId?: string;
    dependencies: string[];
    tags: string[];
    linkedFiles: string[];
    linkedCommits: string[];
    confidence?: number;
    createdAt: string;
    updatedAt: string;
    completedAt?: string;
    cancelledAt?: string;
    completionSummary?: string;
    warnings: string[];
}
export interface TaskResumeStep {
    id: string;
    text: string;
    status: TaskStepStatus;
    decompositionStatus: TaskStepGranularityStatus;
}
export interface TaskResumeContext {
    handoff?: ReturnType<typeof handoffRecovery>;
    activeTaskId?: string;
    taskId?: string;
    title?: string;
    status?: TaskStatus;
    progress?: number;
    mode?: TaskExecutionMode;
    recommendedTool?: string;
    blockedTools?: string[];
    minimumParams?: Record<string, unknown>;
    currentStepId?: string;
    currentStepText?: string;
    currentStepLineage: TaskResumeStep[];
    expectedOutput?: string;
    evidenceRequired?: boolean;
    evidenceContract?: StepEvidenceContract;
    evidenceIds: string[];
    criterionIds: string[];
    allowedActions: string[];
    nextAllowedActions: string[];
    verificationGaps: string[];
    blockers: string[];
    decisions: string[];
    warnings: string[];
    resumeInstruction: string;
}
export type TaskExecutionMode = "planning" | "decomposing" | "executing" | "verifying" | "blocked" | "completing";
export interface TaskState {
    tasks: Record<string, Task>;
    activeTaskId?: string;
    events: TaskEvent[];
    lastUpdatedAt?: string;
    warnings: string[];
}
export interface TaskEventBase {
    version: 1 | 2;
    id: string;
    type: string;
    taskId: string;
    createdAt: string;
    source: "tool" | "command" | "system" | "import";
}
export interface TaskCreatedEvent extends TaskEventBase {
    type: "task.created";
    title: string;
    objective: string;
    acceptanceCriteria: string[];
    initialSteps?: string[];
    planSteps?: TaskStepInput[];
    priority?: TaskPriority;
    tags?: string[];
    parentId?: string;
    dependencies?: string[];
    linkedFiles?: string[];
    activate?: boolean;
    semanticAssessment?: PlanSemanticAssessment;
}
export interface TaskUpdatedEvent extends TaskEventBase {
    type: "task.updated";
    status?: TaskStatus;
    progress?: number;
    currentStep?: string;
    nextAction?: string;
    stepId?: string;
    stepStatus?: TaskStepStatus;
    stepEvidenceIds?: string[];
    stepGranularityCheck?: TaskGranularityCheck;
    semanticAssessment?: PlanSemanticAssessment;
    activity?: string;
    scope?: "within_step" | "scope_change" | "off_plan";
    scopeReason?: string;
    note?: string;
    blocker?: Omit<TaskBlocker, "id" | "taskId" | "since" | "resolvedAt">;
    resolveWarnings?: string[];
    reason?: string;
}
export interface TaskStepsDecomposedEvent extends TaskEventBase {
    type: "task.steps_decomposed";
    parentStepId: string;
    childSteps: TaskStepInput[];
    reason: string;
    semanticAssessment?: PlanSemanticAssessment;
}
export interface TaskReplannedEvent extends TaskEventBase {
    type: "task.replanned";
    reason: string;
    stepIds: string[];
    planSteps: TaskStepInput[];
    semanticAssessment?: PlanSemanticAssessment;
}
export interface TaskReworkedEvent extends TaskEventBase {
    type: "task.reworked";
    reason: string;
    planSteps: TaskStepInput[];
    semanticAssessment?: PlanSemanticAssessment;
    beforeStepId?: string;
}
export interface TaskEvidenceAddedEvent extends TaskEventBase {
    type: "task.evidence_added";
    evidence: Omit<TaskEvidence, "taskId" | "createdAt" | "quality" | "semanticAssessment"> & {
        quality?: EvidenceQuality;
    };
    semanticAssessment?: EvidenceSemanticAssessment;
    criterionIds?: string[];
    stepIds?: string[];
    overrideReason?: string;
}
export interface TaskStepVerifiedEvent extends TaskEventBase {
    type: "task.step_verified";
    semanticAssessment?: EvidenceSemanticAssessment;
    stepId: string;
    evidence: Omit<TaskEvidence, "taskId" | "createdAt" | "quality"> & {
        quality?: EvidenceQuality;
    };
    criterionIds?: string[];
}
export type TaskEvidenceBatchEntry = (Omit<TaskEvidenceAddedEvent, keyof TaskEventBase> & {
    type: "task.evidence_added";
}) | (Omit<TaskStepVerifiedEvent, keyof TaskEventBase> & {
    type: "task.step_verified";
});
export interface TaskEvidenceBatchEvent extends TaskEventBase {
    type: "task.evidence_batch";
    entries: TaskEvidenceBatchEntry[];
}
export interface TaskDecisionRecordedEvent extends TaskEventBase {
    type: "task.decision_recorded";
    decision: Omit<TaskDecision, "taskId" | "createdAt">;
}
export interface TaskCompletedEvent extends TaskEventBase {
    type: "task.completed";
    summary: string;
    evidenceIds: string[];
    criterionResults?: Array<{
        criterionId: string;
        status: AcceptanceCriterion["status"];
        evidenceIds?: string[];
        note?: string;
    }>;
    forceWithReason?: string;
}
export interface TaskCancelledEvent extends TaskEventBase {
    type: "task.cancelled";
    reason: string;
}
export interface TaskSnapshotEvent extends TaskEventBase {
    type: "task.snapshot";
    state: Omit<TaskState, "events">;
    resume: TaskResumeContext;
    reason: "compaction" | "resume_repair" | "manual";
}
export type TaskEvent = TaskCreatedEvent | TaskUpdatedEvent | TaskStepsDecomposedEvent | TaskReworkedEvent | TaskReplannedEvent | TaskEvidenceAddedEvent | TaskStepVerifiedEvent | TaskEvidenceBatchEvent | TaskDecisionRecordedEvent | TaskCompletedEvent | TaskCancelledEvent | TaskSnapshotEvent;
export interface ReplayResult {
    state: TaskState;
    malformedEvents: string[];
}
export declare function createEmptyState(): TaskState;
