import { describe, expect, it } from "vitest";
import { createEmptyState, type TaskEvent } from "../../src/model.ts";
import { reduceTaskState } from "../../src/reducer.ts";
import { formatTaskList } from "../../src/render.ts";
import {
	apply,
	atomicCheck,
	coarseCreated,
	complete,
	created,
	decompose,
	evidence,
	stepDone,
} from "./reducer-fixture.ts";

describe("bounded deliverable granularity", () => {
	function deliverable(): Extract<TaskEvent, { type: "task.created" }> {
		const event = created() as Extract<TaskEvent, { type: "task.created" }>;
		event.planSteps = [
			{
				text: "Implement parser normalization and focused regression tests",
				expectedOutput:
					"Parser normalizes aliases and preserves existing input behavior",
				allowedActions: [
					"edit parser and regression tests",
					"run focused parser tests",
				],
				decompositionStatus: "atomic",
				granularityCheck: {
					...atomicCheck,
					unit: "deliverable",
					boundedScope:
						"Parser alias normalization only; no transport or UI changes",
					verificationPlan:
						"Run parser unit tests covering aliases and existing input behavior",
				},
			},
		];
		return event;
	}

	it("accepts cohesive edit-plus-test wording with bounded outcome proof", () => {
		const state = reduceTaskState(createEmptyState(), deliverable());
		expect(state.tasks.T1?.planSteps[0]?.planQuality.issues).toEqual([]);
		expect(state.tasks.T1?.planSteps[0]?.granularityCheck.unit).toBe(
			"deliverable",
		);
	});

	it("requires decomposition for unrelated outcomes", () => {
		const event = deliverable();
		const check = event.planSteps?.[0]?.granularityCheck;
		if (!check) throw new Error("Fixture check missing");
		check.hasSingleObservableOutput = false;
		expect(() => reduceTaskState(createEmptyState(), event)).toThrow(
			/granularity/,
		);
	});

	it.each(["boundedScope", "verificationPlan"] as const)(
		"rejects absent %s",
		(field) => {
			const event = deliverable();
			const check = event.planSteps?.[0]?.granularityCheck;
			if (!check) throw new Error("Fixture check missing");
			delete check[field];
			expect(() => reduceTaskState(createEmptyState(), event)).toThrow(
				/Deliverable granularity/,
			);
		},
	);

	it.each(["boundedScope", "verificationPlan"] as const)(
		"enforces trimmed %s bounds",
		(field) => {
			for (const value of ["x".repeat(11), "x".repeat(501), " ".repeat(12)]) {
				const event = deliverable();
				const check = event.planSteps?.[0]?.granularityCheck;
				if (!check) throw new Error("Fixture check missing");
				check[field] = value;
				expect(() => reduceTaskState(createEmptyState(), event)).toThrow(
					/Deliverable granularity/,
				);
			}
			for (const length of [12, 500]) {
				const event = deliverable();
				const check = event.planSteps?.[0]?.granularityCheck;
				if (!check) throw new Error("Fixture check missing");
				check[field] = "x".repeat(length);
				expect(
					reduceTaskState(createEmptyState(), event).tasks.T1?.planSteps[0]
						?.decompositionStatus,
				).toBe("atomic");
			}
		},
	);

	it("requires model assessment for new deliverables regardless of caller flags", () => {
		const event = deliverable();
		const check = event.planSteps?.[0]?.granularityCheck;
		if (!check) throw new Error("Fixture check missing");
		delete check.unit;
		expect(() =>
			reduceTaskState(createEmptyState(), { ...event, version: 2 }),
		).toThrow(/require a native semantic assessment/);
	});
});

