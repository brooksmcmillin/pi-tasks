import { expect, it } from "vitest";
import { replayTaskEvents } from "../../src/reducer.ts";
import { createHarness, execute, requireTool } from "./tool-harness.ts";

it("matches normalized retries across single, batch and replay without merging roles or outcomes", async () => {
	const { tools, ctx, entries, store } = createHarness();
	async function run(name: string, params: Record<string, unknown>) {
		const result = await execute(requireTool(tools, name), params, ctx);
		expect(result.isError, result.content[0]?.text).not.toBe(true);
	}
	await run("task_plan", {
		title: "Gate results",
		objective: "Track the release gate",
		acceptance_criteria: ["Gate passes"],
		plan_steps: [
			{
				text: "Run the gate",
				expectedOutput: "Gate report",
				allowedActions: ["run tests"],
			},
		],
	});
	const failed = {
		type: "test",
		level: "unit_test",
		summary: "Gate failed",
		passed: "false",
		references: ["report", "log"],
		quality: {
			source: "gate",
			verifier: "tool",
			reproducible: true,
			command: "npm test",
			artifactRefs: ["log"],
			observedOutput: "One failure",
		},
	};
	const retry = {
		...failed,
		role: "acceptance",
		summary: " Gate failed ",
		references: ["log", " report ", "log"],
	};
	await run("task_evidence", { task_id: "T1", ...failed });
	const count = entries.length;
	await run("task_evidence", { task_id: "T1", ...retry });
	expect(entries).toHaveLength(count);
	await run("task_evidence_batch", {
		task_id: "T1",
		entries: [
			{ operation: "record", ...retry },
			{ operation: "record", ...failed, role: "diagnostic" },
			{ operation: "record", ...failed, passed: "unknown" },
		],
	});
	const evidence = store.getState().tasks.T1.evidence;
	expect(evidence.map(({ id, role, passed }) => [id, role, passed])).toEqual([
		["E1", "acceptance", false],
		["E2", "diagnostic", false],
		["E3", "acceptance", "unknown"],
	]);
	expect(replayTaskEvents(entries).tasks.T1.evidence).toEqual(evidence);
});
