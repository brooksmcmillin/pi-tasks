import { describe, expect, it } from "vitest";
import {
	createEmptyState,
	type TaskEvent,
	type TaskState,
} from "../../src/model.ts";
import {
	reduceTaskState,
	replayTaskEvents,
	TaskTransitionError,
} from "../../src/reducer.ts";
import { formatTaskList } from "../../src/render.ts";
import {
	apply,
	atomicCheck,
	coarseCreated,
	complete,
	created,
	decompose,
	evidence,
	evidenceThenStepDone,
	now,
	stepDone,
	updated,
} from "./reducer-fixture.ts";
import { evidenceAssessment, planAssessment } from "./semantic-fixture.ts";

describe("task reducer", () => {
	it("creates and activates a task", () => {
		const state = reduceTaskState(createEmptyState(), created());
		expect(state.activeTaskId).toBe("T1");
		expect(state.tasks.T1.status).toBe("active");
		expect(state.tasks.T1.planSteps[0]?.id).toBe("T1-S1");
		expect(state.tasks.T1.planSteps[0]?.status).toBe("active");
		expect(state.tasks.T1.acceptanceCriteria).toHaveLength(2);
	});

	it("rejects task creation without ordered plan steps", () => {
		expect(() =>
			reduceTaskState(createEmptyState(), {
				...created(),
				planSteps: [],
			}),
		).toThrow("At least one ordered plan step is required");
	});

	it("auto-links all task criteria when criterionIds is empty", () => {
		const state = reduceTaskState(createEmptyState(), {
			...created(),
			planSteps: [
				{
					text: "write reducer",
					expectedOutput: "Reducer transition is implemented",
					criterionIds: [],
					evidenceRequired: true,
					allowedActions: ["edit reducer", "run unit test"],
					decompositionStatus: "atomic",
					granularityCheck: atomicCheck,
				},
			],
		});

		expect(state.tasks.T1.planSteps[0]?.criterionIds).toEqual([
			"T1-AC1",
			"T1-AC2",
		]);
	});

	it("auto-links parent criteria when decomposed criterionIds is empty", () => {
		const decomposition = decompose();
		if (decomposition.type !== "task.steps_decomposed") {
			throw new Error("Expected a decomposition event");
		}
		const state = apply([
			coarseCreated(),
			{
				...decomposition,
				childSteps: decomposition.childSteps.map((step) => ({
					...step,
					criterionIds: [],
				})),
			},
		]);

		expect(state.tasks.T1.planSteps.map((step) => step.criterionIds)).toEqual([
			["T1-AC1", "T1-AC2"],
			["T1-AC1", "T1-AC2"],
		]);
	});

	it("requires non-atomic steps to be decomposed before completion", () => {
		expect(() => apply([coarseCreated(), evidence(), stepDone()])).toThrow(
			"use task_decompose until it is atomic",
		);
		const state = apply([coarseCreated(), decompose()]);
		expect(state.tasks.T1.planSteps.map((step) => step.id)).toEqual([
			"T1-S1.1",
			"T1-S1.2",
		]);
		expect(state.tasks.T1.planSteps[0]?.status).toBe("active");
		expect(state.tasks.T1.planSteps[0]?.parentStepId).toBe("T1-S1");
		expect(state.tasks.T1.currentStep).toBe("Run package dry-run");
	});

	it("uses the persisted model decision instead of lexical wording", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const sourceStep = base.planSteps[0];
		if (!sourceStep) throw new Error("Expected one plan step");
		const planSteps = [
			{
				...sourceStep,
				text: "Fix the parser and index output in src/parser.ts",
				expectedOutput: "Parser and index output share one normalized record",
			},
		];
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: planSteps,
		};
		const state = apply([
			{
				...base,
				version: 2,
				planSteps,
				semanticAssessment: planAssessment(input),
			},
		]);

		expect(state.tasks.T1.planSteps[0]).toMatchObject({
			decompositionStatus: "atomic",
			semanticAssessment: { decision: "atomic" },
			planQuality: { score: 95, issues: [] },
		});
	});

	it("persists the model decision when a step needs decomposition", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const state = apply([
			{
				...base,
				version: 2,
				semanticAssessment: planAssessment(input, ["needs_breakdown"]),
			},
		]);

		expect(state.tasks.T1.planSteps[0]).toMatchObject({
			decompositionStatus: "needs_breakdown",
			granularityCheck: { isAtomic: false },
			semanticAssessment: { decision: "needs_breakdown" },
		});
	});

	it("requires semantic assessment on version 2 plan mutations", () => {
		expect(() => apply([{ ...created(), version: 2 }])).toThrow(
			"Version 2 plan mutations require a native semantic assessment",
		);
	});

	it("rejects a model-assessed nonspecific plan step", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment: planAssessment(input, ["rejected"]),
				},
			]),
		).toThrow(
			/failed semantic assessment:.*Name the target and one observable result.*separate steps for candidate capture.*Do not split individual reads.*resubmit for native assessment/,
		);
	});

	it("keeps legacy low-confidence issue wording readable during replay", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		const first = semanticAssessment.steps[0];
		if (!first) throw new Error("Expected one semantic assessment");
		first.decision = "rejected";
		first.specific = { value: true, confidence: 0.95 };
		first.actionCount = { value: "one", confidence: 0.95 };
		first.outputCount = { value: "one", confidence: 0.95 };
		first.verificationCount = { value: "one", confidence: 0.55 };
		first.hiddenSubtasks = { value: false, confidence: 0.95 };
		first.confidence = 0.55;
		first.issues = ["semantic assessment confidence 0.55 is below 0.70"];

		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("failed semantic assessment");
	});

	it("rejects recheck metadata whose input hash does not match the isolated step", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		const first = semanticAssessment.steps[0];
		if (!first) throw new Error("Expected one semantic assessment");
		first.recheck = {
			provenance: {
				...semanticAssessment.provenance,
				inputHash: "0".repeat(64),
			},
		};

		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("recheck input hash does not match its step");
	});

	it("replays a version 2 semantic assessment without recheck metadata", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		expect(semanticAssessment.steps[0]?.recheck).toBeUndefined();

		const state = apply([
			{
				...base,
				version: 2,
				semanticAssessment,
			},
		]);
		expect(state.tasks.T1.planSteps[0]?.decompositionStatus).toBe("atomic");
	});

	it("rejects a semantic assessment copied to changed plan input", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		expect(() =>
			apply([
				{
					...base,
					version: 2,
					objective: "Changed after assessment",
					semanticAssessment: planAssessment(input),
				},
			]),
		).toThrow("input hash does not match");
	});

	it("rejects invalid semantic provenance during replay", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		semanticAssessment.provenance.strategy =
			"external_sdk" as typeof semanticAssessment.provenance.strategy;

		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("Semantic assessment provenance is invalid");
	});

	it("rejects out-of-contract semantic judgment values during replay", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		const first = semanticAssessment.steps[0];
		if (!first) throw new Error("Expected one semantic assessment");
		first.actionCount.value = "zero" as typeof first.actionCount.value;

		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("invalid judgments");
	});

	it("rejects plan semantic issues inconsistent with judgments", () => {
		const base = created();
		if (base.type !== "task.created" || !base.planSteps) {
			throw new Error("Expected a task creation event");
		}
		const input = {
			title: base.title,
			objective: base.objective,
			acceptanceCriteria: base.acceptanceCriteria,
			steps: base.planSteps,
		};
		const semanticAssessment = planAssessment(input);
		const first = semanticAssessment.steps[0];
		if (!first) throw new Error("Expected one semantic assessment");
		first.issues = ["step contains hidden subtasks"];

		expect(() =>
			apply([
				{
					...base,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("inconsistent issues");
	});

	it("does not auto-link criterion evidence to multiple matching child steps", () => {
		const sharedCriterionDecompose: TaskEvent = {
			...decompose(),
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
					text: "Run package import smoke",
					expectedOutput: "package import smoke completes",
					criterionIds: ["T1-AC1"],
					evidenceRequired: true,
					allowedActions: ["node import smoke"],
					decompositionStatus: "atomic",
					granularityCheck: atomicCheck,
				},
			],
		};
		const broadEvidence: TaskEvent = {
			...evidence(),
			criterionIds: ["T1-AC1"],
		};
		const stepEvidence: TaskEvent = {
			...evidence({
				id: "T1-evidence-step",
				evidence: {
					id: "E2",
					type: "test",
					level: "unit_test",
					summary: "pack dry-run passed",
					passed: true,
					references: ["npm pack --dry-run"],
					quality: {
						source: "npm",
						reproducible: true,
						verifier: "tool",
						artifactRefs: ["npm pack --dry-run"],
						observedOutput: "npm pack dry-run completed",
					},
				},
			}),
			criterionIds: ["T1-AC1"],
			stepIds: ["T1-S1.1"],
		};
		const broadState = apply([
			coarseCreated(),
			sharedCriterionDecompose,
			broadEvidence,
		]);
		expect(broadState.tasks.T1.planSteps[0]?.evidenceIds).toEqual([]);
		expect(broadState.tasks.T1.planSteps[1]?.evidenceIds).toEqual([]);
		const linkedState = apply([
			coarseCreated(),
			sharedCriterionDecompose,
			stepEvidence,
		]);
		expect(linkedState.tasks.T1.planSteps[0]?.evidenceIds).toEqual(["E2"]);
		expect(linkedState.tasks.T1.planSteps[1]?.evidenceIds).toEqual([]);
	});

	it("keeps only one active task by default", () => {
		const state = apply([created("T1", true), created("T2", true)]);
		expect(state.activeTaskId).toBe("T2");
		expect(state.tasks.T1.status).toBe("pending");
		expect(state.tasks.T2.status).toBe("active");
	});

	it("clamps update progress to 0-100", () => {
		const state = apply([created(), updated({ progress: 130 })]);
		expect(state.tasks.T1.progress).toBe(100);
	});

	it("blocks and unblocks a task", () => {
		const state = apply([
			created(),
			updated({
				status: "blocked",
				blocker: {
					reason: "Need user choice",
					blockedBy: "user",
					neededToUnblock: "Choose option",
				},
			}),
			updated({ status: "active", reason: "User chose option" }),
		]);
		expect(state.tasks.T1.status).toBe("active");
		expect(state.tasks.T1.blockers[0]?.resolvedAt).toBe(now);
	});

	it("rejects blocked transition without blocker details", () => {
		expect(() => apply([created(), updated({ status: "blocked" })])).toThrow(
			TaskTransitionError,
		);
	});

	it("ignores an all-blank optional blocker object", () => {
		const state = apply([
			created(),
			updated({
				status: "active",
				blocker: {
					reason: "",
					blockedBy: "environment",
					neededToUnblock: "",
				},
			}),
		]);
		expect(state.tasks.T1.status).toBe("active");
		expect(state.tasks.T1.blockers).toEqual([]);
	});

	it("rejects a partially blank blocker object", () => {
		expect(() =>
			apply([
				created(),
				updated({
					blocker: {
						reason: "Dependency is unavailable",
						blockedBy: "dependency",
						neededToUnblock: "",
					},
				}),
			]),
		).toThrow("Blocker neededToUnblock is required");
	});

	it("records a complete blocker without requiring blocked status", () => {
		const state = apply([
			created(),
			updated({
				status: "active",
				blocker: {
					reason: "Dependency is unavailable",
					blockedBy: "dependency",
					neededToUnblock: "Dependency recovers",
				},
			}),
		]);
		expect(state.tasks.T1.blockers).toHaveLength(1);
	});

	it("adds evidence and satisfies criteria with passing evidence", () => {
		const state = apply([created(), evidence()]);
		expect(state.tasks.T1.evidence).toHaveLength(1);
		expect(state.tasks.T1.evidence[0]?.role).toBe("acceptance");
		expect(
			state.tasks.T1.acceptanceCriteria.every(
				(criterion) => criterion.status === "satisfied",
			),
		).toBe(true);
		// Regression guard for the progress-inflation bug: satisfying
		// acceptance criteria and adding evidence must not pull progress up
		// while the task's single deliverable plan step remains open.
		expect(state.tasks.T1.planSteps[0]?.status).not.toBe("done");
		expect(state.tasks.T1.progress).toBe(1);
		expect(state.tasks.T1.progress).toBeLessThan(100);
	});

	it("deduplicates identical evidence during replay", () => {
		const state = apply([
			created(),
			evidence(),
			evidence({
				id: "T1-evidence-duplicate",
				evidence: {
					id: "E2",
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
			}),
		]);
		expect(state.tasks.T1.evidence).toHaveLength(1);
		expect(state.tasks.T1.evidence[0]?.id).toBe("E1");
		expect(state.tasks.T1.acceptanceCriteria[0]?.evidenceIds).toEqual(["E1"]);
	});

	it("advances plan steps only in order", () => {
		const state = apply([created(), ...evidenceThenStepDone()]);
		expect(state.tasks.T1.planSteps[0]?.status).toBe("done");
		expect(state.tasks.T1.currentStep).toBeUndefined();
		expect(state.tasks.T1.progress).toBeGreaterThan(1);
		expect(() =>
			apply([
				created(),
				evidence(),
				updated({ stepId: "T1-S2", stepStatus: "done" }),
			]),
		).toThrow("cannot be updated before T1-S1");
	});

	it("rejects evidence-required step completion without evidence", () => {
		expect(() => apply([created(), stepDone()])).toThrow(
			"requires evidence before done",
		);
	});

	it("records scope drift warnings when activity is off plan", () => {
		const state = apply([
			created(),
			updated({
				activity: "Edited an unrelated release script",
				scope: "off_plan",
				scopeReason: "Needed to verify drift detection",
			}),
		]);
		expect(state.tasks.T1.warnings[0]).toContain("off_plan");
		expect(() =>
			apply([
				created(),
				updated({ activity: "Changed scope", scope: "scope_change" }),
			]),
		).toThrow("requires scopeReason");
	});

	it("requires scope drift warnings to be resolved before completion", () => {
		const warning =
			"off_plan: Edited an unrelated release script (Needed to verify drift detection)";
		expect(() =>
			apply([
				created(),
				updated({
					activity: "Edited an unrelated release script",
					scope: "off_plan",
					scopeReason: "Needed to verify drift detection",
				}),
				...evidenceThenStepDone(),
				complete(),
			]),
		).toThrow("unresolved scope drift warning");
		const state = apply([
			created(),
			updated({
				activity: "Edited an unrelated release script",
				scope: "off_plan",
				scopeReason: "Needed to verify drift detection",
			}),
			...evidenceThenStepDone(),
			updated({ resolveWarnings: [warning] }),
			complete(),
		]);
		expect(state.tasks.T1.status).toBe("done");
	});

	it("derives high active progress when all criteria are satisfied", () => {
		const state = apply([created(), ...evidenceThenStepDone()]);
		expect(state.tasks.T1.status).toBe("active");
		expect(state.tasks.T1.progress).toBe(99);
	});

	it("rejects passing non-note evidence with not_verified level", () => {
		expect(() =>
			apply([
				created(),
				evidence({
					evidence: {
						id: "E1",
						type: "test",
						level: "not_verified",
						summary: "claimed pass",
						passed: true,
						references: [],
					},
				}),
			]),
		).toThrow(TaskTransitionError);
	});

	it("accepts any language when persisted evidence semantics support the pass", () => {
		const evidenceEvent = evidence({
			evidence: {
				id: "E1",
				type: "test",
				level: "unit_test",
				summary: "完成了",
				passed: true,
				references: ["npm test"],
				quality: {
					source: "vitest",
					reproducible: true,
					verifier: "tool",
					command: "npm test",
					artifactRefs: ["npm test"],
					observedOutput: "96 tests passed, exit code 0",
				},
			},
		});
		if (
			evidenceEvent.type !== "task.evidence_added" ||
			!evidenceEvent.evidence.quality
		) {
			throw new Error("Expected an evidence event with quality");
		}
		const input = {
			type: evidenceEvent.evidence.type,
			level: evidenceEvent.evidence.level,
			summary: evidenceEvent.evidence.summary,
			references: evidenceEvent.evidence.references,
			quality: evidenceEvent.evidence.quality,
		};
		const state = apply([
			created(),
			{
				...evidenceEvent,
				version: 2,
				semanticAssessment: evidenceAssessment(input),
			},
		]);
		expect(state.tasks.T1.evidence[0]?.semanticAssessment).toMatchObject({
			decision: "supported",
			confidence: 0.95,
		});
	});

	it("validates the structured evidence contract and derived judgments", () => {
		const base = created();
		const planned = apply([base]);
		const contract = planned.tasks.T1.planSteps[0]?.evidenceContract;
		if (!contract) throw new Error("Expected a generated evidence contract");
		const evidenceEvent = evidence({
			stepIds: ["T1-S1"],
			criterionIds: ["T1-AC1", "T1-AC2"],
		});
		if (
			evidenceEvent.type !== "task.evidence_added" ||
			!evidenceEvent.evidence.quality
		) {
			throw new Error("Expected an evidence event with quality");
		}
		const input = {
			type: evidenceEvent.evidence.type,
			level: evidenceEvent.evidence.level,
			summary: evidenceEvent.evidence.summary,
			references: evidenceEvent.evidence.references,
			stepContract: contract,
			quality: evidenceEvent.evidence.quality,
		};
		const semanticAssessment = evidenceAssessment(input);
		const state = apply([
			base,
			{
				...evidenceEvent,
				version: 2,
				semanticAssessment,
			},
		]);
		expect(state.tasks.T1.evidence[0]?.semanticAssessment).toMatchObject({
			decision: "supported",
			contract: { id: "T1-S1-V1", stepId: "T1-S1" },
			judgments: {
				actualObservation: { value: true, confidence: 0.95 },
			},
		});

		const tampered = structuredClone(semanticAssessment);
		if (!tampered.judgments) throw new Error("Expected typed judgments");
		tampered.judgments.claimSupported = { value: false, confidence: 0.95 };
		expect(() =>
			apply([
				base,
				{
					...evidenceEvent,
					version: 2,
					semanticAssessment: tampered,
				},
			]),
		).toThrow("inconsistent with its judgments");
	});

	it("rejects passing evidence when persisted semantics do not support it", () => {
		const evidenceEvent = evidence();
		if (
			evidenceEvent.type !== "task.evidence_added" ||
			!evidenceEvent.evidence.quality
		) {
			throw new Error("Expected an evidence event with quality");
		}
		const input = {
			type: evidenceEvent.evidence.type,
			level: evidenceEvent.evidence.level,
			summary: evidenceEvent.evidence.summary,
			references: evidenceEvent.evidence.references,
			quality: evidenceEvent.evidence.quality,
		};
		expect(() =>
			apply([
				created(),
				{
					...evidenceEvent,
					version: 2,
					semanticAssessment: evidenceAssessment(input, "unsupported"),
				},
			]),
		).toThrow("failed semantic assessment");
	});

	it("rejects supported evidence semantics that retain material issues", () => {
		const evidenceEvent = evidence();
		if (
			evidenceEvent.type !== "task.evidence_added" ||
			!evidenceEvent.evidence.quality
		) {
			throw new Error("Expected an evidence event with quality");
		}
		const input = {
			type: evidenceEvent.evidence.type,
			level: evidenceEvent.evidence.level,
			summary: evidenceEvent.evidence.summary,
			references: evidenceEvent.evidence.references,
			quality: evidenceEvent.evidence.quality,
		};
		const semanticAssessment = evidenceAssessment(input);
		semanticAssessment.issues = ["contradictory_result"];

		expect(() =>
			apply([
				created(),
				{
					...evidenceEvent,
					version: 2,
					semanticAssessment,
				},
			]),
		).toThrow("cannot contain issues");
	});

	it("requires semantic assessment on version 2 passing evidence", () => {
		expect(() => apply([created(), { ...evidence(), version: 2 }])).toThrow(
			"requires a native semantic assessment",
		);
	});

	it("rejects low-quality evidence without observed output", () => {
		expect(() =>
			apply([
				created(),
				evidence({
					evidence: {
						id: "E1",
						type: "test",
						level: "unit_test",
						summary: "tests passed",
						passed: true,
						references: ["npm test"],
						quality: {
							source: "vitest",
							reproducible: true,
							verifier: "agent",
							artifactRefs: ["npm test"],
						},
					},
				}),
			]),
		).toThrow("observedOutput is required");
	});

	it("rejects oversized evidence text", () => {
		expect(() =>
			apply([
				created(),
				evidence({
					evidence: {
						id: "E1",
						type: "test",
						level: "unit_test",
						summary: "x".repeat(501),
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
				}),
			]),
		).toThrow("summary exceeds");
	});

	it("locks evidence to the current step unless overrideReason is provided", () => {
		expect(() =>
			apply([
				coarseCreated(),
				decompose(),
				evidence({
					stepIds: ["T1-S1.2"],
					criterionIds: ["T1-AC2"],
				}),
			]),
		).toThrow("current step T1-S1.1");

		const state = apply([
			coarseCreated(),
			decompose(),
			evidence({
				stepIds: ["T1-S1.2"],
				criterionIds: ["T1-AC2"],
				overrideReason: "Backfilling evidence from prior installed smoke",
			}),
		]);
		expect(state.tasks.T1.planSteps[1]?.evidenceIds).toEqual(["E1"]);
	});

	it("rejects completion without evidence", () => {
		expect(() => apply([created(), complete({ evidenceIds: [] })])).toThrow(
			TaskTransitionError,
		);
	});

	it("rejects task_update attempts to mark done without task_complete", () => {
		expect(() => apply([created(), updated({ status: "done" })])).toThrow(
			"Use task_complete",
		);
	});

	it("rejects completion with unresolved blocker", () => {
		expect(() =>
			apply([
				created(),
				...evidenceThenStepDone(),
				updated({
					status: "blocked",
					blocker: {
						reason: "External outage",
						blockedBy: "external",
						neededToUnblock: "Service returns",
					},
				}),
				complete(),
			]),
		).toThrow(TaskTransitionError);
	});

	it("completes with evidence", () => {
		const state = apply([created(), ...evidenceThenStepDone(), complete()]);
		expect(state.tasks.T1.status).toBe("done");
		expect(state.tasks.T1.progress).toBe(100);
		expect(state.activeTaskId).toBeUndefined();
	});

	it("requires explicit passing supersession before linked failing evidence stops blocking completion", () => {
		const failedEvidence = evidence({
			evidence: {
				id: "E1",
				type: "test",
				level: "unit_test",
				summary: "Initial test run failed formatting",
				passed: false,
				references: ["npm test"],
				quality: {
					source: "vitest",
					reproducible: true,
					verifier: "tool",
					artifactRefs: ["npm test"],
					observedOutput: "Formatting check failed",
				},
			},
			criterionIds: [],
			stepIds: ["T1-S1"],
		});
		const passingEvidence = evidence({
			evidence: {
				id: "E2",
				type: "test",
				level: "unit_test",
				summary: "Test rerun passed after formatting",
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
			stepIds: ["T1-S1"],
		});
		const unsupersededEvents = [
			created(),
			failedEvidence,
			passingEvidence,
			stepDone(),
		];
		expect(() =>
			apply([...unsupersededEvents, complete({ evidenceIds: ["E2"] })]),
		).toThrow("Plan step T1-S1 has failing evidence E1");

		const supersedingEvidence = {
			...passingEvidence,
			evidence: {
				...passingEvidence.evidence,
				supersedesEvidenceIds: ["E1"],
				supersessionReason: "Passing rerun after formatting",
			},
		} satisfies TaskEvent;
		const regression = {
			...failedEvidence,
			id: "regression",
			evidence: { ...failedEvidence.evidence, id: "E3" },
		};
		expect(() =>
			apply([
				created(),
				failedEvidence,
				supersedingEvidence,
				regression,
				stepDone(),
				complete({ evidenceIds: ["E2"] }),
			]),
		).toThrow("Plan step T1-S1 has failing evidence E3");
		const state = apply([
			created(),
			failedEvidence,
			supersedingEvidence,
			stepDone(),
			complete({ evidenceIds: ["E2"] }),
		]);
		expect(state.tasks.T1.status).toBe("done");
		expect(state.tasks.T1.evidence.map((item) => item.id)).toEqual([
			"E1",
			"E2",
		]);
		expect(state.tasks.T1.evidence[1]?.supersedesEvidenceIds).toEqual(["E1"]);
		expect(state.tasks.T1.evidence[1]?.supersessionReason).toBe(
			"Passing rerun after formatting",
		);
		const output = formatTaskList(state, {
			includeDone: true,
			includeEvidence: true,
		});
		expect(output).toContain("E1 evidence unit_test false");
		expect(output).toContain("superseded by:E2");
		expect(output).toContain("E2 evidence unit_test true");
		expect(output).toContain("supersedes:E1");
	});

	it("requires a reason and a passing replacement for supersession", () => {
		const failedEvidence = evidence({
			evidence: {
				...evidence().evidence,
				passed: false,
				summary: "Initial test run failed",
			},
			stepIds: ["T1-S1"],
		});
		const replacement = evidence({
			evidence: {
				...evidence().evidence,
				id: "E2",
				summary: "Test rerun passed",
				supersedesEvidenceIds: ["E1"],
				supersessionReason: "Passing rerun",
			},
			stepIds: ["T1-S1"],
		});

		expect(() =>
			apply([
				created(),
				failedEvidence,
				{
					...replacement,
					evidence: {
						...replacement.evidence,
						supersessionReason: "   ",
					},
				},
			]),
		).toThrow("Evidence supersession reason is required");
		expect(() =>
			apply([
				created(),
				failedEvidence,
				{
					...replacement,
					evidence: { ...replacement.evidence, passed: false },
				},
			]),
		).toThrow("Evidence supersession requires a passing replacement");
		expect(() =>
			apply([
				created(),
				failedEvidence,
				{
					...replacement,
					evidence: { ...replacement.evidence, role: "diagnostic" },
				},
			]),
		).toThrow("Evidence supersession requires an acceptance replacement");
	});

	it("rejects completion while plan steps remain open", () => {
		expect(() => apply([created(), evidence(), complete()])).toThrow(
			"Plan step T1-S1 is not complete",
		);
	});

	it("forced completion records warning and confidence below 80", () => {
		const state = apply([
			created(),
			complete({
				evidenceIds: [],
				forceWithReason: "External system unavailable",
			}),
		]);
		expect(state.tasks.T1.status).toBe("done");
		expect(state.tasks.T1.confidence).toBeLessThan(80);
		expect(state.tasks.T1.warnings[0]).toContain("Forced completion");
	});

	it("cancels task with reason", () => {
		const state = apply([
			created(),
			{
				version: 1,
				id: "T1-cancel",
				type: "task.cancelled",
				taskId: "T1",
				createdAt: now,
				source: "tool",
				reason: "Out of scope",
			},
		]);
		expect(state.tasks.T1.status).toBe("cancelled");
		expect(state.tasks.T1.cancelledAt).toBe(now);
	});

	it("does not deep-clone accumulated event history", () => {
		const initial = reduceTaskState(createEmptyState(), created());
		const state: TaskState = {
			...initial,
			events: Array.from({ length: 500 }, (_, index) => ({
				...created(),
				id: `historic-${index}`,
			})),
		};
		const stateBeforeRejectedTransition = structuredClone(state);
		const originalStructuredClone = globalThis.structuredClone;
		const clonedEventCounts: number[] = [];
		globalThis.structuredClone = <T>(value: T): T => {
			const candidate = value as { events?: unknown };
			if (Array.isArray(candidate.events)) {
				clonedEventCounts.push(candidate.events.length);
			}
			return originalStructuredClone(value);
		};

		try {
			const updateEvent = updated({ progress: 42 });
			const next = reduceTaskState(state, updateEvent);

			expect(clonedEventCounts).toEqual([0]);
			expect(next.events).toHaveLength(501);
			expect(next.events[0]).toBe(state.events[0]);
			expect(next.events.at(-1)).toBe(updateEvent);
			expect(next.tasks.T1).not.toBe(state.tasks.T1);

			expect(() => reduceTaskState(state, updated({ status: "done" }))).toThrow(
				"Use task_complete",
			);
			expect(clonedEventCounts).toEqual([0, 0]);
			expect(state).toEqual(stateBeforeRejectedTransition);
		} finally {
			globalThis.structuredClone = originalStructuredClone;
		}
	});

	it("replay reconstructs the same state", () => {
		const events = [created(), ...evidenceThenStepDone(), complete()];
		expect(replayTaskEvents(events)).toEqual(apply(events));
	});
});
