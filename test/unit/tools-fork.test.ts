import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEmptyState, TASK_EVENT_CUSTOM_TYPE } from "../../src/model.ts";
import {
	reduceTaskState,
	taskMutationAssessmentInput,
} from "../../src/reducer.ts";
import { buildTaskResume } from "../../src/render.ts";
import {
	hashPlanAssessmentInput,
	hashStepSemanticInput,
} from "../../src/semantic-assessment.ts";
import { createTaskRuntimeStore } from "../../src/store.ts";
import { registerTaskTools } from "../../src/tools.ts";
import { assertSchema } from "./assert-schema.ts";
import { fakeSemanticRuntime, fakeUsage } from "./semantic-fixture.ts";

import {
	createHarness,
	execute,
	FixedIds,
	requireTool,
} from "./tool-harness.ts";

describe("fork task tool contracts", () => {
	it("compacts registered planning rejection while retaining the exact call and leaving state untouched", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-rejection-"));
		try {
			const file = join(directory, "session.jsonl");
			writeFileSync(file, "");
			const { tools, ctx, entries, publications } = createHarness();
			ctx.sessionManager.getSessionFile = () => file;
			const params = {
				title: "Rejected plan",
				objective: "x".repeat(20_000),
				acceptance_criteria: [],
				plan_steps: [
					{
						text: "Implement bounded rejection output",
						expectedOutput: "Passing output-bound regression",
						allowedActions: ["Edit formatter and run tests"],
					},
				],
			};
			const result = await execute(
				requireTool(tools, "task_plan"),
				params,
				ctx,
			);
			expect(result.isError).toBe(true);
			expect(result.content[0].text?.length).toBeLessThanOrEqual(3000);
			expect(result.details).toMatchObject({
				rejectionDiagnostic: { submitted: params, toolCallId: "call-1" },
			});
			expect(entries).toEqual([]);
			expect(publications).toEqual([]);
		} finally {
			rmSync(directory, { recursive: true });
		}
	});
	async function transitionHarness(status = "active") {
		const harness = createHarness();
		const call = async (name: string, params: Record<string, unknown>) => {
			const tool = requireTool(harness.tools, name);
			assertSchema(tool.parameters, params);
			return execute(tool, params, harness.ctx);
		};
		expect(
			(
				await call("task_plan", {
					title: "Transition fixture",
					objective: "Preserve an existing task through legal recovery",
					acceptance_criteria: ["Recovery preserves recorded verification"],
					plan_steps: [
						{
							text: "Verify the fixture checksum",
							expectedOutput: "One verified checksum",
							allowedActions: ["Run checksum test"],
						},
					],
					activate: status !== "pending",
				})
			).isError,
		).not.toBe(true);
		if (status !== "pending") {
			expect(
				(
					await call("task_verify_step", {
						task_id: "T1",
						step_id: "T1-S1",
						type: "test",
						level: "unit_test",
						criterion_ids: ["T1-AC1"],
						summary: "Checksum test passed",
						references: ["fixture-test"],
						quality: {
							source: "fixture runner",
							reproducible: true,
							verifier: "tool",
							command: "checksum-test",
							artifactRefs: ["fixture-test"],
							observedOutput: "1 test passed",
						},
					})
				).isError,
			).not.toBe(true);
		}
		if (status === "done") {
			const evidenceId = harness.store.getState().tasks.T1?.evidence[0]?.id;
			expect(
				(
					await call("task_complete", {
						task_id: "T1",
						summary: "Checksum verified",
						evidence_ids: [evidenceId],
					})
				).isError,
			).not.toBe(true);
		} else if (!["pending", "active"].includes(status)) {
			expect(
				(
					await call("task_update", {
						task_id: "T1",
						status,
						...(status === "blocked"
							? {
									blocker: {
										reason: "Awaiting fixture owner decision",
										blockedBy: "user",
										neededToUnblock: "Owner confirms checksum",
									},
								}
							: {}),
						...(status === "cancelled"
							? { reason: "Owner withdrew objective" }
							: {}),
					})
				).isError,
			).not.toBe(true);
		}
		return { ...harness, call };
	}

	it("recovers blocked-to-review on the existing task without discarding evidence or blockers", async () => {
		const { call, store, entries, publications } =
			await transitionHarness("blocked");
		const before = structuredClone(store.getState());
		const eventCount = entries.length;
		const publicationCount = publications.length;
		const rejected = await call("task_update", {
			task_id: "T1",
			status: "review",
		});
		expect(rejected.isError).toBe(true);
		expect(store.getState()).toEqual(before);
		expect(entries).toHaveLength(eventCount);
		expect(publications).toHaveLength(publicationCount);
		expect(rejected.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				status: "active",
				reason: expect.stringContaining("blocker is resolved"),
			},
			transition_recovery: {
				task_id: "T1",
				current_status: "blocked",
				requested_status: "review",
			},
		});
		expect(rejected.content[0]?.text).toContain(
			"Only after the recorded blocker is actually resolved",
		);
		expect(rejected.content[0]?.text).not.toContain("task_plan");
		const recovery = rejected.details as {
			minimum_params: Record<string, unknown>;
		};
		const noReason = await call("task_update", {
			task_id: "T1",
			status: "active",
		});
		expect(noReason.isError).toBe(true);
		expect(store.getState()).toEqual(before);
		// The fixture owner decision is supplied explicitly, not inferred by recovery.
		expect(
			(
				await call("task_update", {
					...recovery.minimum_params,
					reason: "Fixture owner confirmed the checksum",
				})
			).isError,
		).not.toBe(true);
		expect(
			(await call("task_update", { task_id: "T1", status: "review" })).isError,
		).not.toBe(true);
		const after = store.getState();
		expect(Object.keys(after.tasks)).toEqual(["T1"]);
		expect(after.tasks.T1?.status).toBe("review");
		expect(after.tasks.T1?.evidence).toEqual(before.tasks.T1?.evidence);
		expect(after.tasks.T1?.acceptanceCriteria).toEqual(
			before.tasks.T1?.acceptanceCriteria,
		);
		expect(after.tasks.T1?.planSteps).toEqual(before.tasks.T1?.planSteps);
		expect(
			after.tasks.T1?.blockers.every((blocker) => blocker.resolvedAt),
		).toBe(true);
		expect(after.events.slice(0, before.events.length)).toEqual(before.events);
		expect(entries).toHaveLength(eventCount + 2);
	});

	it.each([
		["pending", "review", "task_update", "Activate existing task T1 first"],
		["pending", "blocked", "task_update", "Activate existing task T1 first"],
		["pending", "done", "task_update", "Activate existing task T1 first"],
		[
			"active",
			"pending",
			"task_resume",
			"cannot transition from active to pending",
		],
		[
			"review",
			"pending",
			"task_resume",
			"cannot transition from review to pending",
		],
		[
			"blocked",
			"pending",
			"task_resume",
			"cannot transition from blocked to pending",
		],
		[
			"blocked",
			"done",
			"task_update",
			"Only after the recorded blocker is actually resolved",
		],
		["blocked", "active", "task_update", "explicit resolution reason"],
		["active", "blocked", "task_update", "actual blocker reason"],
		["review", "blocked", "task_update", "actual blocker reason"],
		["active", "done", "task_complete", "only after its plan"],
		["review", "done", "task_complete", "only after its plan"],
		["done", "active", "task_resume", "no status transition is allowed"],
		["cancelled", "active", "task_resume", "no status transition is allowed"],
	])(
		"targets %s -> %s rejection without borrowing the active task recommendation",
		async (current, requested, retryWith, explanation) => {
			const { call, store, entries, publications, tools } =
				await transitionHarness(current);
			const before = structuredClone(store.getState());
			const eventCount = entries.length;
			const publicationCount = publications.length;
			const rejected = await call("task_update", {
				task_id: "T1",
				status: requested,
			});
			expect(rejected.isError).toBe(true);
			expect(rejected.details).toMatchObject({
				retry_with: retryWith,
				transition_recovery: {
					task_id: "T1",
					current_status: current,
					requested_status: requested,
				},
			});
			expect(rejected.content[0]?.text).toContain(explanation);
			expect(rejected.content[0]?.text).not.toContain("retry_with: task_plan");
			expect(store.getState()).toEqual(before);
			expect(entries).toHaveLength(eventCount);
			expect(publications).toHaveLength(publicationCount);
			const recovery = rejected.details as {
				minimum_params: Record<string, unknown>;
			};
			assertSchema(
				requireTool(tools, retryWith).parameters,
				recovery.minimum_params,
			);
		},
	);

	it("does not borrow recovery from another active task", async () => {
		const { call, store } = await transitionHarness("blocked");
		expect(
			(
				await call("task_plan", {
					title: "Unrelated objective",
					objective: "Verify another fixture",
					acceptance_criteria: ["Other fixture passes"],
					plan_steps: [
						{
							text: "Verify the second checksum",
							expectedOutput: "Second checksum verified",
							allowedActions: ["Run second test"],
						},
					],
				})
			).isError,
		).not.toBe(true);
		const otherActive = store.getState().activeTaskId;
		expect(otherActive).not.toBe("T1");
		const rejected = await call("task_update", {
			task_id: "T1",
			status: "review",
		});
		expect(rejected.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: { task_id: "T1", status: "active" },
		});
		expect(store.getState().activeTaskId).toBe(otherActive);
	});

	it("leaves legacy zero-progress review recovery conditional on real work", async () => {
		const { call, store, entries } = await transitionHarness("pending");
		// Legacy snapshots may contain active tasks before the current progress floor.
		const task = store.getState().tasks.T1;
		if (!task) throw new Error("Missing fixture task");
		task.status = "active";
		task.progress = 0;
		store.getState().activeTaskId = "T1";
		const before = structuredClone(store.getState());
		const rejected = await call("task_update", {
			task_id: "T1",
			status: "review",
		});
		expect(rejected.isError).toBe(true);
		expect(rejected.details).toMatchObject({
			retry_with: "task_resume",
			minimum_params: {},
		});
		expect(rejected.content[0]?.text).toContain(
			"record actual progress or evidence",
		);
		expect(store.getState()).toEqual(before);
		expect(entries).toHaveLength(1);
	});

	it.each(["active", "review"])(
		"follows task_complete recovery from %s through schema and completion guards",
		async (current) => {
			const { call, store } = await transitionHarness(current);
			const rejected = await call("task_update", {
				task_id: "T1",
				status: "done",
			});
			const recovery = rejected.details as {
				minimum_params: Record<string, unknown>;
			};
			const evidenceId = store.getState().tasks.T1?.evidence[0]?.id;
			expect(
				(
					await call("task_complete", {
						...recovery.minimum_params,
						summary: "Verified checksum",
						evidence_ids: [evidenceId],
					})
				).isError,
			).not.toBe(true);
			expect(store.getState().tasks.T1?.status).toBe("done");
		},
	);
	it.each(["task_plan", "task_update", "task_decompose", "task_rework"])(
		"preserves full deliverable context and replay for %s",
		async (name) => {
			const runtime = fakeSemanticRuntime();
			const registry = runtime.modelRegistry;
			const classify = registry?.classify;
			if (!registry || !classify) throw new Error("Missing classifier fixture");
			const requests: Record<string, unknown>[] = [];
			registry.classify = async (model, request, options) => {
				requests.push(
					request.state.untrustedTaskData as Record<string, unknown>,
				);
				return classify(model, request, options);
			};
			const { tools, ctx, store, entries } = createHarness({
				semanticRuntime: runtime,
			});
			const check = {
				unit: "deliverable",
				boundedScope:
					"Only publish the reviewed eight-task graph; exclude repair implementation.",
				verificationPlan:
					"Compare graph readback identities and edges against the reviewed batch.",
				isAtomic: true,
				reason: "One bounded graph publication",
				canBeDoneInOneAgentAction: true,
				hasSingleObservableOutput: true,
				hasSingleVerificationMethod: true,
				hasNoHiddenSubtasks: true,
			};
			const step = {
				text: "Publish the reviewed repair graph",
				expectedOutput:
					"Persisted graph matching reviewed task identities and edges",
				allowedActions: [check.boundedScope, check.verificationPlan],
			};
			const plan = {
				title: "Graph publication",
				objective: "Publish one reviewed graph, not implement repairs",
				acceptance_criteria: ["Graph matches reviewed batch"],
				plan_steps: [step],
			};
			expect(
				(await execute(requireTool(tools, "task_plan"), plan, ctx)).isError,
			).not.toBe(true);
			const args =
				name === "task_plan"
					? plan
					: name === "task_update"
						? {
								task_id: "T1",
								step_id: "T1-S1",
								step_granularity_check: {
									...check,
									reason:
										"New clarification distinct from the stored derived flags",
								},
							}
						: name === "task_decompose"
							? {
									task_id: "T1",
									step_id: "T1-S1",
									reason: "Separate authoring from graph review",
									child_steps: [
										step,
										{
											...step,
											text: "Review the published graph",
											expectedOutput: "A sourced graph review report",
										},
									],
								}
							: {
									task_id: "T1",
									reason: "Review found a missing graph invariant",
									plan_steps: [step],
								};
			const result =
				name === "task_plan"
					? undefined
					: await execute(requireTool(tools, name), args, ctx);
			expect(result?.isError).not.toBe(true);
			const last = requests.at(-1);
			if (!last) throw new Error("No assessment request captured");
			expect(last).toMatchObject({
				objective: plan.objective,
				acceptanceCriteria: plan.acceptance_criteria,
				steps: [
					{
						...step,
						...(name === "task_update"
							? {
									granularityCheck: expect.objectContaining({
										boundedScope: check.boundedScope,
										verificationPlan: check.verificationPlan,
									}),
								}
							: {}),
					},
					...(name === "task_decompose" ? [expect.any(Object)] : []),
				],
			});
			if (name === "task_update") {
				expect(
					(last.steps as { granularityCheck: { reason: string } }[])[0]
						?.granularityCheck.reason,
				).toContain("New clarification");
				const materialized =
					store.getState().tasks.T1?.planSteps[0]?.granularityCheck;
				expect(materialized).toMatchObject({
					unit: "deliverable",
					boundedScope: check.boundedScope,
					verificationPlan: check.verificationPlan,
					reason: "New clarification distinct from the stored derived flags",
					isAtomic: true,
				});
				expect(buildTaskResume(store.getState()).resumeInstruction).toContain(
					check.boundedScope,
				);
				expect(buildTaskResume(store.getState()).resumeInstruction).toContain(
					check.verificationPlan,
				);
				const decompose = await execute(
					requireTool(tools, "task_decompose"),
					{
						task_id: "T1",
						step_id: "T1-S1",
						reason: "Separate independently reviewed publication outcomes",
						child_steps: [
							step,
							{
								...step,
								text: "Review graph edge invariants",
								expectedOutput: "Graph invariant review report",
							},
						],
					},
					ctx,
				);
				expect(decompose.isError).not.toBe(true);
				expect(requests.at(-1)?.context).toMatchObject({
					parentStep: { granularityCheck: materialized },
				});
			}
			if (name === "task_decompose")
				expect(last.context).toMatchObject({
					reason: args.reason,
					parentStep: { text: step.text, expectedOutput: step.expectedOutput },
				});
			if (name === "task_rework")
				expect(last.context).toMatchObject({ reason: args.reason });
			const restored = createTaskRuntimeStore();
			expect(
				restored.replay(ctx.sessionManager.getBranch()).malformedEvents,
			).toEqual([]);
			expect(restored.getState()).toEqual(store.getState());
			expect(entries.length).toBe(
				name === "task_plan" ? 1 : name === "task_update" ? 3 : 2,
			);
			for (const promptVersion of ["2026-11-04.v2", "2026-11-07.v3"]) {
				let historical = createEmptyState();
				const legacyEntries = structuredClone(entries);
				for (const event of legacyEntries) {
					if (
						event.type !== "task.created" &&
						event.type !== "task.updated" &&
						event.type !== "task.steps_decomposed" &&
						event.type !== "task.reworked"
					)
						throw new Error("Unexpected fixture event");
					const task = historical.tasks[event.taskId];
					const input =
						event.type === "task.created"
							? {
									title: event.title,
									objective: event.objective,
									acceptanceCriteria: event.acceptanceCriteria,
									steps: event.planSteps ?? [],
								}
							: task
								? taskMutationAssessmentInput(task, event)
								: undefined;
					const assessment = event.semanticAssessment;
					if (!input || !assessment)
						throw new Error("Missing historical assessment fixture");
					delete assessment.descriptiveContextVersion;
					assessment.provenance.promptVersion = promptVersion;
					assessment.provenance.inputHash = hashPlanAssessmentInput(
						input,
						promptVersion,
					);
					assessment.steps.forEach((step, index) => {
						const source = input.steps[index];
						if (!source) throw new Error("Missing historical step");
						step.inputHash = hashStepSemanticInput(source, promptVersion);
					});
					historical = reduceTaskState(historical, event);
					if (event.type === "task.updated")
						expect(
							historical.tasks.T1?.planSteps[0]?.granularityCheck.unit,
						).toBeUndefined();
				}
				const legacy = createTaskRuntimeStore();
				expect(
					legacy.replay(
						legacyEntries.map((data) => ({
							type: "custom",
							customType: TASK_EVENT_CUSTOM_TYPE,
							data,
						})),
					).malformedEvents,
				).toEqual([]);
				expect(legacy.getState()).toEqual(historical);
			}
		},
	);

	it.each(["task_plan", "task_update", "task_decompose", "task_rework"])(
		"surfaces concrete %s rejection without mutation or lost criterion history",
		async (name) => {
			let rejecting = false;
			const { tools, ctx, store, entries, publications } = createHarness({
				semanticRuntime: {
					model: { id: "diagnosis", provider: "fixture" },
					modelRegistry: {
						streamSimple: (_model, request) => ({
							result: async () => {
								const json = request.messages[0]?.content
									.split("BEGIN UNTRUSTED TASK JSON\n")[1]
									?.split("\nEND UNTRUSTED TASK JSON")[0];
								if (!json) throw new Error("Missing untrusted task payload");
								const data = JSON.parse(json) as { steps: unknown[] };
								return {
									provider: "fixture",
									model: "diagnosis",
									usage: {
										input: 1,
										output: 1,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 2,
										cost: {
											input: 0,
											output: 0,
											cacheRead: 0,
											cacheWrite: 0,
											total: 0,
										},
									},
									stopReason: "toolUse",
									timestamp: Date.now(),
									content: [
										{
											type: "toolCall",
											name: "submit_plan_semantic_assessment",
											arguments: {
												steps: data.steps.map((_, index) => ({
													index,
													specific: { value: !rejecting, confidence: 0.95 },
													actionCount: {
														value: rejecting ? "unclear" : "one",
														confidence: 0.95,
													},
													outputCount: {
														value: rejecting ? "unclear" : "one",
														confidence: 0.95,
													},
													verificationCount: {
														value: rejecting ? "unclear" : "one",
														confidence: 0.95,
													},
													hiddenSubtasks: { value: false, confidence: 0.95 },
													diagnosis: {
														independentOutcomes: [],
														missingContext: rejecting
															? [
																	"Graph comparison does not identify which edge invariants to verify",
																]
															: [],
														correction: rejecting
															? "Name the graph edge invariants in the bounded verification procedure"
															: "",
													},
												})),
											},
										},
									],
								};
							},
						}),
					},
				},
			});
			const step = {
				text: "Publish the reviewed repair graph",
				expectedOutput: "One graph matching reviewed tasks and edges",
				allowedActions: ["Publish reviewed batch", "Compare graph readback"],
				criterionIds: ["T1-AC1"],
			};
			const plan = {
				title: "Graph publication",
				objective: "Publish one graph, not implement repairs",
				acceptance_criteria: ["Graph matches the reviewed batch"],
				plan_steps: [step],
			};
			expect(
				(await execute(requireTool(tools, "task_plan"), plan, ctx)).isError,
			).not.toBe(true);
			const before = structuredClone(store.getState());
			const count = entries.length;
			const published = publications.length;
			rejecting = true;
			const args =
				name === "task_plan"
					? {
							...plan,
							plan_steps: [
								{
									text: step.text,
									expectedOutput: step.expectedOutput,
									allowedActions: step.allowedActions,
									criterionRefs: [1],
								},
							],
						}
					: name === "task_update"
						? {
								task_id: "T1",
								step_id: "T1-S1",
								step_granularity_check: {
									isAtomic: true,
									reason: "One bounded graph",
									canBeDoneInOneAgentAction: true,
									hasSingleObservableOutput: true,
									hasSingleVerificationMethod: true,
									hasNoHiddenSubtasks: true,
								},
							}
						: name === "task_decompose"
							? {
									task_id: "T1",
									step_id: "T1-S1",
									reason: "Separate independent outcomes",
									child_steps: [
										step,
										{ ...step, text: "Review graph readback" },
									],
								}
							: {
									task_id: "T1",
									reason: "Graph invariant missing",
									plan_steps: [step],
								};
			const result = await execute(requireTool(tools, name), args, ctx);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain(
				"Missing context: Graph comparison",
			);
			expect(result.content[0]?.text).toContain(
				"Smallest correction: Name the graph edge invariants",
			);
			const recovery = result.details as {
				retry_with: string;
				minimum_params: Record<string, unknown>;
			};
			expect(recovery.retry_with).toBe(name);
			assertSchema(
				requireTool(tools, name).parameters,
				recovery.minimum_params,
			);
			expect(store.getState()).toEqual(before);
			expect(entries.length).toBe(count);
			expect(publications.length).toBe(published);
		},
	);

	it("does not mutate registered state when cancellation occurs during diagnostic chat", async () => {
		const controller = new AbortController();
		const runtime = fakeSemanticRuntime();
		const registry = runtime.modelRegistry;
		const classify = registry?.classify;
		if (!registry || !classify) throw new Error("Missing semantic fixture");
		let compound = false;
		let diagnosticCalls = 0;
		registry.classify = async (model, request, options) => {
			const result = await classify(model, request, options);
			if (compound)
				for (const answer of Object.values(result.answers)) {
					if (answer.type === "choice") {
						answer.choice = "multiple";
						answer.probabilities = {
							one: 0.025,
							multiple: 0.95,
							unclear: 0.025,
						};
					}
				}
			return result;
		};
		registry.streamSimple = () => ({
			result: async () => {
				diagnosticCalls++;
				controller.abort();
				return {
					content: [],
					provider: "test",
					model: "diagnosis",
					usage: fakeUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
			},
		});
		const { tools, ctx, store, entries, publications } = createHarness({
			semanticRuntime: runtime,
		});
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Graph publication",
				objective: "Publish only one graph",
				acceptance_criteria: ["Graph matches reviewed batch"],
				plan_steps: [
					{
						text: "Publish reviewed repair graph",
						expectedOutput:
							"One graph matching reviewed task identities and edges",
						allowedActions: [
							"Publish reviewed batch",
							"Compare graph readback",
						],
					},
				],
			},
			ctx,
		);
		const before = structuredClone(store.getState());
		const eventCount = entries.length;
		const publicationCount = publications.length;
		compound = true;
		const result = await requireTool(tools, "task_update").execute(
			"diagnostic-abort",
			{
				task_id: "T1",
				step_id: "T1-S1",
				step_granularity_check: {
					isAtomic: true,
					reason: "One graph",
					canBeDoneInOneAgentAction: true,
					hasSingleObservableOutput: true,
					hasSingleVerificationMethod: true,
					hasNoHiddenSubtasks: true,
				},
			},
			controller.signal,
			undefined,
			ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("aborted");
		expect(result.usage?.totalTokens).toBe(fakeUsage.totalTokens * 2);
		expect(diagnosticCalls).toBe(1);
		expect(store.getState()).toEqual(before);
		expect(entries).toHaveLength(eventCount);
		expect(publications).toHaveLength(publicationCount);
	});

	it("validates recovery scaffolds against registered public schemas across resume modes", async () => {
		const { tools, ctx, store } = createHarness();
		const check = (state = store.getState()) => {
			const resume = buildTaskResume(state);
			if (!resume.recommendedTool) throw new Error("Missing recommended tool");
			assertSchema(
				requireTool(tools, resume.recommendedTool).parameters,
				resume.minimumParams,
			);
			return resume.recommendedTool;
		};
		expect(check()).toBe("task_plan");
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Recovery contracts",
				objective: "Validate recovery tool arguments",
				acceptance_criteria: ["Recovery uses public argument shapes"],
				plan_steps: [
					{
						text: "Validate recovery payloads",
						expectedOutput: "Passing schema regression report",
						allowedActions: ["bash"],
					},
				],
			},
			ctx,
		);
		expect(check()).toBe("task_verify_step");
		const evidence = await execute(
			requireTool(tools, "task_evidence"),
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				passed: "true",
				summary: "Schema regression checks passed",
				references: ["fixture.log"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "fixture",
					reproducible: true,
					verifier: "tool",
					command: "npm test",
					artifactRefs: ["fixture.log"],
					observedOutput: "All schema regression checks passed",
				},
			},
			ctx,
		);
		expect(evidence.isError).not.toBe(true);
		const state = structuredClone(store.getState());
		const task = state.tasks.T1;
		const step = task?.planSteps[0];
		if (!task || !step) throw new Error("Missing planned fixture");
		step.decompositionStatus = "needs_breakdown";
		expect(check(state)).toBe("task_decompose");
		step.status = "done";
		task.acceptanceCriteria.forEach((criterion) => {
			criterion.status = "pending";
		});
		expect(check(state)).toBe("task_evidence");
		task.acceptanceCriteria.forEach((criterion) => {
			criterion.status = "satisfied";
		});
		step.evidenceRequired = false;
		expect(check(state)).toBe("task_complete");
		task.status = "blocked";
		expect(check(state)).toBe("task_update");
	});

	it.each(["task_plan", "task_decompose", "task_replan", "task_rework"])(
		"keeps %s rejection recovery schema-valid with an existing active task",
		async (name) => {
			const { tools, ctx, store, entries } = createHarness();
			const plan = {
				title: "Recovery contracts",
				objective: "Validate public recovery arguments",
				acceptance_criteria: ["Recovery preserves the active task"],
				plan_steps: [
					{
						text: "Validate recovery payloads",
						expectedOutput: "Passing schema regression report",
						allowedActions: ["bash"],
					},
				],
			};
			await execute(requireTool(tools, "task_plan"), plan, ctx);
			const before = structuredClone(store.getState());
			const count = entries.length;
			const args =
				name === "task_plan"
					? { ...plan, acceptance_criteria: [] }
					: name === "task_decompose"
						? {
								task_id: "T1",
								step_id: "T1-S1",
								reason: "",
								child_steps: [...plan.plan_steps, ...plan.plan_steps],
							}
						: {
								task_id: "T1",
								step_ids: ["T1-S1"],
								reason: "",
								plan_steps: plan.plan_steps,
							};
			const rejected = await execute(requireTool(tools, name), args, ctx);
			expect(rejected.isError).toBe(true);
			const recovery = rejected.details as {
				retry_with: string;
				minimum_params: Record<string, unknown>;
			};
			expect(recovery.retry_with).toBe(name);
			assertSchema(
				requireTool(tools, name).parameters,
				recovery.minimum_params,
			);
			expect(store.getState()).toEqual(before);
			expect(entries).toHaveLength(count);
		},
	);

	it("classifies a simple current step through task_update without replacing its ID", async () => {
		const { tools, ctx, store, entries } = createHarness();
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Simple step classification",
				objective: "Avoid artificial decomposition",
				acceptance_criteria: ["Regression report passes"],
				plan_steps: [
					{
						text: "Validate backend configuration",
						expectedOutput: "Configuration regression report",
						allowedActions: ["bash"],
					},
				],
			},
			ctx,
		);
		const result = await execute(
			requireTool(tools, "task_update"),
			{
				task_id: "T1",
				step_id: "T1-S1",
				step_granularity_check: {
					isAtomic: true,
					reason: "One regression report",
					canBeDoneInOneAgentAction: true,
					hasSingleObservableOutput: true,
					hasSingleVerificationMethod: true,
					hasNoHiddenSubtasks: true,
				},
			},
			ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(result.content[0]?.text).toContain("task_verify_step");
		expect(store.getState().tasks.T1?.planSteps).toHaveLength(1);
		expect(store.getState().tasks.T1?.planSteps[0]?.id).toBe("T1-S1");
		expect(entries.at(-1)).toMatchObject({
			type: "task.updated",
			stepGranularityCheck: { isAtomic: true },
		});
		const full = await execute(
			requireTool(tools, "task_list"),
			{ include_history: true },
			ctx,
		);
		expect(full.content[0]?.text).toContain("stepGranularityCheck");
	});
	it.each(["task_evidence", "task_verify_step", "task_evidence_batch"])(
		"validates retained long-command documentation through the registered %s schema",
		(name) => {
			const { tools } = createHarness();
			const document = readFileSync(
				new URL("../../docs/long-command-evidence.md", import.meta.url),
				"utf8",
			);
			const blocks = [...document.matchAll(/```json\n([\s\S]*?)\n```/g)].map(
				(match) => JSON.parse(match[1] ?? ""),
			);
			expect(blocks).toHaveLength(2);
			const [artifact, example] = blocks;
			expect(artifact.command.length).toBeGreaterThan(300);
			expect(artifact.command).toContain(artifact.cwd);
			expect(example.quality.source).toBe(artifact.source);
			expect(example.quality.observedOutput).toBe(artifact.observedOutput);
			expect(example.quality.command.length).toBeLessThanOrEqual(300);
			expect(example.quality.command).toContain(
				example.quality.artifactRefs[0],
			);
			expect(example.quality.artifactRefs).toEqual(example.references);
			const { step_id, ...fields } = example;
			const payload =
				name === "task_evidence_batch"
					? {
							task_id: "T1",
							entries: [
								{
									...fields,
									operation: "verify_step",
									passed: "true",
									step_id,
								},
							],
						}
					: name === "task_evidence"
						? { ...fields, passed: "true", step_ids: [step_id] }
						: example;
			if (name === "task_evidence_batch") delete payload.entries[0].task_id;
			const schema = requireTool(tools, name).parameters;
			const quality =
				name === "task_evidence_batch"
					? payload.entries[0].quality
					: payload.quality;
			assertSchema(schema, payload);
			for (const command of ["npm test", "x".repeat(300)]) {
				quality.command = command;
				assertSchema(schema, payload);
			}
			quality.command = "x".repeat(301);
			expect(() => assertSchema(schema, payload)).toThrow();
			quality.command = example.quality.artifactRefs[0];
			delete quality.source;
			expect(() => assertSchema(schema, payload)).toThrow();
		},
	);
	it("rehearses retained long-command submission and readback on a disposable task without shell execution", async () => {
		const { tools, ctx, store, entries, pi } = createHarness();
		const document = readFileSync(
			new URL("../../docs/long-command-evidence.md", import.meta.url),
			"utf8",
		);
		const blocks = [...document.matchAll(/```json\n([\s\S]*?)\n```/g)].map(
			(match) => JSON.parse(match[1] ?? ""),
		);
		const artifactBefore = JSON.stringify(blocks[0]);
		const call = async (name: string, params: Record<string, unknown>) => {
			const tool = requireTool(tools, name);
			assertSchema(tool.parameters, params);
			const result = await execute(tool, params, ctx);
			expect(result.isError, result.content[0]?.text).not.toBe(true);
			return result;
		};
		await call("task_plan", {
			title: "Disposable retained evidence transport",
			objective: "Retain a synthetic invocation reference without executing it",
			acceptance_criteria: ["Original command behavior remains unverified"],
			plan_steps: [
				{
					text: "Retain the documented synthetic evidence fixture",
					expectedOutput: "Synthetic invocation and output reference retained",
					allowedActions: ["Submit retained fixture metadata"],
				},
			],
		});
		await call("task_verify_step", blocks[1]);
		const readback = await call("task_list", { include_history: true });
		expect(readback.content[0]?.text).toContain(blocks[1].quality.command);
		const task = store.getState().tasks.T1;
		expect(task?.evidence).toHaveLength(1);
		expect(task?.evidence[0]?.quality).toEqual(blocks[1].quality);
		expect(task?.planSteps[0]?.status).toBe("done");
		expect(task?.acceptanceCriteria[0]?.status).toBe("pending");
		expect(entries).toHaveLength(2);
		expect(pi).not.toHaveProperty("exec");
		expect(tools.has("bash")).toBe(false);
		expect(JSON.stringify(blocks[0])).toBe(artifactBefore);
	});
	it.each(["task_evidence", "task_verify_step"])(
		"exposes command limits and artifact recovery for %s",
		async (name) => {
			const { tools, ctx, store } = createHarness();
			await execute(
				requireTool(tools, "task_plan"),
				{
					title: "Long command recovery",
					objective: "Preserve successful verification",
					acceptance_criteria: ["Original result retained"],
					plan_steps: [
						{
							text: "Validate command recovery",
							expectedOutput: "Original verification result retained",
							allowedActions: ["bash"],
							decompositionStatus: "atomic",
							granularityCheck: {
								isAtomic: true,
								reason: "One command result",
								canBeDoneInOneAgentAction: true,
								hasSingleObservableOutput: true,
								hasSingleVerificationMethod: true,
								hasNoHiddenSubtasks: true,
							},
						},
					],
				},
				ctx,
			);
			const tool = requireTool(tools, name);
			expect(
				tool.parameters.properties.quality.properties.command.maxLength,
			).toBe(300);
			expect(
				tool.parameters.properties.quality.properties.command.description,
			).toContain("Do not shorten or rerun");
			const result = await execute(
				tool,
				{
					task_id: "T1",
					...(name === "task_verify_step"
						? { step_id: "T1-S1" }
						: { step_ids: ["T1-S1"], passed: "true" }),
					type: "command",
					level: "unit_test",
					summary: "Original filter check passed",
					references: ["filter.log"],
					quality: {
						source: "shell",
						reproducible: true,
						verifier: "tool",
						command: "x".repeat(301),
						artifactRefs: ["filter.log"],
						observedOutput: "API matched",
					},
				},
				ctx,
			);
			const recovery = result.details as {
				retry_with: string;
				minimum_params: Record<string, unknown>;
				retry_example: Record<string, unknown>;
			};
			expect(recovery.retry_with).toBe(name);
			assertSchema(tool.parameters, recovery.minimum_params);
			assertSchema(tool.parameters, recovery.retry_example);
			expect(result.content[0]?.text).toContain(
				"do not rerun successful verification",
			);
			expect(recovery.retry_example).toMatchObject({
				task_id: "T1",
				quality: {
					command:
						"Original command recorded in <path-to-saved-command-and-output>",
					observedOutput: "API matched",
					artifactRefs: ["filter.log", "<path-to-saved-command-and-output>"],
				},
			});
			if (name === "task_verify_step") {
				expect(recovery.retry_example).toHaveProperty("step_id", "T1-S1");
				expect(recovery.retry_example).not.toHaveProperty("step_ids");
				expect(recovery.retry_example).not.toHaveProperty("passed");
			}
			expect(store.getState().tasks.T1?.evidence).toHaveLength(0);
			const retry = JSON.parse(
				JSON.stringify(recovery.retry_example).replaceAll(
					"<path-to-saved-command-and-output>",
					"original-command.log",
				),
			);
			const accepted = await execute(tool, retry, ctx);
			expect(accepted.isError).not.toBe(true);
			expect(store.getState().tasks.T1?.evidence).toHaveLength(1);
			expect(store.getState().tasks.T1?.evidence[0]?.quality).toMatchObject({
				command: "Original command recorded in original-command.log",
				artifactRefs: ["filter.log", "original-command.log"],
				observedOutput: "API matched",
			});
		},
	);
	it("links initial plan steps to selected acceptance criteria by 1-based position", async () => {
		const { tools, ctx, store, entries } = createHarness();
		const result = await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Selective criterion links",
				objective: "Create one plan with narrow criterion coverage",
				acceptance_criteria: ["Implementation passes", "Docs are updated"],
				plan_steps: [
					{
						text: "Verify implementation",
						expectedOutput: "Implementation verification passes",
						allowedActions: ["bash"],
						criterionRefs: [1],
					},
					{
						text: "Verify documentation",
						expectedOutput: "Documentation check passes",
						allowedActions: ["bash"],
						criterionRefs: [2],
					},
					{
						text: "Verify the combined plan",
						expectedOutput: "Both criteria are covered",
						allowedActions: ["bash"],
					},
				],
			},
			ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(
			store.getState().tasks.T1?.planSteps.map((step) => step.criterionIds),
		).toEqual([["T1-AC1"], ["T1-AC2"], ["T1-AC1", "T1-AC2"]]);
		expect(entries[0]).toMatchObject({
			type: "task.created",
			planSteps: [{ criterionRefs: [1] }, { criterionRefs: [2] }, {}],
		});
		const replayed = createTaskRuntimeStore();
		replayed.replay(
			entries.map((data, index) => ({
				type: "custom",
				customType: TASK_EVENT_CUSTOM_TYPE,
				id: `entry-${index}`,
				data,
			})),
		);
		expect(
			replayed.getState().tasks.T1?.planSteps.map((step) => step.criterionIds),
		).toEqual([["T1-AC1"], ["T1-AC2"], ["T1-AC1", "T1-AC2"]]);
	});

	it("rejects invalid creation criterion references without persisting", async () => {
		const { tools, ctx, store, entries } = createHarness();
		const result = await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Invalid criterion reference",
				objective: "Reject an unknown criterion position",
				acceptance_criteria: ["One criterion"],
				plan_steps: [
					{
						text: "Check criterion mapping",
						expectedOutput: "Invalid reference is rejected",
						allowedActions: ["bash"],
						criterionRefs: [2],
					},
				],
			},
			ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("1-based positions from 1 to 1");
		expect(entries).toHaveLength(0);
		expect(store.getState().tasks).toEqual({});
	});

	it("requires structured plans with shared bounded step schemas", () => {
		const { tools } = createHarness();
		const plan = requireTool(tools, "task_plan").parameters;
		expect(plan.required).toContain("plan_steps");
		expect(plan.properties).not.toHaveProperty("initial_steps");
		expect(
			plan.properties.plan_steps.items.properties.criterionRefs,
		).toMatchObject({ items: { minimum: 1 }, minItems: 1 });
		for (const [name, field, count] of [
			["task_plan", "plan_steps", 1],
			["task_decompose", "child_steps", 2],
			["task_rework", "plan_steps", 1],
			["task_replan", "plan_steps", 1],
		] as const) {
			const schema = requireTool(tools, name).parameters as {
				properties: Record<
					string,
					{
						minItems: number;
						items: { required: string[]; properties: Record<string, unknown> };
					}
				>;
			};
			expect(schema.properties[field]?.minItems).toBe(count);
			expect(schema.properties[field]?.items.required).toContain(
				"allowedActions",
			);
			expect(
				schema.properties[field]?.items.properties.allowedActions,
			).toMatchObject({ minItems: 1, maxItems: 3 });
		}
	});

	it("repairs malformed plans and returns corrected update arguments without decomposition detours", async () => {
		const { tools, ctx, store, entries, publications } = createHarness();
		const step = {
			text: "Validate backend configuration",
			expectedOutput: "Backend configuration passes",
			allowedActions: ["bash"],
		};
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Recovery",
				objective: "Repair planning mistakes",
				acceptance_criteria: ["Configuration loads"],
				plan_steps: [step],
			},
			ctx,
		);
		const before = entries.length;
		const published = publications.length;
		const skipped = await execute(
			requireTool(tools, "task_update"),
			{
				task_id: "T1",
				step_id: "T1-S1",
				step_status: "skipped",
				scope: "within_step",
				scope_reason: "Mistaken planning step",
				note: "Retire mistaken inspection",
			},
			ctx,
		);
		expect(skipped.isError).toBe(true);
		expect(skipped.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				step_id: "T1-S1",
				activity: "<meaningful activity performed>",
			},
		});
		expect(skipped.content[0]?.text).toContain("minimum_params:");
		const cancelled = await execute(
			requireTool(tools, "task_update"),
			{ task_id: "T1", status: "cancelled" },
			ctx,
		);
		expect(cancelled.details).toMatchObject({
			retry_with: "task_update",
			minimum_params: {
				task_id: "T1",
				status: "cancelled",
				reason: "<why the objective is cancelled>",
			},
		});
		expect(entries).toHaveLength(before);
		expect(publications).toHaveLength(published);
		const repaired = await execute(
			requireTool(tools, "task_replan"),
			{
				task_id: "T1",
				step_ids: ["T1-S1"],
				reason: "Replace mistaken planning entry",
				plan_steps: [step],
			},
			ctx,
		);
		expect(repaired.isError).not.toBe(true);
		expect(entries.at(-1)?.type).toBe("task.replanned");
		expect(store.getState().tasks.T1?.planSteps[1]?.supersededBy).toEqual([
			"T1-S2",
		]);
		expect(publications.length).toBeGreaterThan(published);
	});
	it("registers evidence-preserving rework with discoverable guidance and persisted publication", async () => {
		const { tools, entries, ctx, store, ui, publications, pi } =
			createHarness();
		const rework = requireTool(tools, "task_rework");
		for (const name of [
			"task_next",
			"task_focus",
			"task_resume",
			"task_complete",
			"task_plan",
			"task_rework",
		]) {
			const tool = requireTool(tools, name);
			expect(tool.promptSnippet).toBeTruthy();
			expect(tool.promptGuidelines?.join(" ")).toContain("task_rework");
			expect(tool.description).toContain(
				"without asking permission for in-scope repairs",
			);
			expect(tool.description).toContain("task_decision");
			expect(tool.description).not.toContain("call only the recommended tool");
		}
		expect(rework.parameters.required).toEqual(["task_id"]);
		const step = {
			text: "Guard failed batch progress",
			expectedOutput: "Failed batch retains previous cursor",
			allowedActions: ["edit"],
			evidenceRequired: true,
			decompositionStatus: "atomic",
			granularityCheck: {
				isAtomic: true,
				reason: "Single cursor guard",
				canBeDoneInOneAgentAction: true,
				hasSingleObservableOutput: true,
				hasSingleVerificationMethod: true,
				hasNoHiddenSubtasks: true,
			},
		};
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Replica cursor",
				objective: "Preserve failed batch cursor",
				acceptance_criteria: ["Cursor remains safe"],
				plan_steps: [step],
			},
			ctx,
		);
		await execute(
			requireTool(tools, "task_verify_step"),
			{
				task_id: "T1",
				step_id: "T1-S1",
				type: "review",
				level: "static_read",
				summary: "Observed cursor guard in source",
				references: ["review.md"],
				quality: {
					source: "review",
					reproducible: true,
					verifier: "agent",
					artifactRefs: ["review.md"],
				},
			},
			ctx,
		);
		const oldEvidence = structuredClone(store.getState().tasks.T1?.evidence);
		const count = entries.length;
		const publicationCount = publications.length;
		const result = await execute(
			rework,
			{
				task_id: "T1",
				reason: "Review found batch progress regression",
				plan_steps: [step],
			},
			ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(entries).toHaveLength(count + 1);
		expect(entries.at(-1)?.type).toBe("task.reworked");
		expect(publications.slice(publicationCount)).toContain("pi-tasks:state");
		expect(ui.widget?.join("\n")).toContain("T1-S2");
		expect(result.content[0]?.text).toContain("T1-S2");
		expect(store.getState().tasks.T1?.evidence).toEqual(oldEvidence);
		const restored = createTaskRuntimeStore();
		restored.replay(ctx.sessionManager.getBranch());
		expect(restored.getState()).toEqual(store.getState());
		const beforeRejection = structuredClone(store.getState());
		const priorPublications = [...publications];
		for (const params of [
			{ task_id: "T1", reason: " ", plan_steps: [step] },
			{ task_id: "T1", reason: "Review gaps", plan_steps: null },
			{ task_id: "missing", reason: "Review gaps", plan_steps: [step] },
		]) {
			const rejected = await execute(rework, params, ctx);
			expect(rejected.isError).toBe(true);
			expect(rejected.content[0]?.text).toContain("retry_with: task_rework");
		}
		expect(store.getState()).toEqual(beforeRejection);
		expect(entries).toHaveLength(count + 1);
		expect(publications).toEqual(priorPublications);
		registerTaskTools(pi, restored, new FixedIds());
		const fresh = await execute(
			requireTool(tools, "task_verify_step"),
			{
				task_id: "T1",
				step_id: "T1-S2",
				type: "review",
				level: "static_read",
				criterion_ids: ["T1-AC1"],
				summary: "Observed passing cursor regression after rework",
				references: ["rework-review.md"],
				quality: {
					source: "review",
					reproducible: true,
					verifier: "agent",
					artifactRefs: ["rework-review.md"],
				},
			},
			ctx,
		);
		expect(fresh.isError).not.toBe(true);
		expect(
			restored.getState().tasks.T1?.evidence.map((item) => item.id),
		).toEqual(["E1", "E2"]);
		expect(restored.getState().tasks.T1?.acceptanceCriteria[0]?.status).toBe(
			"satisfied",
		);
	});

	it("normalizes compact remediation through the existing persistence and replay contract", async () => {
		const { tools, entries, ctx, store, publications } = createHarness({
			dynamicTools: true,
		});
		const plan = requireTool(tools, "task_plan");
		await execute(
			plan,
			{
				title: "Trust reference",
				objective: "Preserve trust obligations",
				acceptance_criteria: [
					"Trust reference is verified",
					"Gate review is verified",
				],
				plan_steps: [
					{
						text: "Review trust reference",
						expectedOutput: "Trust reference review report",
						allowedActions: ["review"],
						criterionRefs: [1],
					},
					{
						text: "Publish reviewed trust reference",
						expectedOutput: "Reviewed trust reference publication",
						allowedActions: ["publish"],
						criterionRefs: [2],
					},
				],
			},
			ctx,
		);
		const failure = await execute(
			requireTool(tools, "task_evidence"),
			{
				task_id: "T1",
				type: "test",
				level: "unit_test",
				passed: "false",
				summary: "Trust reference assertion failed",
				references: ["trust.test.ts"],
				criterion_ids: ["T1-AC1"],
				step_ids: ["T1-S1"],
				quality: {
					source: "test",
					reproducible: true,
					verifier: "tool",
					command: "run trust.test.ts",
					artifactRefs: ["trust.test.ts"],
					observedOutput: "Trust reference assertion failed",
				},
			},
			ctx,
		);
		expect(failure.isError).not.toBe(true);
		const before = structuredClone(store.getState().tasks.T1);
		const rework = requireTool(tools, "task_rework");
		expect(rework.description).toContain(
			"caller flags cannot override its atomicity decision",
		);
		const result = await execute(
			rework,
			{
				task_id: "T1",
				before_step_id: "T1-S2",
				remediation: {
					finding: "Review found incorrect trust reference",
					deliverable: "Repair trust reference and test its exact name",
					boundedScope:
						"Only the trust reference and its regression assertion; exclude private keys",
					verification: "Run the focused trust-reference regression assertion",
					atomic: true,
					criterionIds: ["T1-AC1"],
				},
			},
			ctx,
		);
		expect(result.isError).not.toBe(true);
		const task = store.getState().tasks.T1;
		expect(task?.planSteps.map((step) => step.id)).toEqual([
			"T1-S1",
			"T1-S3",
			"T1-S2",
		]);
		expect(task?.planSteps[0]).toEqual(before?.planSteps[0]);
		expect(task?.planSteps[2]).toEqual(before?.planSteps[1]);
		expect(task?.evidence).toEqual(before?.evidence);
		expect(task?.acceptanceCriteria[0]).toMatchObject({
			status: "pending",
			evidenceBaseline: 1,
		});
		expect(task?.acceptanceCriteria[1]).toEqual(before?.acceptanceCriteria[1]);
		expect(task?.planSteps[1]).toMatchObject({
			evidenceRequired: true,
			evidenceIds: [],
			criterionIds: ["T1-AC1"],
			decompositionStatus: "atomic",
			granularityCheck: { isAtomic: true },
			semanticAssessment: { decision: "atomic" },
		});
		expect(task?.planSteps[1]?.allowedActions).toHaveLength(2);
		expect(entries.at(-1)).toMatchObject({
			type: "task.reworked",
			reason: "Review found incorrect trust reference",
			beforeStepId: "T1-S2",
		});
		expect(entries.at(-1)).not.toHaveProperty("remediation");
		const restored = createTaskRuntimeStore();
		restored.replay(ctx.sessionManager.getBranch());
		expect(restored.getState()).toEqual(store.getState());
		expect(publications).toContain("pi-tasks:state");
	});

	it("rejects invalid compact contracts without persistence or publication and keeps compound work decomposable", async () => {
		const { tools, entries, ctx, store, publications } = createHarness();
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Review gate",
				objective: "Preserve review gate",
				acceptance_criteria: ["Review gate is verified"],
				plan_steps: [
					{
						text: "Publish review report",
						expectedOutput: "Review report publication record",
						allowedActions: ["publish"],
					},
				],
			},
			ctx,
		);
		const remediation = {
			finding: "Review found missing contracts",
			deliverable: "Repair trust reference and replace the certificate parser",
			boundedScope:
				"Trust reference and certificate parser; exclude deployment",
			verification: "Run trust-reference and certificate-parser fixture tests",
		};
		const rework = requireTool(tools, "task_rework");
		const before = structuredClone(store.getState());
		const count = entries.length;
		const published = publications.length;
		for (const params of [
			{ remediation: null },
			{ remediation: { ...remediation, finding: " " } },
			{ remediation: { ...remediation, boundedScope: undefined } },
			{ remediation: { ...remediation, verification: " " } },
			{ remediation: { ...remediation, verification: "x".repeat(501) } },
			{ remediation: { ...remediation, atomic: "true" } },
			{ remediation: { ...remediation, criterionIds: [] } },
			{ remediation: { ...remediation, criterionIds: ["unknown"] } },
			{
				remediation: {
					...remediation,
					allowedActions: ["one", "two", "three", "four"],
				},
			},
			{ remediation, reason: "Detailed reason" },
			{ remediation, plan_steps: [] },
			{ remediation, before_step_id: "missing" },
		]) {
			const result = await execute(rework, { task_id: "T1", ...params }, ctx);
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({
				retry_with: "task_rework",
				do_not_retry_same_call: true,
			});
			expect(store.getState()).toEqual(before);
			expect(entries).toHaveLength(count);
			expect(publications).toHaveLength(published);
		}
		const compound = await execute(rework, { task_id: "T1", remediation }, ctx);
		expect(compound.isError).not.toBe(true);
		expect(store.getState().tasks.T1?.planSteps[1]).toMatchObject({
			decompositionStatus: "needs_breakdown",
			granularityCheck: { isAtomic: false, hasNoHiddenSubtasks: false },
		});
	});

	it("persists before_step_id once and publishes no state for invalid insertion", async () => {
		const { tools, entries, ctx, store, publications } = createHarness();
		const step = {
			text: "Review cursor guard",
			expectedOutput: "Cursor guard review accepts runtime behavior",
			allowedActions: ["review"],
			decompositionStatus: "needs_breakdown",
		};
		await execute(
			requireTool(tools, "task_plan"),
			{
				title: "Cursor contract",
				objective: "Verify cursor contract",
				acceptance_criteria: ["Cursor contract is verified"],
				plan_steps: [step],
			},
			ctx,
		);
		const rework = requireTool(tools, "task_rework");
		expect(rework.parameters.properties.before_step_id).toMatchObject({
			type: "string",
		});
		expect(rework.description).toContain("before_step_id");
		const params = {
			task_id: "T1",
			reason: "Review found generated contract mismatch",
			before_step_id: "T1-S1",
			plan_steps: [{ ...step, text: "Repair cursor contract" }],
		};
		const count = entries.length;
		const result = await execute(rework, params, ctx);
		expect(result.isError).not.toBe(true);
		expect(entries).toHaveLength(count + 1);
		expect(entries.at(-1)).toMatchObject({
			type: "task.reworked",
			beforeStepId: "T1-S1",
		});
		expect(result.content[0]?.text).toContain("T1-S2");
		expect(store.getState().tasks.T1?.planSteps.map((item) => item.id)).toEqual(
			["T1-S2", "T1-S1"],
		);
		const restored = createTaskRuntimeStore();
		restored.replay(ctx.sessionManager.getBranch());
		expect(restored.getState()).toEqual(store.getState());
		const before = structuredClone(store.getState());
		const published = publications.length;
		for (const fields of [{ before_step_id: "missing" }, { plan_steps: [] }]) {
			const rejected = await execute(rework, { ...params, ...fields }, ctx);
			expect(rejected.isError).toBe(true);
		}
		expect(entries).toHaveLength(count + 1);
		expect(publications).toHaveLength(published);
		expect(store.getState()).toEqual(before);
	});
});
