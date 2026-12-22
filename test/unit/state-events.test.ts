import { describe, expect, it } from "vitest";
import taskExtension, {
	TASK_STATE_EVENT,
	TASK_TELEMETRY_EVENT,
	TASK_WIDGET_ID,
	type TaskStateEvent,
} from "../../index.ts";
import { TASK_EVENT_CUSTOM_TYPE, type TaskEvent } from "../../src/model.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ToolDefinition,
} from "../../src/pi-types.ts";
import { SEMANTIC_CAPABILITY_STATUS_ID } from "../../src/semantic-capability.ts";
import { fakeSemanticRuntime } from "./semantic-fixture.ts";

const createEvent: TaskEvent = {
	version: 1,
	id: "T1-created",
	type: "task.created",
	taskId: "T1",
	createdAt: "2026-07-21T00:00:00.000Z",
	source: "tool",
	title: "State hook replay",
	objective: "Verify replay publication",
	acceptanceCriteria: ["State is published"],
	planSteps: [
		{
			text: "Inspect state event",
			expectedOutput: "Versioned state event payload observed",
			criterionIds: ["T1-AC1"],
			evidenceRequired: true,
			allowedActions: ["read"],
			decompositionStatus: "atomic",
			granularityCheck: {
				isAtomic: true,
				reason: "Single event inspection",
				canBeDoneInOneAgentAction: true,
				hasSingleObservableOutput: true,
				hasSingleVerificationMethod: true,
				hasNoHiddenSubtasks: true,
			},
		},
	],
	activate: true,
};

const mutationPlanParams: Record<string, unknown> = {
	title: "Mutation hook",
	objective: "Verify mutation publication",
	acceptance_criteria: ["Mutation state is published"],
	plan_steps: [
		{
			text: "Validate mutation event",
			expectedOutput: "Mutation event payload observed",
			evidenceRequired: true,
			allowedActions: ["read"],
			decompositionStatus: "atomic",
			granularityCheck: {
				isAtomic: true,
				reason: "Single mutation inspection",
				canBeDoneInOneAgentAction: true,
				hasSingleObservableOutput: true,
				hasSingleVerificationMethod: true,
				hasNoHiddenSubtasks: true,
			},
		},
	],
	activate: true,
};

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void> | void;

function createHarness(
	initialEvents: TaskEvent[] = [],
	semanticRuntime: Partial<ExtensionContext> = fakeSemanticRuntime(),
) {
	const branchEvents = [...initialEvents];
	const emitted: TaskStateEvent[] = [];
	const telemetry: unknown[] = [];
	const operations: string[] = [];
	const notifications: Array<{
		message: string;
		type?: "info" | "warning" | "error";
	}> = [];
	const statuses = new Map<string, string | undefined>();
	const subscribers: Array<(value: unknown) => void> = [];
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, ToolDefinition<Record<string, unknown>>>();
	const ui = { widget: undefined as string[] | undefined };
	const pi: ExtensionAPI = {
		events: {
			emit: (event, data) => {
				if (event === TASK_STATE_EVENT) {
					operations.push("event");
					emitted.push(data as TaskStateEvent);
					for (const subscriber of subscribers) subscriber(data);
					return;
				}
				if (event === TASK_TELEMETRY_EVENT) {
					telemetry.push(data);
					return;
				}
				throw new Error(`Unexpected event: ${event}`);
			},
		},
		on: (event, handler) => handlers.set(event, handler),
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: (customType, data) => {
			expect(customType).toBe(TASK_EVENT_CUSTOM_TYPE);
			branchEvents.push(data as TaskEvent);
		},
	};
	const ctx: ExtensionContext = {
		sessionManager: {
			getBranch: () =>
				branchEvents.map((event, index) => ({
					type: "custom",
					customType: TASK_EVENT_CUSTOM_TYPE,
					id: `entry-${index}`,
					data: event,
				})),
		},
		ui: {
			notify: (message, type) => notifications.push({ message, type }),
			setStatus: (key, text) => {
				operations.push(
					key === SEMANTIC_CAPABILITY_STATUS_ID ? "semantic-status" : "status",
				);
				statuses.set(key, text);
			},
			setWidget: (key, content) => {
				expect(key).toBe(TASK_WIDGET_ID);
				operations.push("widget");
				ui.widget = content;
			},
		},
		...semanticRuntime,
	};

	taskExtension(pi);
	return {
		ctx,
		emitted,
		telemetry,
		handlers,
		operations,
		subscribe: (subscriber: (value: unknown) => void) =>
			subscribers.push(subscriber),
		tools,
		ui,
		branchEvents,
		notifications,
		statuses,
	};
}

