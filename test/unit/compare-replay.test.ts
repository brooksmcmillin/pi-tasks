import { describe, expect, it } from "vitest";
import {
	type Build,
	compareReplay,
	taskBranches,
} from "../../scripts/compare-replay.ts";
import { TASK_EVENT_CUSTOM_TYPE } from "../../src/model.ts";
import { buildTaskResume } from "../../src/render.ts";
import { replayBranchEntries } from "../../src/store.ts";

const jsonl = (...entries: unknown[]) =>
	Buffer.from(entries.map((entry) => JSON.stringify(entry)).join("\n"));
const event = (id: string, parentId?: string | null) => ({
	type: "custom",
	customType: TASK_EVENT_CUSTOM_TYPE,
	id,
	...(parentId === undefined ? {} : { parentId }),
	data: {},
});
const message = (id: string, parentId: string) => ({
	type: "message",
	id,
	parentId,
});
const branchIds = (session: Buffer) =>
	taskBranches(session).map((branch) => branch.map((entry) => entry.id));

describe("compare-replay", () => {
	it("replays sibling branches separately, including inactive ones", () => {
		const session = jsonl(
			{ type: "session", id: "header" },
			event("root", null),
			message("fork", "root"),
			event("left", "fork"),
			event("right", "fork"),
		);
		expect(branchIds(session)).toEqual([
			["root", "left"],
			["root", "right"],
		]);
	});

	it("replays branches with the same last task event once", () => {
		const session = jsonl(
			event("root", null),
			message("a", "root"),
			message("b", "root"),
		);
		expect(branchIds(session)).toEqual([["root"]]);
	});

	it("treats sessions without tree fields as linear and skips partial lines", () => {
		const session = Buffer.concat([
			jsonl(event("one"), event("two")),
			Buffer.from('\n{"type":"cus'),
		]);
		expect(branchIds(session)).toEqual([["one", "two"]]);
	});

	it("reports changed diagnostics and builds that crash", () => {
		const build: Build = { replayBranchEntries, buildTaskResume };
		const [entries = []] = taskBranches(jsonl(event("root", null)));
		expect(compareReplay(build, build, entries)).toEqual([]);

		const silent: Build = {
			...build,
			replayBranchEntries: (branch) => ({
				...replayBranchEntries(branch),
				malformedEvents: [],
			}),
		};
		expect(compareReplay(silent, build, entries)).toEqual([
			{
				key: "diagnostics",
				before: [],
				after: ["Entry root is not a pi-tasks event"],
			},
		]);

		const broken: Build = {
			...build,
			replayBranchEntries: () => {
				throw new Error("boom");
			},
		};
		expect(compareReplay(build, broken, entries)).toContainEqual({
			key: "crash",
			before: undefined,
			after: "Error: boom",
		});
	});
});
