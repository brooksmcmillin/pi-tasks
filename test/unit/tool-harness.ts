import { expect } from "vitest";
import { TASK_EVENT_CUSTOM_TYPE, type TaskEvent } from "../../src/model.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ToolDefinition,
} from "../../src/pi-types.ts";
import { createTaskRuntimeStore } from "../../src/store.ts";
import { registerTaskTools } from "../../src/tools.ts";
import { fakeSemanticRuntime } from "./semantic-fixture.ts";

export interface ToolSchema {
	type?: string;
	enum?: string[];
	required?: string[];
	maxLength?: number;
	properties?: Record<string, ToolSchema>;
	items?: ToolSchema;
	additionalProperties?: boolean;
}

export class FixedIds {
	private index = 0;
	next(prefix: string): string {
		this.index += 1;
		return `${prefix}${this.index}`;
	}
}

type ReceiverBoundPi = ExtensionAPI & {
	runtime: {
		entries: TaskEvent[];
	};
};

export function createHarness(
	options: {
		dynamicTools?: boolean;
		setActiveTools?: (names: string[]) => Promise<void> | void;
		setWidget?: (lines: string[] | undefined) => void;
		semanticRuntime?: Pick<ExtensionContext, "modelRegistry" | "model">;
	} = {},
) {
	const tools = new Map<string, ToolDefinition<Record<string, unknown>>>();
	const entries: TaskEvent[] = [];
	const publications: string[] = [];
	const ui = {
		status: undefined as string | undefined,
		widget: undefined as string[] | undefined,
	};
	const activeTools: string[] = [];
	const pi: ReceiverBoundPi = {
		runtime: { entries },
		events: {
			emit: (name) => {
				publications.push(name);
			},
		},
		on: () => {},
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry(customType, data) {
			expect(customType).toBe(TASK_EVENT_CUSTOM_TYPE);
			this.runtime.entries.push(data as TaskEvent);
		},
	};
	if (options.dynamicTools) {
		Object.assign(pi, {
			getActiveTools: () => activeTools,
			getAllTools: () =>
				[...tools.values()].map((tool) => ({ name: tool.name })),
			setActiveTools: async (names: string[]) => {
				await options.setActiveTools?.(names);
				activeTools.splice(0, activeTools.length, ...names);
			},
		});
	}
	const ctx: ExtensionContext = {
		sessionManager: {
			getBranch: () =>
				entries.map((entry, index) => ({
					type: "custom",
					customType: TASK_EVENT_CUSTOM_TYPE,
					id: `entry-${index}`,
					data: entry,
				})),
		},
		ui: {
			notify: () => {},
			setStatus: (_key, text) => {
				ui.status = text;
			},
			setWidget: (_key, lines) => {
				options.setWidget?.(lines);
				ui.widget = lines;
			},
		},
		...(options.semanticRuntime ?? fakeSemanticRuntime()),
	};
	const store = createTaskRuntimeStore();
	registerTaskTools(pi, store, new FixedIds());
	return { tools, entries, ctx, store, ui, publications, pi, activeTools };
}

export async function execute(
	tool: ToolDefinition<Record<string, unknown>>,
	params: Record<string, unknown>,
	ctx: ExtensionContext,
) {
	return tool.execute("call-1", params, undefined, undefined, ctx);
}

export function requireTool(
	tools: Map<string, ToolDefinition<Record<string, unknown>>>,
	name: string,
): ToolDefinition<Record<string, unknown>> {
	const tool = tools.get(name);
	if (!tool) throw new Error(`Tool ${name} not registered`);
	return tool;
}