async function execute(
	tool: ToolDefinition<Record<string, unknown>> | undefined,
	params: Record<string, unknown>,
	ctx: ExtensionContext,
) {
	if (!tool) throw new Error("Expected registered tool");
	return tool.execute("call-1", params, undefined, undefined, ctx);
}

function createConsumer() {
	let ctx: ExtensionContext | undefined;
	let latest: TaskStateEvent | undefined;
	const render = () => {
		if (!ctx || !latest) return;
		const active = latest.context.activeTask;
		ctx.ui.setWidget(
			latest.widgetId,
			active ? [`Custom task: ${active.id} ${active.title}`] : undefined,
			{ placement: "aboveEditor" },
		);
	};
	return {
		attach(nextCtx: ExtensionContext) {
			ctx = nextCtx;
			render();
		},
		receive(value: unknown) {
			if (
				!value ||
				typeof value !== "object" ||
				(value as { version?: unknown }).version !== 2
			)
				return;
			latest = value as TaskStateEvent;
			render();
		},
	};
}

describe("task state event hook", () => {
	it("publishes compact replay context after restoring the default widget", async () => {
		const { ctx, emitted, handlers, operations, telemetry } = createHarness([
			createEvent,
		]);

		await handlers.get("session_start")?.({}, ctx);
		expect(operations).toEqual([
			"status",
			"widget",
			"event",
			"semantic-status",
		]);
		expect(emitted[0]).toMatchObject({
			version: 2,
			reason: "session_start",
			widgetId: TASK_WIDGET_ID,
			context: { activeTask: { id: "T1", title: "State hook replay" } },
		});
		expect("state" in (emitted[0] ?? {})).toBe(false);
		expect(telemetry.at(-1)).toMatchObject({
			event: "task_context.compact_published",
			reason: "session_start",
		});

		await handlers.get("session_tree")?.({}, ctx);
		expect(emitted.at(-1)?.reason).toBe("session_tree");
	});

	it("replays the target branch and replaces stale UI state on session switch", async () => {
		const { branchEvents, ctx, emitted, handlers, operations, ui } =
			createHarness([createEvent]);

		await handlers.get("session_start")?.({}, ctx);
		expect(emitted.at(-1)?.context.activeTask?.id).toBe("T1");

		branchEvents.splice(0);
		operations.length = 0;
		await handlers.get("session_switch")?.({}, ctx);

		expect(operations).toEqual([
			"status",
			"widget",
			"event",
			"semantic-status",
		]);
		expect(emitted.at(-1)).toMatchObject({
			version: 2,
			reason: "session_switch",
		});
		expect(emitted.at(-1)?.context.activeTask).toBeUndefined();

		branchEvents.push(createEvent);
		await handlers.get("session_switch")?.({}, ctx);
		expect(emitted.at(-1)).toMatchObject({
			reason: "session_switch",
			context: { activeTask: { id: "T1" } },
		});
		expect(ui.widget?.join("\n")).toContain("Active task: T1");
	});

	it.each(["context-first", "state-first"] as const)(
		"lets a subscriber own the final widget when %s",
		async (order) => {
			const { ctx, handlers, subscribe, ui } = createHarness([createEvent]);
			const consumer = createConsumer();
			subscribe(consumer.receive);
			if (order === "context-first") consumer.attach(ctx);

			await handlers.get("session_start")?.({}, ctx);
			if (order === "state-first") consumer.attach(ctx);

			expect(ui.widget).toEqual(["Custom task: T1 State hook replay"]);
		},
	);

	it("warns once when lifecycle replay lacks a native semantic strategy", async () => {
		const { ctx, handlers, notifications, statuses } = createHarness([], {});

		await handlers.get("session_start")?.({}, ctx);
		await handlers.get("session_switch")?.({}, ctx);
		await handlers.get("session_tree")?.({}, ctx);

		expect(notifications).toEqual([
			expect.objectContaining({
				message: expect.stringContaining("Run /tasks doctor"),
				type: "warning",
			}),
		]);
		expect(statuses.get(SEMANTIC_CAPABILITY_STATUS_ID)).toBe(
			"semantic unavailable · /tasks doctor",
		);
	});
	it("publishes each successful task mutation", async () => {
		const { ctx, emitted, handlers, operations, tools } = createHarness();
		await handlers.get("session_start")?.({}, ctx);
		operations.length = 0;

		const result = await execute(
			tools.get("task_plan"),
			mutationPlanParams,
			ctx,
		);

		expect(result.content[0]?.text).toContain("Created task T1");
		expect(operations).toEqual(["status", "widget", "event"]);
		expect(emitted.at(-1)).toMatchObject({
			version: 2,
			reason: "task_mutation",
			context: { activeTask: { id: "T1" } },
		});
	});

	it("publishes compaction snapshots after persisting them", async () => {
		const { branchEvents, ctx, emitted, handlers, operations } = createHarness([
			createEvent,
		]);
		await handlers.get("session_start")?.({}, ctx);
		operations.length = 0;
		const emissionCount = emitted.length;

		await handlers.get("session_before_compact")?.({}, ctx);

		const snapshotEvent = branchEvents.at(-1);
		expect(snapshotEvent).toMatchObject({
			type: "task.snapshot",
			reason: "compaction",
			taskId: "T1",
		});
		expect(operations).toEqual(["status", "widget", "event"]);
		expect(emitted).toHaveLength(emissionCount + 1);
		expect(emitted.at(-1)).toMatchObject({
			version: 2,
			reason: "task_mutation",
			context: {
				stateVersion: snapshotEvent?.createdAt,
				activeTask: { id: "T1" },
			},
		});
		expect("state" in (emitted.at(-1) ?? {})).toBe(false);
	});

	it("serves full state only for an explicit recovery request", async () => {
		const { ctx, telemetry, tools } = createHarness([createEvent]);
		const result = await execute(
			tools.get("task_list"),
			{ include_history: true },
			ctx,
		);

		expect(result.content[0]?.text).toContain('"events"');
		expect(telemetry.at(-1)).toMatchObject({
			event: "task_context.full_state_recovery_served",
			reason: "explicit_request",
		});
	});

	it("rejects oversized full history even when a list limit is supplied", async () => {
		const { ctx, handlers, telemetry, tools } = createHarness([
			{ ...createEvent, objective: "x".repeat(70_000) },
		]);
		await handlers.get("session_start")?.({}, ctx);
		const result = await execute(
			tools.get("task_list"),
			{ include_history: true, limit: 1 },
			ctx,
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("no history was returned");
		expect(result.content[0]?.text).toContain("limit does not apply");
		expect(result.content[0]?.text.length).toBeLessThan(1_000);
		expect(telemetry).not.toContainEqual(
			expect.objectContaining({
				event: "task_context.full_state_recovery_served",
			}),
		);
	});

	it("accepts the exact full-response limit and rejects one character more", async () => {
		const request = async (objective: string, eventId = createEvent.id) => {
			const { ctx, handlers, telemetry, tools } = createHarness([
				{ ...createEvent, id: eventId, objective },
			]);
			await handlers.get("session_start")?.({}, ctx);
			const result = await execute(
				tools.get("task_list"),
				{ include_history: true },
				ctx,
			);
			return { result, telemetry };
		};
		const baseline = await request("x");
		const remaining = 64_000 - JSON.stringify(baseline.result).length;
		const exactLength = Math.floor(remaining / 2) + 1;
		const eventId = remaining % 2 ? `${createEvent.id}!` : createEvent.id;
		const exact = await request("x".repeat(exactLength), eventId);
		const over = await request("x".repeat(exactLength + 1), eventId);

		expect(JSON.stringify(exact.result)).toHaveLength(64_000);
		expect(exact.result.isError).not.toBe(true);
		expect(exact.result.content[0]?.text).toContain('"events"');
		expect(exact.telemetry).toContainEqual(
			expect.objectContaining({
				event: "task_context.full_state_recovery_served",
			}),
		);
		expect(over.result.isError).toBe(true);
		expect(JSON.stringify(over.result).length).toBeLessThan(1_000);
		expect(over.telemetry).not.toContainEqual(
			expect.objectContaining({
				event: "task_context.full_state_recovery_served",
			}),
		);
	});

	it("does not publish rejected mutations", async () => {
		const { ctx, emitted, handlers, tools } = createHarness();
		await handlers.get("session_start")?.({}, ctx);
		const emissionCount = emitted.length;

		const result = await execute(
			tools.get("task_plan"),
			{
				title: "Rejected mutation",
				objective: "Verify rejected publication",
				acceptance_criteria: [],
				initial_steps: ["Inspect rejection"],
			},
			ctx,
		);

		expect(result.isError).toBe(true);
		expect(emitted).toHaveLength(emissionCount);
	});

	it("isolates observer failures from persisted mutations", async () => {
		const { ctx, handlers, subscribe, telemetry, tools } = createHarness();
		subscribe(() => {
			throw new Error("consumer failed");
		});
		await handlers.get("session_start")?.({}, ctx);

		const result = await execute(
			tools.get("task_plan"),
			mutationPlanParams,
			ctx,
		);
		const focus = await execute(tools.get("task_focus"), {}, ctx);

		expect(result.isError).not.toBe(true);
		expect(result.content[0]?.text).toContain("Created task T1");
		expect(focus.content[0]?.text).toContain("Mutation hook");
		expect(telemetry.at(-1)).toMatchObject({
			event: "task_context.compact_published",
			reason: "task_mutation",
		});
	});
});
