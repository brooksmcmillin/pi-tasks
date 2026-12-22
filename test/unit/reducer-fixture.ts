import {
	createEmptyState,
	type TaskEvent,
	type TaskState,
} from "../../src/model.ts";
import { reduceTaskState } from "../../src/reducer.ts";

export const now = "2026-06-18T00:00:00.000Z";

export const atomicCheck = {
	isAtomic: true,
	reason: "Single reducer edit with one unit-test verification",
	canBeDoneInOneAgentAction: true,
	hasSingleObservableOutput: true,
	hasSingleVerificationMethod: true,
	hasNoHiddenSubtasks: true,
};

export function created(taskId = "T1", activate = true): TaskEvent {
	return {
		version: 1,
		id: `${taskId}-created`,
		type: "task.created",
		taskId,
		createdAt: now,
		source: "tool",
		title: "Build MVP",
		objective: "Implement pi-tasks MVP",
		acceptanceCriteria: ["model exists", "completion requires evidence"],
		planSteps: [
			{
				text: "write reducer",
				expectedOutput: "Reducer transition is implemented",
				criterionIds: [`${taskId}-AC1`, `${taskId}-AC2`],
				evidenceRequired: true,
				allowedActions: ["edit reducer", "run unit test"],
				decompositionStatus: "atomic",
				granularityCheck: atomicCheck,
			},
		],
		activate,
	};
}

export function coarseCreated(): TaskEvent {
	return {
		...created(),
		planSteps: [
			{
				text: "Prepare release verification package",
				expectedOutput:
					"Release verification package produces auditable output",
				criterionIds: ["T1-AC1", "T1-AC2"],
				evidenceRequired: true,
				allowedActions: ["inspect", "edit", "test"],
				granularityCheck: {
					isAtomic: false,
					reason: "Contains build, package, install, and dogfood subtasks",
					canBeDoneInOneAgentAction: false,
					hasSingleObservableOutput: false,
					hasSingleVerificationMethod: false,
					hasNoHiddenSubtasks: false,
				},
			},
		],
	};
}

export function updated(
	fields: Partial<Extract<TaskEvent, { type: "task.updated" }>>,
): TaskEvent {
	return {
		version: 1,
		id: `T1-updated-${Math.random()}`,
		type: "task.updated",
		taskId: "T1",
		createdAt: now,
		source: "tool",
		...fields,
	};
}

export function evidence(
	params: Partial<Extract<TaskEvent, { type: "task.evidence_added" }>> = {},
): Extract<TaskEvent, { type: "task.evidence_added" }> {
	return {
		version: 1,
		id: "T1-evidence",
		type: "task.evidence_added",
		taskId: "T1",
		createdAt: now,
		source: "tool",
		evidence: {
			id: "E1",
			type: "test",
			level: "unit_test",
			summary: "vitest passed",
			passed: true,
			references: ["npm test"],
			quality: {
				source: "vitest",
				reproducible: true,
				verifier: "tool",
				artifactRefs: ["npm test"],
				observedOutput: "Test suite passed",
			},
		},
		criterionIds: ["T1-AC1", "T1-AC2"],
		...params,
	};
}

export function complete(
	params: Partial<Extract<TaskEvent, { type: "task.completed" }>> = {},
): TaskEvent {
	return {
		version: 1,
		id: "T1-complete",
		type: "task.completed",
		taskId: "T1",
		createdAt: now,
		source: "tool",
		summary: "done",
		evidenceIds: ["E1"],
		...params,
	};
}

export function stepDone(stepId = "T1-S1"): TaskEvent {
	return updated({ stepId, stepStatus: "done" });
}

export function evidenceThenStepDone(): TaskEvent[] {
	return [evidence(), stepDone()];
}

export function decompose(): TaskEvent {
	return {
		version: 1,
		id: "T1-decompose",
		type: "task.steps_decomposed",
		taskId: "T1",
		createdAt: now,
		source: "tool",
		parentStepId: "T1-S1",
		reason: "Split release workflow into atomic verification steps",
		childSteps: [
			{
				text: "Run package dry-run",
				expectedOutput: "npm pack dry-run completes",
				criterionIds: ["T1-AC1"],
				evidenceRequired: true,
				allowedActions: ["npm pack --dry-run"],
				decompositionStatus: "atomic",
				granularityCheck: atomicCheck,
			},
			{
				text: "Run installed package smoke",
				expectedOutput: "Installed package smoke completes",
				criterionIds: ["T1-AC2"],
				evidenceRequired: true,
				allowedActions: ["pi installed smoke"],
				decompositionStatus: "atomic",
				granularityCheck: atomicCheck,
			},
		],
	};
}

export function apply(events: TaskEvent[]): TaskState {
	return events.reduce(
		(state, event) => reduceTaskState(state, event),
		createEmptyState(),
	);
}