describe("fork task reducer", () => {
	it("retains diagnostic fail-first evidence without changing acceptance state", () => {
		const diagnosticEvidence = evidence({
			evidence: {
				...evidence().evidence,
				role: "diagnostic",
				passed: false,
				summary: "Fail-first test produced the expected failure",
			},
			criterionIds: ["T1-AC1", "T1-AC2"],
			stepIds: ["T1-S1"],
		});
		const diagnosticState = apply([created(), diagnosticEvidence]);
		expect(diagnosticState.tasks.T1.evidence).toHaveLength(1);
		expect(diagnosticState.tasks.T1.evidence[0]?.role).toBe("diagnostic");
		expect(
			diagnosticState.tasks.T1.acceptanceCriteria.every(
				(criterion) => criterion.status === "pending",
			),
		).toBe(true);
		expect(diagnosticState.tasks.T1.acceptanceCriteria[0]?.evidenceIds).toEqual(
			["E1"],
		);
		const diagnosticStepState = apply([
			created(),
			diagnosticEvidence,
			stepDone(),
		]);
		expect(diagnosticStepState.tasks.T1.planSteps[0]?.status).toBe("done");
		expect(
			diagnosticStepState.tasks.T1.acceptanceCriteria.every(
				(criterion) => criterion.status === "pending",
			),
		).toBe(true);

		const passingEvidence = evidence({
			evidence: {
				...evidence().evidence,
				id: "E2",
				summary: "Implementation test passed",
				passed: true,
			},
			criterionIds: ["T1-AC1", "T1-AC2"],
			stepIds: ["T1-S1"],
		});
		const state = apply([
			created(),
			diagnosticEvidence,
			passingEvidence,
			stepDone(),
			complete({ evidenceIds: ["E2"] }),
		]);
		expect(state.tasks.T1.status).toBe("done");
		expect(state.tasks.T1.evidence.map((item) => item.id)).toEqual([
			"E1",
			"E2",
		]);
		const output = formatTaskList(state, {
			includeDone: true,
			includeEvidence: true,
		});
		expect(output).toContain("E1 evidence unit_test false");
		expect(output).toContain("role:diagnostic");
	});

	it("rejects diagnostic evidence as completion evidence", () => {
		const diagnosticEvidence = evidence({
			evidence: {
				...evidence().evidence,
				role: "diagnostic",
				passed: true,
				summary: "Diagnostic probe passed",
			},
			criterionIds: ["T1-AC1", "T1-AC2"],
			stepIds: ["T1-S1"],
		});
		const acceptanceEvidence = evidence({
			evidence: {
				...evidence().evidence,
				id: "E2",
				summary: "Acceptance test passed",
			},
			criterionIds: [],
			stepIds: ["T1-S1"],
		});
		const readyEvents = [
			created(),
			diagnosticEvidence,
			acceptanceEvidence,
			stepDone(),
		];
		expect(() =>
			apply([...readyEvents, complete({ evidenceIds: ["E1"] })]),
		).toThrow("Completion requires active acceptance evidence");
		expect(() =>
			apply([
				...readyEvents,
				complete({
					evidenceIds: ["E2"],
					criterionResults: [
						{
							criterionId: "T1-AC1",
							status: "satisfied",
							evidenceIds: ["E1"],
						},
					],
				}),
			]),
		).toThrow(
			"Criterion T1-AC1 is satisfied without active acceptance evidence",
		);
	});

	describe("deliverable-sized plans and support-action mechanics", () => {
		it("rejects decomposing into a pure read/instruction-load mechanic step instead of admitting it as a support action", () => {
			// This is the retro incident's shape: an agent tries to gain
			// permission to read mandatory workflow instructions by modeling
			// the read itself as a nested plan step. That must be rejected -
			// reads are always-admissible support actions, not plan steps.
			expect(() =>
				apply([
					coarseCreated(),
					{
						...decompose(),
						childSteps: [
							{
								text: "Read the mandatory workflow instructions",
								expectedOutput: "Instructions are read",
								criterionIds: ["T1-AC1"],
								evidenceRequired: true,
								allowedActions: ["read"],
								decompositionStatus: "atomic",
								granularityCheck: atomicCheck,
							},
							{
								text: "Run package dry-run",
								expectedOutput: "npm pack dry-run completes",
								criterionIds: ["T1-AC2"],
								evidenceRequired: true,
								allowedActions: ["npm pack --dry-run"],
								decompositionStatus: "atomic",
								granularityCheck: atomicCheck,
							},
						],
					},
				]),
			).toThrow(/read\/instruction-load mechanic/);
		});

		it("rejects decomposing into a pure commit mechanic step", () => {
			expect(() =>
				apply([
					coarseCreated(),
					{
						...decompose(),
						childSteps: [
							{
								text: "Create commit for release changes",
								expectedOutput: "Commit is created",
								criterionIds: ["T1-AC1"],
								evidenceRequired: true,
								allowedActions: ["git commit"],
								decompositionStatus: "atomic",
								granularityCheck: atomicCheck,
							},
							{
								text: "Run package dry-run",
								expectedOutput: "npm pack dry-run completes",
								criterionIds: ["T1-AC2"],
								evidenceRequired: true,
								allowedActions: ["npm pack --dry-run"],
								decompositionStatus: "atomic",
								granularityCheck: atomicCheck,
							},
						],
					},
				]),
			).toThrow(/commit mechanic/);
		});

		it("rejects a mechanic-only step at task creation, not only at decomposition", () => {
			expect(() =>
				apply([
					{
						...created(),
						planSteps: [
							{
								text: "Read the deployment runbook",
								expectedOutput: "Runbook is read",
								criterionIds: ["T1-AC1", "T1-AC2"],
								evidenceRequired: true,
								allowedActions: ["read"],
								decompositionStatus: "atomic",
								granularityCheck: atomicCheck,
							},
						],
					},
				]),
			).toThrow(/read\/instruction-load mechanic/);
		});

		it("caps derived progress by open deliverable plan steps, not by satisfied criteria or evidence alone", () => {
			// Regression for the progress-inflation bug: a plan with three
			// deliverable steps, only one of which is closed, but with all
			// acceptance criteria satisfied and evidence recorded. Under the
			// old equally-weighted average of (stepRatio, criteriaRatio, 1),
			// this would compute to round(((1/3) + 1 + 1) / 3 * 99) = 77 - and
			// with more criteria/evidence terms this climbs toward the
			// retro's ~88% even though two of three deliverables are still
			// open. The fix caps progress at the plan-step closure ratio.
			const threeStepCreated: TaskEvent = {
				...created(),
				planSteps: [
					{
						text: "Ship the reducer change",
						expectedOutput: "Reducer change is merged",
						criterionIds: ["T1-AC1", "T1-AC2"],
						evidenceRequired: true,
						allowedActions: ["edit reducer"],
						decompositionStatus: "atomic",
						granularityCheck: atomicCheck,
					},
					{
						text: "Ship the render change",
						expectedOutput: "Render change is merged",
						criterionIds: ["T1-AC1", "T1-AC2"],
						evidenceRequired: true,
						allowedActions: ["edit render"],
						decompositionStatus: "atomic",
						granularityCheck: atomicCheck,
					},
					{
						text: "Open the pull request",
						expectedOutput: "Pull request is open for review",
						criterionIds: ["T1-AC1", "T1-AC2"],
						evidenceRequired: true,
						allowedActions: ["gh pr create"],
						decompositionStatus: "atomic",
						granularityCheck: atomicCheck,
					},
				],
			};
			const oldBuggyAverage = Math.round(((1 / 3 + 1 + 1) / 3) * 99);
			expect(oldBuggyAverage).toBeGreaterThanOrEqual(75);

			const afterFirstStep = apply([
				threeStepCreated,
				evidence({ stepIds: ["T1-S1"] }),
				stepDone("T1-S1"),
			]);
			expect(
				afterFirstStep.tasks.T1.acceptanceCriteria.every(
					(criterion) => criterion.status === "satisfied",
				),
			).toBe(true);
			expect(afterFirstStep.tasks.T1.evidence.length).toBeGreaterThan(0);
			expect(
				afterFirstStep.tasks.T1.planSteps.filter(
					(step) => step.status !== "done" && step.status !== "skipped",
				).length,
			).toBe(2);
			// Two of three deliverables remain open: progress must stay well
			// below completion and below the old buggy average, not approach it.
			expect(afterFirstStep.tasks.T1.progress).toBeLessThan(90);
			expect(afterFirstStep.tasks.T1.progress).toBeLessThan(oldBuggyAverage);
			expect(afterFirstStep.tasks.T1.progress).toBe(33);

			const afterAllSteps = apply([
				threeStepCreated,
				evidence({ stepIds: ["T1-S1"] }),
				stepDone("T1-S1"),
				evidence({
					id: "T1-evidence-2",
					evidence: {
						id: "E2",
						type: "test",
						level: "unit_test",
						summary: "second step verified",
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
					stepIds: ["T1-S2"],
				}),
				stepDone("T1-S2"),
				evidence({
					id: "T1-evidence-3",
					evidence: {
						id: "E3",
						type: "test",
						level: "unit_test",
						summary: "third step verified",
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
					stepIds: ["T1-S3"],
				}),
				stepDone("T1-S3"),
			]);
			// All deliverables closed: progress now approaches completion.
			expect(
				afterAllSteps.tasks.T1.planSteps.every(
					(step) => step.status === "done",
				),
			).toBe(true);
			expect(afterAllSteps.tasks.T1.progress).toBe(99);
		});
	});
});
