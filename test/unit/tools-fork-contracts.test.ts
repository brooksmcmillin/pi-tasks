import { describe, expect, it } from "vitest";
import {
	MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH,
	MAX_EVIDENCE_REFERENCE_LENGTH,
	MAX_EVIDENCE_SUMMARY_LENGTH,
} from "../../src/model.ts";
import { assertSchema } from "./assert-schema.ts";
import { fakeSemanticRuntime } from "./semantic-fixture.ts";

import {
	createHarness,
	execute,
	requireTool,
	type ToolSchema,
} from "./tool-harness.ts";

describe("fork tool schemas, guidance and evidence", () => {
	it("shares evidence limits across fork verification and batch schemas", () => {
		const { tools } = createHarness();
		const verify = requireTool(tools, "task_verify_step")
			.parameters as ToolSchema;
		const batch = requireTool(tools, "task_evidence_batch")
			.parameters as ToolSchema;
		for (const schema of [verify, batch.properties?.entries?.items]) {
			expect(schema?.properties?.summary?.maxLength).toBe(
				MAX_EVIDENCE_SUMMARY_LENGTH,
			);
			expect(schema?.properties?.references?.items?.maxLength).toBe(
				MAX_EVIDENCE_REFERENCE_LENGTH,
			);
			expect(
				schema?.properties?.quality?.properties?.observedOutput?.maxLength,
			).toBe(MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH);
		}
	});

	it("records explicit supersession metadata through task_evidence", async () => {
		const { tools, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const evidence = requireTool(tools, "task_evidence");
		await execute(
			plan,
			{
				title: "Evidence supersession",
				objective: "Replace a linked failed verification with an explicit pass",
				acceptance_criteria: ["The verification passes"],
				plan_steps: [
					{
						text: "Run focused verification",
						expectedOutput: "Focused verification passes",
						evidenceRequired: true,
						allowedActions: ["task_evidence"],
						decompositionStatus: "atomic",
						granularityCheck: {
							isAtomic: true,
							reason: "Single verification command",
							canBeDoneInOneAgentAction: true,
							hasSingleObservableOutput: true,
							hasSingleVerificationMethod: true,
							hasNoHiddenSubtasks: true,
						},
					},
				],
				activate: true,
			},
			ctx,
		);
		const quality = {
			source: "vitest",
			reproducible: true,
			verifier: "tool",
			command: "npm test",
			artifactRefs: ["npm test"],
			observedOutput: "Focused verification result",
		};
		await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				summary: "Initial verification failed",
				passed: "false",
				references: ["npm test"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality,
			},
			ctx,
		);
		const replacement = await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				summary: "Verification rerun passed",
				passed: "true",
				references: ["npm test"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				supersedes_evidence_ids: ["E1"],
				reason: "Passing rerun after formatting",
				quality,
			},
			ctx,
		);

		expect(replacement.isError).not.toBe(true);
		const diagnostic = await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				role: "diagnostic",
				level: "unit_test",
				summary: "Fail-first probe produced the expected failure",
				passed: "false",
				references: ["npm test"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality,
			},
			ctx,
		);
		expect(diagnostic.isError).not.toBe(true);
		expect(store.getState().tasks.T1?.evidence).toHaveLength(3);
		expect(store.getState().tasks.T1?.evidence[0]?.role).toBe("acceptance");
		expect(store.getState().tasks.T1?.evidence[1]).toMatchObject({
			id: "E2",
			role: "acceptance",
			supersedesEvidenceIds: ["E1"],
			supersessionReason: "Passing rerun after formatting",
		});
		expect(store.getState().tasks.T1?.evidence[2]).toMatchObject({
			id: "E3",
			role: "diagnostic",
		});
	});

	it("requires traceable evidence for atomic step verification", () => {
		const { tools } = createHarness();
		const verify = requireTool(tools, "task_verify_step");
		const schema = verify.parameters as {
			required?: string[];
			properties?: Record<string, { required?: string[] }>;
		};

		expect(schema.required).toEqual(
			expect.arrayContaining(["references", "quality"]),
		);
		expect(schema.properties?.quality?.required).toEqual(
			expect.arrayContaining([
				"source",
				"reproducible",
				"verifier",
				"command",
				"artifactRefs",
				"observedOutput",
			]),
		);
	});

	it.each([
		{
			field: "step_0_output_count",
			choice: "multiple",
			error: "step contains multiple independently observable outputs",
		},
		{
			field: "step_0_verification_count",
			choice: "unclear",
			error: "verification method count is unclear",
		},
	])(
		"bounds rejection reporting for $field",
		async ({ field, choice, error }) => {
			const runtime = fakeSemanticRuntime();
			const registry = runtime.modelRegistry;
			const classify = registry?.classify;
			if (!registry || !classify) throw new Error("Missing fixture classifier");
			registry.classify = async (model, context, options) => {
				const result = await classify(model, context, options);
				// Multiple outputs alone permit a breakdown scaffold; unclear
				// verification makes this a rejected submission.
				result.answers.step_0_verification_count = {
					type: "choice",
					choice: "unclear",
					confidence: 0.95,
				};
				result.answers[field] = {
					type: "choice",
					choice,
					confidence: 0.95,
				};
				return result;
			};
			const { tools, ctx, store, entries, publications } = createHarness({
				semanticRuntime: runtime,
			});
			const plan = requireTool(tools, "task_plan");
			const params = {
				title: "Reporting fixture",
				objective: "Exercise bounded rejection reports",
				acceptance_criteria: ["Reports preserve the observed rejection"],
				plan_steps: [
					{
						text: "Produce the fixture report",
						expectedOutput: "A report verified against the fixture",
						allowedActions: ["Write and verify the fixture report"],
					},
				],
			};
			assertSchema(plan.parameters, params);
			const rejected = await execute(plan, params, ctx);
			const text = rejected.content[0]?.text;
			expect(rejected.isError).toBe(true);
			expect(text).toContain(
				`Plan step 1 failed semantic assessment: ${error}`,
			);
			expect(text).toContain(
				"preserve each relevant submitted payload and returned error",
			);
			expect(text).toContain("not that no valid plan is possible");
			expect(text).toContain(
				"exact recovery submission from an adapted scaffold",
			);
			expect(text).toContain("leave unsubmitted variants untested");
			expect(text).toContain("do not guarantee semantic acceptance");
			expect(text).toContain("never invent evidence or bypass execution gates");
			expect(entries).toEqual([]);
			expect(publications).toEqual([]);
			expect(store.getState().tasks).toEqual({});
		},
	);

	it("exposes reporting guidance before unavailable recovery fields reach execute", () => {
		const { tools, entries } = createHarness({ dynamicTools: true });
		const plan = requireTool(tools, "task_plan");
		for (const guidance of [
			plan.description,
			...(plan.promptGuidelines ?? []),
		].filter((text) => text.includes("For pi-tasks rejections"))) {
			expect(guidance).toContain(
				"fields are absent from the installed tool schema",
			);
			expect(guidance).toContain("rather than submitting unsupported fields");
			expect(guidance).toContain("name omitted or changed fields");
		}
		expect(plan.description).toContain("For pi-tasks rejections");
		expect(
			plan.promptGuidelines?.some((text) =>
				text.includes("For pi-tasks rejections"),
			),
		).toBe(true);
		const schema = plan.parameters as unknown as ToolSchema;
		const stepProperties = schema.properties?.plan_steps?.items?.properties;
		expect(stepProperties).not.toHaveProperty("decompositionStatus");
		expect(stepProperties).not.toHaveProperty("granularityCheck");
		expect(entries).toEqual([]);
	});

	it("emits a schema-valid task_plan scaffold from rejection recovery", async () => {
		const { tools, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");

		const rejected = await execute(
			plan,
			{
				title: "Reject me",
				objective: "Force the no-active-task recovery branch",
				acceptance_criteria: ["Recovery is a copyable scaffold"],
				plan_steps: [
					// Intentionally invalid: short text, vague output, no granularity
					// contract. Triggers TaskTransitionError before any task is created.
					{
						text: "Do thing",
						expectedOutput: "done",
						evidenceRequired: false,
						allowedActions: [],
					},
				],
				activate: true,
			},
			ctx,
		);

		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain("Error:");
		// The previous shape was `{ plan_steps: ["<atomic step contract>"] }`,
		// which is `string[]` and rejected by the plan_steps schema. The fix
		// emits a copyable, schema-valid scaffold.
		const details = rejected.details as {
			rejected?: boolean;
			reason?: string;
			retry_with?: string;
			minimum_params?: Record<string, unknown>;
		};
		expect(details.rejected).toBe(true);
		expect(details.retry_with).toBe("task_plan");

		const minimumParams = details.minimum_params;
		expect(minimumParams).toBeDefined();
		// Top-level fields required by the task_plan schema.
		expect(typeof minimumParams?.title).toBe("string");
		expect(typeof minimumParams?.objective).toBe("string");
		expect(Array.isArray(minimumParams?.acceptance_criteria)).toBe(true);
		expect(minimumParams?.activate).toBe(true);

		assertSchema(plan.parameters, minimumParams);
		// Public planning inputs must not expose reducer-owned assessment fields.
		const planSteps = minimumParams?.plan_steps as Array<
			Record<string, unknown>
		>;
		expect(Array.isArray(planSteps)).toBe(true);
		expect(planSteps.length).toBeGreaterThan(0);
		for (const step of planSteps) {
			expect(typeof step.text).toBe("string");
			expect((step.text as string).length).toBeGreaterThanOrEqual(8);
			expect(typeof step.expectedOutput).toBe("string");
			expect((step.expectedOutput as string).length).toBeGreaterThanOrEqual(12);
			expect(step.evidenceRequired).toBe(true);
			expect(Array.isArray(step.allowedActions)).toBe(true);
			const allowed = step.allowedActions as string[];
			expect(allowed.length).toBeGreaterThan(0);
			expect(allowed.length).toBeLessThanOrEqual(3);
			expect(step).not.toHaveProperty("decompositionStatus");
			expect(step).not.toHaveProperty("granularityCheck");
		}

		// End-to-end proof: the recovery scaffold, when filled in with real
		// values and resubmitted to task_plan, creates a valid task. The
		// placeholders alone are not a real plan; fill in concrete values.
		const realParams = {
			...minimumParams,
			title: "Refilled recovery plan",
			objective: "Verify the scaffold round-trips through task_plan",
			acceptance_criteria: [
				"Task is created from the recovery scaffold",
				"Task becomes active immediately",
			],
			plan_steps: [
				{
					text: "Submit the revised recovery plan",
					expectedOutput: "Recovery plan creates task T1",
					criterionRefs: [1],
					evidenceRequired: true,
					allowedActions: ["task_evidence"],
				},
			],
		};
		assertSchema(plan.parameters, realParams);
		const created = await execute(plan, realParams, ctx);
		expect(created.content[0]?.text).toContain("Created task");
		expect(store.getState().tasks.T1?.id).toBe("T1");
		expect(store.getState().activeTaskId).toBe("T1");
	});

	it("atomically verifies the current step and makes exact retries a no-op", async () => {
		const { tools, entries, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const verify = requireTool(tools, "task_verify_step");
		await execute(
			plan,
			{
				title: "Atomic verification",
				objective: "Record proof and advance in one event",
				acceptance_criteria: ["The first step is verified"],
				plan_steps: [
					{
						text: "Run focused verification",
						expectedOutput: "Focused verification passes",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["npm test"],
						decompositionStatus: "atomic",
						granularityCheck: {
							isAtomic: true,
							reason: "One test command has one observable result",
							canBeDoneInOneAgentAction: true,
							hasSingleObservableOutput: true,
							hasSingleVerificationMethod: true,
							hasNoHiddenSubtasks: true,
						},
					},
					{
						text: "Validate the package artifact",
						expectedOutput: "Package artifact is valid",
						evidenceRequired: true,
						allowedActions: ["npm pack --dry-run"],
						decompositionStatus: "atomic",
						granularityCheck: {
							isAtomic: true,
							reason: "One package command has one observable result",
							canBeDoneInOneAgentAction: true,
							hasSingleObservableOutput: true,
							hasSingleVerificationMethod: true,
							hasNoHiddenSubtasks: true,
						},
					},
				],
				activate: true,
			},
			ctx,
		);

		const params = {
			task_id: "T1",
			step_id: "T1-S1",
			type: "test",
			level: "unit_test",
			summary: "Focused unit test passed",
			references: ["test/unit/tools-fork-contracts.test.ts"],
			quality: {
				source: "npm test",
				reproducible: true,
				verifier: "tool",
				artifactRefs: ["test/unit/tools-fork-contracts.test.ts"],
				observedOutput: "all focused tests passed",
			},
		};
		const before = entries.length;
		const verified = await execute(verify, params, ctx);

		expect(verified.isError).not.toBe(true);
		expect(entries).toHaveLength(before + 1);
		expect(entries.at(-1)?.type).toBe("task.step_verified");
		expect(store.getState().tasks.T1?.planSteps[0]?.status).toBe("done");
		expect(store.getState().tasks.T1?.planSteps[1]?.status).toBe("active");
		expect(store.getState().tasks.T1?.evidence).toHaveLength(1);
		expect(store.getState().tasks.T1?.acceptanceCriteria[0]?.status).toBe(
			"pending",
		);

		const retried = await execute(verify, params, ctx);
		expect(retried.content[0]?.text).toContain("retry made no changes");
		expect(entries).toHaveLength(before + 1);
		expect(store.getState().tasks.T1?.evidence).toHaveLength(1);

		const changedQuality = await execute(
			verify,
			{
				...params,
				quality: { ...params.quality, reproducible: false },
			},
			ctx,
		);
		expect(changedQuality.isError).toBe(true);
		expect(changedQuality.content[0]?.text).toContain(
			"evidence must be reproducible",
		);
		expect(entries).toHaveLength(before + 1);

		const changedCriteria = await execute(
			verify,
			{ ...params, criterion_ids: ["T1-AC999"] },
			ctx,
		);
		expect(changedCriteria.isError).toBe(true);
		expect(changedCriteria.content[0]?.text).toContain(
			"Verification criteria must belong to plan step T1-S1",
		);
		expect(entries).toHaveLength(before + 1);
	});

	it("exposes plan reconciliation discipline in Pi and description-only hosts", () => {
		const { tools } = createHarness();
		for (const name of ["task_plan", "task_resume"]) {
			const tool = requireTool(tools, name);
			for (const guidance of [
				tool.description,
				tool.promptGuidelines?.join(" ") ?? "",
			]) {
				expect(guidance).toContain("task_rework adds review remediation");
				expect(guidance).toContain("before_step_id");
				expect(guidance).toContain("before implementation");
				expect(guidance).toContain("task_replan when available");
				expect(guidance).toContain("do not bypass the contract");
			}
		}
		expect(requireTool(tools, "task_rework").description).toContain(
			"does not replace a malformed plan",
		);
		const updateGuidance = requireTool(tools, "task_update").description;
		for (const clause of [
			"never merely to clear tracking warnings",
			"Scope requires activity",
			"cancellation requires reason",
			"step_granularity_check",
			"preserves its ID and verification obligations",
			"genuine compound work still requires task_decompose",
		]) {
			expect(updateGuidance).toContain(clause);
		}
	});
});
