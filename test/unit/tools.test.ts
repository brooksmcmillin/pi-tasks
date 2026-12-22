import { describe, expect, it, vi } from "vitest";
import {
	MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH,
	MAX_EVIDENCE_REFERENCE_LENGTH,
	MAX_EVIDENCE_SUMMARY_LENGTH,
} from "../../src/model.ts";
import { createTaskRuntimeStore } from "../../src/store.ts";
import { assertSchema } from "./assert-schema.ts";
import { fakeSemanticRuntime } from "./semantic-fixture.ts";

import {
	createHarness,
	execute,
	requireTool,
	type ToolSchema,
} from "./tool-harness.ts";

describe("registered task tools", () => {
	it("projects prompt guidelines into tool descriptions for hosts that ignore custom fields", () => {
		const { tools } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const evidence = requireTool(tools, "task_evidence");

		expect(plan.promptGuidelines).toContain(
			"For standalone Pi contracts only: Use task_plan for multi-step work before implementation when no suitable active task exists.",
		);
		expect(plan.description).toContain("Agent guidance:");
		expect(plan.description).toContain(
			"Use task_plan for multi-step work before implementation when no suitable active task exists.",
		);
		expect(evidence.promptGuidelines).toContain(
			"For standalone Pi contracts only: Use task_evidence for tests, commands, reviews, files, dogfood, or explicit user acceptance.",
		);
		expect(evidence.description).toContain("Agent guidance:");
		expect(evidence.description).toContain(
			"Use task_evidence for tests, commands, reviews, files, dogfood, or explicit user acceptance.",
		);
	});

	it("removes caller-authored semantic judgments from plan schemas", () => {
		const { tools } = createHarness();
		for (const [toolName, collectionName] of [
			["task_plan", "plan_steps"],
			["task_decompose", "child_steps"],
		] as const) {
			const tool = requireTool(tools, toolName);
			const schema = tool.parameters as ToolSchema;
			const stepSchema = schema.properties?.[collectionName]?.items;
			expect(stepSchema?.properties).not.toHaveProperty("granularityCheck");
			expect(stepSchema?.properties).not.toHaveProperty("decompositionStatus");
			expect(stepSchema?.additionalProperties).toBe(false);
		}
	});

	it("keeps lazy control descriptions compact when native tool activation is available", () => {
		const { tools } = createHarness({ dynamicTools: true });
		const plan = requireTool(tools, "task_plan");
		const evidence = requireTool(tools, "task_evidence");

		expect(plan.description).toContain("Agent guidance:");
		expect(evidence.promptGuidelines).toBeUndefined();
		expect(evidence.description).not.toContain("Agent guidance:");
		expect(evidence.description).toBe(
			"Optional Pi-local working aid for Nexus-managed work; never gates external work or closeout. Attach verification evidence to a task and optionally satisfy acceptance criteria.",
		);
	});

	it.each([false, true])(
		"awaits task-tool activation and reports the committed task (activation failed: %s)",
		async (fail) => {
			const activationStarted = Promise.withResolvers<void>();
			const activationGate = Promise.withResolvers<void>();
			const { activeTools, ctx, tools } = createHarness({
				dynamicTools: true,
				setActiveTools: async () => {
					activationStarted.resolve();
					await activationGate.promise;
					if (fail) throw new Error("host unavailable");
				},
			});
			const pending = execute(
				requireTool(tools, "task_plan"),
				{
					title: "Async activation",
					objective: "Wait for native task-tool activation",
					acceptance_criteria: ["Task controls are active before return"],
					plan_steps: [
						{
							text: "Activate task controls",
							expectedOutput: "The active tool roster contains task_update",
							evidenceRequired: true,
						},
					],
				},
				ctx,
			);
			let settled = false;
			void pending.then(() => {
				settled = true;
			});

			await activationStarted.promise;
			expect(settled).toBe(false);
			activationGate.resolve();

			const result = await pending;
			expect(result.isError).not.toBe(true);
			if (fail) {
				expect(result.content[0].text).toContain(
					"mutation persisted but task tool activation failed: host unavailable",
				);
				expect(result.content[0].text).toContain(
					"Do not retry the committed mutation",
				);
			} else {
				expect(activeTools).toContain("task_update");
			}
		},
	);

	it("uses an omp-compatible task_evidence schema with required quality fields", () => {
		const { tools } = createHarness();
		const evidence = requireTool(tools, "task_evidence");
		const schema = evidence.parameters as ToolSchema;

		expect(schema.type).toBe("object");
		expect(schema.required).toEqual(
			expect.arrayContaining([
				"task_id",
				"type",
				"level",
				"summary",
				"passed",
				"references",
				"quality",
			]),
		);
		expect(schema.properties?.type?.enum).toEqual(
			expect.arrayContaining(["command", "test", "dogfood", "review"]),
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
		expect(schema.properties?.role?.enum).toEqual(["acceptance", "diagnostic"]);
		expect(schema.properties?.supersedes_evidence_ids?.type).toBe("array");
		expect(schema.properties?.reason?.description).toContain(
			"Required non-empty explanation",
		);
		expect(evidence.promptGuidelines).toContain(
			"For standalone Pi contracts only: For expected or remediated fail-first results, use role diagnostic; diagnostic evidence remains visible and may support diagnostic steps, but cannot satisfy criteria or task completion.",
		);
		expect(evidence.description).toContain("supersedes_evidence_ids");
		expect(schema).not.toHaveProperty("oneOf");
		expect(schema.properties?.summary?.maxLength).toBe(
			MAX_EVIDENCE_SUMMARY_LENGTH,
		);
		expect(schema.properties?.references?.items?.maxLength).toBe(
			MAX_EVIDENCE_REFERENCE_LENGTH,
		);
		expect(schema.properties?.quality?.properties?.source?.maxLength).toBe(
			MAX_EVIDENCE_REFERENCE_LENGTH,
		);
		expect(schema.properties?.quality?.properties?.command?.maxLength).toBe(
			MAX_EVIDENCE_REFERENCE_LENGTH,
		);
		expect(
			schema.properties?.quality?.properties?.artifactRefs?.items?.maxLength,
		).toBe(MAX_EVIDENCE_REFERENCE_LENGTH);
		expect(
			schema.properties?.quality?.properties?.observedOutput?.maxLength,
		).toBe(MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH);
	});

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

	it("returns a copyable task_evidence example after quality rejection", async () => {
		const { tools, ctx } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const evidence = requireTool(tools, "task_evidence");

		await execute(
			plan,
			{
				title: "Evidence recovery",
				objective: "Verify task_evidence recovery example",
				acceptance_criteria: ["Recovery example is returned"],
				plan_steps: [
					{
						text: "Record command evidence",
						expectedOutput: "Rejected evidence includes a corrected example",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["task_evidence"],
					},
				],
				activate: true,
			},
			ctx,
		);

		const rejected = await execute(
			evidence,
			{
				task_id: "T1",
				type: "command",
				level: "e2e_smoke",
				summary: "npm test passed",
				passed: "true",
				references: ["npm test"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "local shell",
					reproducible: true,
					verifier: "tool",
					artifactRefs: ["npm test"],
					command: "npm test",
				},
			},
			ctx,
		);

		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain(
			"Unvalidated evidence retry template",
		);
		expect(rejected.content[0]?.text).not.toContain("Minimal working");
		expect(rejected.content[0]?.text).toContain('"command": "npm test"');
		expect(rejected.content[0]?.text).toContain(
			'"observedOutput": "<concise observed output',
		);
		expect(rejected.details).toMatchObject({
			rejected: true,
			retry_example: {
				task_id: "T1",
				type: "command",
				quality: {
					command: "npm test",
					observedOutput:
						"<concise observed output from the command/test/dogfood run>",
				},
			},
		});
	});

	it("keeps required verification commands in test and dogfood retry templates", async () => {
		for (const type of ["test", "dogfood"] as const) {
			const { tools, entries, ctx } = createHarness();
			const plan = requireTool(tools, "task_plan");
			const evidence = requireTool(tools, "task_evidence");
			await execute(
				plan,
				{
					title: `${type} recovery`,
					objective: `Verify ${type} recovery command`,
					acceptance_criteria: ["Recovery preserves the verification command"],
					plan_steps: [
						{
							text: `Record ${type} evidence`,
							expectedOutput: `${type} retry template preserves its command`,
							allowedActions: ["task_evidence"],
						},
					],
				},
				ctx,
			);

			const rejected = await execute(
				evidence,
				{
					task_id: "T1",
					type,
					level: "not_verified",
					summary: `${type} run reported 7 passed`,
					passed: "true",
					references: ["npm test"],
					step_ids: ["T1-S1"],
					quality: {
						source: "local fixture",
						reproducible: true,
						verifier: "tool",
						command: "npm test",
						artifactRefs: ["npm test"],
						observedOutput: "Tests 7 passed (7)",
					},
				},
				ctx,
			);

			expect(rejected.isError).toBe(true);
			expect(rejected.details).toMatchObject({
				retry_example: {
					type,
					quality: {
						command: "npm test",
					},
				},
			});
			expect(entries).toHaveLength(1);
		}
	});

	it("replaces every over-limit retry field without truncating submitted values", async () => {
		const { tools, entries, ctx } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const evidence = requireTool(tools, "task_evidence");
		await execute(
			plan,
			{
				title: "Bounded recovery",
				objective: "Verify bounded evidence retry fields",
				acceptance_criteria: ["Retry fields respect declared limits"],
				plan_steps: [
					{
						text: "Record bounded evidence",
						expectedOutput: "Rejected evidence returns bounded retry fields",
						allowedActions: ["task_evidence"],
					},
				],
			},
			ctx,
		);
		const longSummary = "s".repeat(MAX_EVIDENCE_SUMMARY_LENGTH + 1);
		const longReference = "r".repeat(MAX_EVIDENCE_REFERENCE_LENGTH + 1);
		const longSource = "u".repeat(MAX_EVIDENCE_REFERENCE_LENGTH + 1);
		const longCommand = "c".repeat(MAX_EVIDENCE_REFERENCE_LENGTH + 1);
		const longArtifact = "a".repeat(MAX_EVIDENCE_REFERENCE_LENGTH + 1);
		const longOutput = "o".repeat(MAX_EVIDENCE_OBSERVED_OUTPUT_LENGTH + 1);

		const rejected = await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				summary: longSummary,
				passed: "true",
				references: [longReference],
				step_ids: ["T1-S1"],
				quality: {
					source: longSource,
					reproducible: true,
					verifier: "tool",
					command: longCommand,
					artifactRefs: [longArtifact],
					observedOutput: longOutput,
				},
			},
			ctx,
		);

		expect(rejected.isError).toBe(true);
		expect(rejected.details).toMatchObject({
			retry_example: {
				summary:
					"<concise evidence summary; put long output in quality.artifactRefs>",
				references: ["<short-artifact-or-command-reference>"],
				quality: {
					source: "<concise evidence source>",
					command:
						"Original command recorded in <path-to-saved-command-and-output>",
					artifactRefs: [
						"<short-artifact-reference>",
						"<path-to-saved-command-and-output>",
					],
					observedOutput:
						"<concise observed output from the command/test/dogfood run>",
				},
			},
		});
		const retryText = rejected.content[0]?.text ?? "";
		expect(retryText).not.toContain(longSummary);
		expect(retryText).not.toContain(longReference);
		expect(retryText).not.toContain(longSource);
		expect(retryText).not.toContain(longCommand);
		expect(retryText).not.toContain(longArtifact);
		expect(retryText).not.toContain(longOutput);
		expect(entries).toHaveLength(1);
	});

	it("returns targeted task_update recovery for missing scope fields", async () => {
		const { tools, entries, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const update = requireTool(tools, "task_update");
		await execute(
			plan,
			{
				title: "Scope recovery",
				objective: "Verify conditional scope update recovery",
				acceptance_criteria: ["Scope recovery names the missing field"],
				plan_steps: [
					{
						text: "Verify the current fixture checksum",
						expectedOutput: "One fixture inspection record",
						allowedActions: ["Read current fixture"],
					},
				],
			},
			ctx,
		);

		const missingActivity = await execute(
			update,
			{ task_id: "T1", scope: "within_step" },
			ctx,
		);
		expect(missingActivity.isError).toBe(true);
		expect(missingActivity.details).toMatchObject({
			retry_with: "task_update",
			correct_rejected_call_first: true,
			minimum_params: {
				task_id: "T1",
				activity: "<meaningful activity performed>",
				scope: "within_step",
			},
		});
		expect(missingActivity.content[0]?.text).toContain(
			'- minimum_params: {"task_id":"T1","scope":"within_step","activity":"<meaningful activity performed>"}',
		);
		expect(missingActivity.content[0]?.text).not.toContain(
			"Do now: task_evidence",
		);
		expect(entries).toHaveLength(1);

		const missingActivityAndReason = await execute(
			update,
			{ task_id: "T1", scope: "off_plan" },
			ctx,
		);
		expect(missingActivityAndReason.isError).toBe(true);
		expect(missingActivityAndReason.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				activity: "<meaningful activity performed>",
				scope: "off_plan",
				scope_reason:
					"<why this scope change or off-plan activity was necessary>",
			},
		});
		expect(entries).toHaveLength(1);

		const withinStep = await execute(
			update,
			{
				task_id: "T1",
				activity: "Inspected the current fixture",
				scope: "within_step",
			},
			ctx,
		);
		expect(withinStep.isError).not.toBe(true);
		expect(entries).toHaveLength(2);

		const activityOnly = await execute(
			update,
			{ task_id: "T1", activity: "Recorded the fixture checksum" },
			ctx,
		);
		expect(activityOnly.isError).not.toBe(true);
		expect(entries).toHaveLength(3);

		const missingReason = await execute(
			update,
			{
				task_id: "T1",
				activity: "Inspected an extra fixture",
				scope: "off_plan",
			},
			ctx,
		);
		expect(missingReason.isError).toBe(true);
		expect(missingReason.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				activity: "Inspected an extra fixture",
				scope: "off_plan",
				scope_reason:
					"<why this scope change or off-plan activity was necessary>",
			},
		});
		expect(missingReason.content[0]?.text).toContain(
			'"scope_reason":"<why this scope change or off-plan activity was necessary>"',
		);
		expect(entries).toHaveLength(3);

		const offPlan = await execute(
			update,
			{
				task_id: "T1",
				activity: "Inspected an extra fixture",
				scope: "off_plan",
				scope_reason: "Needed to compare fixture formats",
			},
			ctx,
		);
		expect(offPlan.isError).not.toBe(true);
		expect(entries).toHaveLength(4);
		expect(store.getState().tasks.T1?.warnings).toContain(
			"off_plan: Inspected an extra fixture (Needed to compare fixture formats)",
		);

		const unrelatedRejection = await execute(
			update,
			{ task_id: "T1", step_id: "T1-S1", step_status: "done" },
			ctx,
		);
		expect(unrelatedRejection.isError).toBe(true);
		expect(unrelatedRejection.details).toMatchObject({
			retry_with: "task_verify_step",
		});
		expect(entries).toHaveLength(4);
	});

	it("preserves ExtensionAPI method receivers when appending task events", async () => {
		const { tools, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const decision = requireTool(tools, "task_decision");

		const created = await execute(
			plan,
			{
				title: "Receiver compatibility",
				objective:
					"Verify task_plan works with receiver-bound ExtensionAPI methods",
				acceptance_criteria: ["Task event is appended through ExtensionAPI"],
				plan_steps: [
					{
						text: "Record receiver compatibility evidence",
						expectedOutput: "Receiver-bound appendEntry stores a task event",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["task_plan"],
					},
				],
				activate: true,
			},
			ctx,
		);

		expect(created.content[0]?.text).toContain("Created task T1");
		expect(store.getState().tasks.T1?.title).toBe("Receiver compatibility");
		const recorded = await execute(
			decision,
			{
				task_id: "T1",
				question: "Which host API style must pi-tasks support?",
				decision:
					"Support both closure-backed and receiver-bound ExtensionAPI methods",
				decided_by: "agent",
				rationale:
					"Pi uses closure-backed methods; OMP may use receiver-bound methods.",
			},
			ctx,
		);

		expect(recorded.content[0]?.text).toContain("Recorded decision D1");
		expect(store.getState().tasks.T1?.decisions[0]?.decision).toBe(
			"Support both closure-backed and receiver-bound ExtensionAPI methods",
		);
	});

	it("does not consume task IDs for rejected task_plan calls", async () => {
		const { tools, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");

		const rejected = await execute(
			plan,
			{
				title: "Bad plan",
				objective: "Exercise rejection",
				acceptance_criteria: ["Bad plan is rejected"],
				plan_steps: [
					{
						text: "Do the thing",
						expectedOutput: "Something happens",
						evidenceRequired: true,
					},
				],
				activate: true,
			},
			ctx,
		);
		expect(rejected.content[0]?.text).toContain("Error:");
		expect(Object.keys(store.getState().tasks)).toEqual([]);

		const created = await execute(
			plan,
			{
				title: "Good plan",
				objective: "Create a valid task after a rejected plan",
				acceptance_criteria: ["Valid plan is recorded"],
				plan_steps: [
					{
						text: "Record valid plan evidence",
						expectedOutput: "Valid plan evidence is ready",
						evidenceRequired: true,
						allowedActions: ["task_evidence"],
					},
				],
				activate: true,
			},
			ctx,
		);

		expect(created.content[0]?.text).toContain("Created task T1");
		expect(store.getState().tasks.T1?.id).toBe("T1");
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

	it("allocates unique task IDs after concurrent semantic assessments finish", async () => {
		const fixture = fakeSemanticRuntime();
		const classify = fixture.modelRegistry?.classify;
		if (!classify) throw new Error("Expected classifier fixture");
		const releases: Array<() => void> = [];
		const { tools, ctx, store } = createHarness({
			semanticRuntime: {
				model: fixture.model,
				modelRegistry: {
					...fixture.modelRegistry,
					classify: async (model, classifierContext, options) => {
						const gate = Promise.withResolvers<void>();
						releases.push(gate.resolve);
						await gate.promise;
						return classify(model, classifierContext, options);
					},
				},
			},
		});
		const plan = requireTool(tools, "task_plan");
		const params = (title: string) => ({
			title,
			objective: `Create ${title}`,
			acceptance_criteria: [`${title} is persisted`],
			plan_steps: [
				{
					text: `Record ${title}`,
					expectedOutput: `${title} event is persisted`,
					evidenceRequired: true,
				},
			],
			activate: true,
		});

		const first = execute(plan, params("Concurrent A"), ctx);
		const second = execute(plan, params("Concurrent B"), ctx);
		await Promise.resolve();
		expect(releases).toHaveLength(2);
		releases[1]?.();
		const secondResult = await second;
		releases[0]?.();
		const firstResult = await first;

		expect(secondResult.content[0]?.text).toContain("Created task T1");
		expect(firstResult.content[0]?.text).toContain("Created task T2");
		expect(Object.keys(store.getState().tasks).sort()).toEqual(["T1", "T2"]);
	});

	it("create, update, evidence, complete, and replay through custom entries", async () => {
		const { tools, entries, ctx, store, ui } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const update = requireTool(tools, "task_update");
		const evidence = requireTool(tools, "task_evidence");
		const complete = requireTool(tools, "task_complete");
		const focus = requireTool(tools, "task_focus");
		const next = requireTool(tools, "task_next");
		const resume = requireTool(tools, "task_resume");

		const created = await execute(
			plan,
			{
				title: "Tool MVP",
				objective: "Verify tools",
				acceptance_criteria: ["Tool creates task"],
				plan_steps: [
					{
						text: "Verify tool harness",
						expectedOutput: "Harness evidence is recorded",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["run unit harness"],
					},
				],
				activate: true,
			},
			ctx,
		);
		expect(created.content[0]?.text).toContain("pi-tasks resume");
		expect(created.details).toMatchObject({ taskId: "T1" });
		expect((created.details as { tasks?: unknown }).tasks).toBeUndefined();
		expect(ui.status).toContain("Task T1 active");
		expect(ui.widget?.join("\n")).toContain("Active task: T1");
		const focused = await execute(focus, {}, ctx);
		expect(focused.content[0]?.text).toContain("Current step: T1-S1");
		expect(focused.content[0]?.text).toContain("Expected output");
		const nextResult = await execute(next, {}, ctx);
		expect(nextResult.content[0]?.text).toContain("Recommended tool");
		expect(nextResult.content[0]?.text).toContain("Current step lock: T1-S1");
		const resumed = await execute(resume, {}, ctx);
		expect(resumed.content[0]?.text).toContain("pi-tasks resume");
		expect(resumed.content[0]?.text).toContain("Current step: T1-S1");
		await execute(
			update,
			{ task_id: "T1", progress: 50, next_action: "attach evidence" },
			ctx,
		);
		const rejected = await execute(
			complete,
			{ task_id: "T1", summary: "too soon", evidence_ids: [] },
			ctx,
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain("retry_with");
		expect(rejected.content[0]?.text).toContain("pi-tasks resume");
		expect(rejected.details).toMatchObject({
			rejected: true,
			do_not_retry_same_call: true,
		});
		const firstEvidence = await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				summary: "fake tool harness passed",
				passed: "true",
				references: ["vitest tool harness"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "vitest",
					reproducible: true,
					verifier: "tool",
					artifactRefs: ["vitest tool harness"],
					observedOutput: "fake tool harness passed",
				},
			},
			ctx,
		);
		expect(firstEvidence.content[0]?.text).toContain("Recorded evidence");
		expect(
			(firstEvidence.details as { tasks?: unknown }).tasks,
		).toBeUndefined();
		const duplicateEvidence = await execute(
			evidence,
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				summary: "fake tool harness passed",
				passed: "true",
				references: ["vitest tool harness"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "vitest",
					reproducible: true,
					verifier: "tool",
					artifactRefs: ["vitest tool harness"],
					observedOutput: "fake tool harness passed",
				},
			},
			ctx,
		);
		expect(duplicateEvidence.content[0]?.text).toContain(
			"Evidence already recorded",
		);
		expect(store.getState().tasks.T1?.evidence).toHaveLength(1);
		await execute(
			update,
			{ task_id: "T1", step_id: "T1-S1", step_status: "done" },
			ctx,
		);
		await execute(
			complete,
			{ task_id: "T1", summary: "done", evidence_ids: ["E1"] },
			ctx,
		);

		expect(store.getState().tasks.T1?.status).toBe("done");
		expect(entries).toHaveLength(5);
		expect(ui.status).toBeUndefined();

		const replayed = createTaskRuntimeStore();
		replayed.replay(ctx.sessionManager.getBranch());
		expect(replayed.getState().tasks.T1?.status).toBe("done");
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
			references: ["test/unit/tools.test.ts"],
			quality: {
				source: "npm test",
				reproducible: true,
				verifier: "tool",
				artifactRefs: ["test/unit/tools.test.ts"],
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

	it("reports a committed update when the widget refresh fails", async () => {
		let failWidget = false;
		const { tools, entries, ctx, store } = createHarness({
			setWidget: () => {
				if (failWidget) throw new Error("widget failed");
			},
		});
		const plan = requireTool(tools, "task_plan");
		const update = requireTool(tools, "task_update");
		const created = await execute(
			plan,
			{
				title: "Post-commit recovery",
				objective: "Verify post-commit recovery behavior",
				acceptance_criteria: ["The committed update remains recoverable"],
				plan_steps: [
					{
						text: "Verify the update harness",
						expectedOutput: "Harness state records the update",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["task_update"],
					},
				],
			},
			ctx,
		);
		expect(created.isError, created.content[0]?.text).not.toBe(true);

		failWidget = true;
		const result = await execute(
			update,
			{
				task_id: "T1",
				status: "blocked",
				note: "pause",
				blocker: {
					reason: "Waiting for an external dependency",
					blockedBy: "external",
					neededToUnblock: "Dependency becomes available",
				},
			},
			ctx,
		);

		expect(result.isError, result.content[0]?.text).not.toBe(true);
		expect(result.content[0]?.text).toContain("Updated task T1");
		expect(result.content[0]?.text).toContain(
			"mutation persisted but task UI refresh failed: widget failed",
		);
		expect(result.content[0]?.text).toContain(
			"Do not retry the committed mutation",
		);
		expect(result.details).toMatchObject({
			taskId: "T1",
			status: "blocked",
			mode: "blocked",
			recommendedTool: "task_update",
		});
		expect(store.getState().activeTaskId).toBe("T1");
		expect(entries).toHaveLength(2);

		const replayed = createTaskRuntimeStore();
		replayed.replay(ctx.sessionManager.getBranch());
		expect(replayed.getState().tasks.T1?.status).toBe("blocked");
	});

	it("records a new failed occurrence after an identical failure was superseded", async () => {
		vi.useFakeTimers();
		try {
			const { tools, ctx, store } = createHarness();
			const plan = requireTool(tools, "task_plan");
			const evidence = requireTool(tools, "task_evidence");
			await execute(
				plan,
				{
					title: "Regression evidence",
					objective: "Preserve a failed rerun after a prior recovery",
					acceptance_criteria: ["The latest gate result remains authoritative"],
					plan_steps: [
						{
							text: "Record the gate result",
							expectedOutput: "The gate occurrence is retained",
							evidenceRequired: true,
							allowedActions: ["task_evidence"],
						},
					],
				},
				ctx,
			);
			const failedParams = {
				task_id: "T1",
				type: "review",
				level: "release_grade_e2e",
				summary: "techlead gate failed",
				passed: "false",
				references: ["techlead gate"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "techlead gate",
					reproducible: true,
					verifier: "user",
					command: "run techlead gate",
					artifactRefs: ["techlead gate"],
					observedOutput: "techlead gate failed",
				},
			};

			vi.setSystemTime("2026-06-18T00:00:01.000Z");
			await execute(evidence, failedParams, ctx);
			vi.setSystemTime("2026-06-18T00:00:02.000Z");
			await execute(
				evidence,
				{
					...failedParams,
					summary: "techlead gate passed",
					passed: "true",
					supersedes_evidence_ids: ["E1"],
					reason: "Passing rerun",
					quality: {
						...failedParams.quality,
						observedOutput: "techlead gate passed",
					},
				},
				ctx,
			);
			vi.setSystemTime("2026-06-18T00:00:03.000Z");
			const regression = await execute(evidence, failedParams, ctx);
			const task = store.getState().tasks.T1;

			expect(regression.content[0]?.text).toContain("Recorded evidence E3");
			expect(task.evidence.map((item) => item.id)).toEqual(["E1", "E2", "E3"]);
			expect(task.planSteps[0].evidenceIds).toContain("E3");
			expect(task.evidence[2].passed).toBe(false);
			expect(regression.details).toEqual(
				expect.objectContaining({ taskId: "T1" }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("decomposes a coarse step before execution", async () => {
		const { tools, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const check = requireTool(tools, "task_granularity_check");
		const decompose = requireTool(tools, "task_decompose");
		const update = requireTool(tools, "task_update");

		await execute(
			plan,
			{
				title: "Recursive breakdown",
				objective: "Verify decomposition gate",
				acceptance_criteria: ["Step is atomic before execution"],
				plan_steps: [
					{
						text: "Implement release workflow",
						expectedOutput: "Release workflow is verified",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["inspect", "build", "test"],
					},
				],
			},
			ctx,
		);
		const checkResult = await execute(check, {}, ctx);
		expect(checkResult.content[0]?.text).toContain("Next allowed action");
		const rejected = await execute(
			update,
			{ task_id: "T1", step_id: "T1-S1", step_status: "done" },
			ctx,
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain("task_decompose");
		await execute(
			decompose,
			{
				task_id: "T1",
				step_id: "T1-S1",
				reason: "Split into atomic verification steps",
				child_steps: [
					{
						text: "Run package dry-run",
						expectedOutput: "npm pack dry-run succeeds",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["npm pack --dry-run"],
					},
					{
						text: "Record package dry-run evidence",
						expectedOutput: "Evidence is attached to criterion",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["task_evidence"],
					},
				],
			},
			ctx,
		);
		expect(store.getState().tasks.T1?.planSteps[0]?.id).toBe("T1-S1.1");
		expect(store.getState().tasks.T1?.planSteps[0]?.status).toBe("active");
		expect(store.getState().tasks.T1?.currentStep).toBe("Run package dry-run");
	});

	it("does not consume evidence IDs when state changes during assessment", async () => {
		const fixture = fakeSemanticRuntime();
		const classify = fixture.modelRegistry?.classify;
		if (!classify) throw new Error("Expected classifier fixture");
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let evidenceCalls = 0;
		const { tools, ctx } = createHarness({
			semanticRuntime: {
				model: fixture.model,
				modelRegistry: {
					...fixture.modelRegistry,
					classify: async (model, classifierContext, options) => {
						if ("passing_evidence_supported" in classifierContext.questions) {
							evidenceCalls += 1;
							if (evidenceCalls === 1) {
								started.resolve();
								await gate.promise;
							}
						}
						return classify(model, classifierContext, options);
					},
				},
			},
		});
		const plan = requireTool(tools, "task_plan");
		const update = requireTool(tools, "task_update");
		const evidence = requireTool(tools, "task_evidence");
		await execute(
			plan,
			{
				title: "Stale evidence",
				objective: "Reject semantic evidence for a closed step",
				acceptance_criteria: ["Only current-step evidence is persisted"],
				plan_steps: [
					{
						text: "Certify the first fixture digest",
						expectedOutput: "The first fixture inspection is recorded",
						evidenceRequired: true,
					},
					{
						text: "Certify the second fixture digest",
						expectedOutput: "The second fixture inspection is recorded",
						evidenceRequired: true,
					},
				],
			},
			ctx,
		);
		const evidenceParams = (stepId: string, fixture: string) => ({
			task_id: "T1",
			type: "test",
			level: "integration_test",
			summary: `${fixture} inspection returned PASS`,
			passed: "true",
			references: [fixture],
			criterion_ids: ["T1-AC1"],
			step_ids: [stepId],
			quality: {
				source: "semantic fixture",
				reproducible: true,
				verifier: "tool",
				command: `inspect ${fixture}`,
				artifactRefs: [fixture],
				observedOutput: `${fixture} inspection returned PASS`,
			},
		});
		const staleEvidence = execute(
			evidence,
			evidenceParams("T1-S1", "fixture-one"),
			ctx,
		);
		await started.promise;
		await execute(
			update,
			{
				task_id: "T1",
				step_id: "T1-S1",
				step_status: "skipped",
				note: "Simulate concurrent step closure",
			},
			ctx,
		);
		gate.resolve();
		const rejected = await staleEvidence;
		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain("current step T1-S2");

		const accepted = await execute(
			evidence,
			evidenceParams("T1-S2", "fixture-two"),
			ctx,
		);
		expect(accepted.content[0]?.text).toContain("Recorded evidence E1");
	});

	it("rejects a stale decomposition assessment when the parent changes in flight", async () => {
		const fixture = fakeSemanticRuntime();
		const classify = fixture.modelRegistry?.classify;
		if (!classify) throw new Error("Expected classifier fixture");
		let calls = 0;
		const gate = Promise.withResolvers<void>();
		const { tools, ctx, store } = createHarness({
			semanticRuntime: {
				model: fixture.model,
				modelRegistry: {
					...fixture.modelRegistry,
					classify: async (model, classifierContext, options) => {
						calls += 1;
						if (calls === 2) await gate.promise;
						return classify(model, classifierContext, options);
					},
				},
			},
		});
		const plan = requireTool(tools, "task_plan");
		const decompose = requireTool(tools, "task_decompose");
		const update = requireTool(tools, "task_update");
		await execute(
			plan,
			{
				title: "Stale decomposition",
				objective: "Reject semantic results for a changed parent",
				acceptance_criteria: ["No stale child steps are persisted"],
				plan_steps: [
					{
						text: "Implement release workflow",
						expectedOutput: "Release workflow is verified",
						evidenceRequired: true,
					},
				],
			},
			ctx,
		);

		const pending = execute(
			decompose,
			{
				task_id: "T1",
				step_id: "T1-S1",
				reason: "Split independent operations",
				child_steps: [
					{
						text: "Run package dry-run",
						expectedOutput: "Package dry-run succeeds",
						evidenceRequired: true,
					},
					{
						text: "Record package result",
						expectedOutput: "Package evidence is recorded",
						evidenceRequired: true,
					},
				],
			},
			ctx,
		);
		await Promise.resolve();
		const changed = await execute(
			update,
			{
				task_id: "T1",
				step_id: "T1-S1",
				step_status: "skipped",
				note: "Concurrent operator skipped the parent",
			},
			ctx,
		);
		expect(changed.isError).not.toBe(true);
		gate.resolve();
		const rejected = await pending;

		expect(rejected.isError).toBe(true);
		expect(rejected.content[0]?.text).toContain(
			"changed while semantic assessment was running",
		);
		expect(store.getState().tasks.T1?.planSteps).toHaveLength(1);
		expect(store.getState().tasks.T1?.planSteps[0]?.status).toBe("skipped");
	});

	it("recovers explicitly when a non-atomic step reaches maximum decomposition depth", async () => {
		const { tools, entries, ctx, store } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const check = requireTool(tools, "task_granularity_check");
		const decompose = requireTool(tools, "task_decompose");
		const update = requireTool(tools, "task_update");
		const focus = requireTool(tools, "task_focus");
		const next = requireTool(tools, "task_next");
		const resume = requireTool(tools, "task_resume");
		const childStep = {
			text: "Verify the synthetic fixture checksum",
			allowedActions: ["Validate fixture checksum"],
			expectedOutput: "A synthetic inspection record",
		};

		await execute(
			plan,
			{
				title: "Depth recovery",
				objective: "Recover from the maximum decomposition depth",
				acceptance_criteria: ["Recovery names an executable next tool"],
				plan_steps: [
					{
						...childStep,
						allowedActions: ["Read synthetic fixture"],
					},
				],
			},
			ctx,
		);

		let stepId = "T1-S1";
		for (let depth = 0; depth < 4; depth += 1) {
			const decomposed = await execute(
				decompose,
				{
					task_id: "T1",
					step_id: stepId,
					reason: "Reduce one synthetic layer",
					child_steps: [childStep, { ...childStep }],
				},
				ctx,
			);
			expect(decomposed.isError).not.toBe(true);
			stepId += ".1";
		}

		expect(store.getState().tasks.T1?.nextAction).toContain(
			"maximum decomposition depth reached",
		);
		const resumed = await execute(resume, {}, ctx);
		expect(resumed.details).toMatchObject({
			mode: "blocked",
			recommendedTool: "task_update",
			nextAllowedActions: expect.arrayContaining(["task_update", "read"]),
			minimumParams: {
				task_id: "T1",
				status: "blocked",
				blocker: {
					blockedBy: "ambiguity",
				},
			},
		});
		const focused = await execute(focus, {}, ctx);
		const nextResult = await execute(next, {}, ctx);
		const checked = await execute(
			check,
			{ task_id: "T1", step_id: stepId },
			ctx,
		);
		expect(resumed.content[0]?.text).toContain("Do now: task_update");
		expect(resumed.content[0]?.text).toContain("maximum decomposition depth");
		expect(focused.content[0]?.text).toContain(
			"Next allowed action: task_update",
		);
		expect(nextResult.content[0]?.text).toContain(
			"Recommended tool: task_update",
		);
		expect(checked.content[0]?.text).toContain(
			"Next allowed action: task_update",
		);
		const persistedAtLimit = entries.length;
		const rejectedScope = await execute(
			update,
			{ task_id: "T1", scope: "within_step" },
			ctx,
		);
		expect(rejectedScope.isError).toBe(true);
		expect(rejectedScope.details).toMatchObject({
			retry_with: "task_update",
			correct_rejected_call_first: true,
			minimum_params: {
				task_id: "T1",
				activity: "<meaningful activity performed>",
				scope: "within_step",
			},
		});
		expect(rejectedScope.content[0]?.text).not.toContain(
			"maximum decomposition depth",
		);
		expect(entries).toHaveLength(persistedAtLimit);
		const rejectedDone = await execute(
			update,
			{ task_id: "T1", step_id: stepId, step_status: "done" },
			ctx,
		);
		expect(rejectedDone.isError).toBe(true);
		expect(rejectedDone.content[0]?.text).toContain(
			"maximum decomposition depth while still non-atomic",
		);
		expect(rejectedDone.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				status: "blocked",
			},
		});
		expect(entries).toHaveLength(persistedAtLimit);

		const rejectedDecompose = await execute(
			decompose,
			{
				task_id: "T1",
				step_id: stepId,
				reason: "Try one more layer",
				child_steps: [childStep, { ...childStep }],
			},
			ctx,
		);
		expect(rejectedDecompose.isError).toBe(true);
		expect(rejectedDecompose.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				status: "blocked",
			},
			resume: {
				recommendedTool: "task_update",
			},
		});
		expect(entries).toHaveLength(persistedAtLimit);

		const blocked = await execute(
			update,
			{
				task_id: "T1",
				status: "blocked",
				blocker: {
					reason: "Plan step remains non-atomic at maximum decomposition depth",
					blockedBy: "ambiguity",
					neededToUnblock:
						"Create a flat successor task with the remaining scope",
				},
			},
			ctx,
		);
		expect(blocked.isError).not.toBe(true);
		expect(store.getState().tasks.T1?.status).toBe("blocked");
		expect(store.getState().activeTaskId).toBe("T1");
		const afterBlock = await execute(resume, {}, ctx);
		expect(afterBlock.details).toMatchObject({
			taskId: "T1",
			status: "blocked",
			mode: "blocked",
			recommendedTool: "task_update",
		});
	});

	it("checkpoints resume state as a snapshot custom entry", async () => {
		const { tools, entries, ctx } = createHarness();
		const plan = requireTool(tools, "task_plan");
		const checkpoint = requireTool(tools, "task_checkpoint");
		await execute(
			plan,
			{
				title: "Checkpoint",
				objective: "Verify checkpoint",
				acceptance_criteria: ["checkpoint exists"],
				plan_steps: [
					{
						text: "Create checkpoint",
						expectedOutput: "Snapshot includes resume",
						criterionIds: ["T1-AC1"],
						evidenceRequired: true,
						allowedActions: ["task_checkpoint"],
					},
				],
			},
			ctx,
		);
		const result = await execute(
			checkpoint,
			{ reason: "before compaction" },
			ctx,
		);
		expect(result.content[0]?.text).toContain("Checkpointed");
		const latestEntry = entries.at(-1);
		expect(latestEntry?.type).toBe("task.snapshot");
		expect(
			latestEntry?.type === "task.snapshot" && latestEntry.resume.currentStepId,
		).toBe("T1-S1");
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
