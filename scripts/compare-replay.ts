/**
 * Replays local Pi sessions through two compiled builds and reports task state
 * that differs. Read-only; session paths and --details output may be private.
 */
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { TaskState } from "../src/model.ts";
import { TASK_EVENT_CUSTOM_TYPE } from "../src/model.ts";
import type { buildTaskResume } from "../src/render.ts";
import type { replayBranchEntries } from "../src/store.ts";

type BranchEntry = Parameters<typeof replayBranchEntries>[0][number];

export interface Build {
	replayBranchEntries: typeof replayBranchEntries;
	buildTaskResume: typeof buildTaskResume;
}

interface Node {
	parentId: string | null;
	event?: BranchEntry;
}

/** Task events on each distinct branch, including ones reachable only by /tree. */
export function taskBranches(session: Buffer): BranchEntry[][] {
	const nodes = new Map<string, Node>();
	const parents = new Set<string>();
	let previous: string | null = null;
	let line = 0;
	// Split bytes, since a large session can exceed the maximum string length.
	for (let start = 0; start < session.length; line += 1) {
		const newline = session.indexOf(10, start);
		const end = newline === -1 ? session.length : newline;
		const text = session.toString("utf8", start, end);
		start = end + 1;
		let entry: BranchEntry & { parentId?: string | null };
		try {
			entry = JSON.parse(text);
		} catch {
			continue; // Pi also skips malformed lines.
		}
		if (!entry || typeof entry !== "object" || entry.type === "session")
			continue;
		// Oldest sessions have no tree fields and are linear.
		const id: string = entry.id ?? `line-${line}`;
		const parentId: string | null =
			entry.parentId === undefined ? previous : entry.parentId;
		const isEvent =
			entry.type === "custom" && entry.customType === TASK_EVENT_CUSTOM_TYPE;
		nodes.set(id, { parentId, ...(isEvent ? { event: entry } : {}) });
		if (parentId) parents.add(parentId);
		previous = id;
	}
	const branches = new Map<string, BranchEntry[]>();
	for (const leaf of nodes.keys()) {
		if (parents.has(leaf)) continue;
		const events: BranchEntry[] = [];
		let tip: string | undefined;
		for (let id: string | null = leaf; id; ) {
			const node = nodes.get(id);
			if (!node) break;
			if (node.event) {
				tip ??= id;
				// Leaves that share their last task event share their task state.
				if (branches.has(tip)) break;
				events.push(node.event);
			}
			id = node.parentId;
		}
		if (tip && !branches.has(tip)) branches.set(tip, events.reverse());
	}
	return [...branches.values()];
}

function summarize(build: Build, entries: BranchEntry[]) {
	try {
		const { state, malformedEvents } = build.replayBranchEntries(
			structuredClone(entries),
		);
		const resume = build.buildTaskResume(state);
		return {
			diagnostics: malformedEvents,
			next: [resume.taskId, resume.mode, resume.recommendedTool],
			...summarizeTasks(state),
		};
	} catch (error) {
		return { crash: String(error) };
	}
}

/** Outcomes only: builds may legitimately add fields to the full state. */
function summarizeTasks(state: TaskState): Record<string, unknown> {
	return Object.fromEntries(
		Object.values(state.tasks).map((task) => [
			task.id,
			{
				status: task.status,
				progress: task.progress,
				steps: task.planSteps.map((s) => [s.id, s.status, s.evidenceIds]),
				criteria: task.acceptanceCriteria.map((c) => [
					c.id,
					c.status,
					c.evidenceIds,
				]),
				evidence: task.evidence.map((e) => [e.id, e.type, e.passed]),
				blockers: task.blockers.map((b) => [b.id, b.resolvedAt !== undefined]),
			},
		]),
	);
}

export interface Difference {
	key: string;
	before: unknown;
	after: unknown;
}

export function compareReplay(
	before: Build,
	after: Build,
	entries: BranchEntry[],
): Difference[] {
	const old: Record<string, unknown> = summarize(before, entries);
	const current: Record<string, unknown> = summarize(after, entries);
	return [...new Set([...Object.keys(old), ...Object.keys(current)])]
		.filter((key) => !isDeepStrictEqual(old[key], current[key]))
		.map((key) => ({ key, before: old[key], after: current[key] }));
}

async function loadBuild(root: string): Promise<Build> {
	const load = (name: string) =>
		import(pathToFileURL(join(root, "dist", "src", name)).href);
	const { replayBranchEntries } = await load("store.js");
	const { buildTaskResume } = await load("render.js");
	return { replayBranchEntries, buildTaskResume };
}

async function main(): Promise<number> {
	const { values } = parseArgs({
		options: {
			base: { type: "string", default: "origin/main" },
			sessions: {
				type: "string",
				default: join(homedir(), ".pi", "agent", "sessions"),
			},
			details: { type: "boolean", default: false },
		},
	});
	const root = resolve(fileURLToPath(import.meta.url), "..", "..");
	const temp = mkdtempSync(join(tmpdir(), "pi-tasks-replay-"));
	try {
		const commit = execFileSync(
			"git",
			["rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`],
			{ cwd: root, encoding: "utf8" },
		).trim();
		const archive = join(temp, "base.tar");
		const baseRoot = join(temp, "base");
		mkdirSync(baseRoot);
		execFileSync(
			"git",
			["archive", "-o", archive, commit, "dist", "package.json"],
			{ cwd: root },
		);
		execFileSync("tar", ["-xf", archive, "-C", baseRoot]);
		const before = await loadBuild(baseRoot);
		const after = await loadBuild(root);

		const counts = { sessions: 0, branches: 0, events: 0, differing: 0 };
		const files = readdirSync(values.sessions, {
			recursive: true,
			encoding: "utf8",
		})
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
		for (const name of files) {
			const session = readFileSync(join(values.sessions, name));
			if (!session.includes(TASK_EVENT_CUSTOM_TYPE)) continue;
			const branches = taskBranches(session);
			if (branches.length === 0) continue;
			counts.sessions += 1;
			for (const entries of branches) {
				counts.branches += 1;
				counts.events += entries.length;
				const differences = compareReplay(before, after, entries);
				if (differences.length === 0) continue;
				counts.differing += 1;
				console.log(
					`${name} @ ${entries.at(-1)?.id ?? "legacy"}: ${differences.map((d) => d.key).join(", ")}`,
				);
				if (!values.details) continue;
				for (const { key, before, after } of differences) {
					console.log(`  ${key} before: ${JSON.stringify(before)}`);
					console.log(`  ${key} after:  ${JSON.stringify(after)}`);
				}
			}
		}
		console.log(
			`Compared working-tree dist/ with ${commit.slice(0, 12)}: ${counts.sessions} sessions, ${counts.branches} branches, ${counts.events} events replayed, ${counts.differing} branches differ`,
		);
		if (counts.sessions === 0) {
			console.error(`No pi-tasks sessions found in ${values.sessions}`);
			return 2;
		}
		return counts.differing > 0 ? 1 : 0;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	process.exitCode = await main().catch((error: unknown) => {
		console.error(error);
		return 2;
	});
}
