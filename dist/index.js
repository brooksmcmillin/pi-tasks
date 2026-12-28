import { registerTaskCommands } from "./src/commands.js";
import { registerCompactionPilot } from "./src/compaction-pilot.js";
import { createContinuationAdvisory } from "./src/continuation.js";
import { createEventId } from "./src/ids.js";
import { PICKUP_OWNERSHIP_EVENT, pickupOwnsRecovery, } from "./src/pickup-ownership.js";
import { unresolvedEvidenceCollision } from "./src/reducer.js";
import { buildTaskResume } from "./src/render.js";
import { createSemanticCapabilityMonitor } from "./src/semantic-capability.js";
import { TASK_STATE_EVENT, TASK_TELEMETRY_EVENT, TASK_WIDGET_ID, } from "./src/state-events.js";
import { createTaskRuntimeStore, snapshotState } from "./src/store.js";
import { reconcileTaskTools, registerTaskTools } from "./src/tools.js";
import { updateTaskUi } from "./src/widget.js";
export { TASK_STATE_EVENT, TASK_TELEMETRY_EVENT, TASK_WIDGET_ID, };
export default function (pi) {
    const store = createTaskRuntimeStore();
    const continuation = createContinuationAdvisory();
    let pickupOwnsContinuation = false;
    let pickupHasRecoveryState = false;
    // Upgraded producers persist the per-input latch; do not copy it into our
    // sent budget, which could outlive a producer reset in the opposite order.
    const unsubscribePickup = pi.events.on?.(PICKUP_OWNERSHIP_EVENT, (data) => {
        const owns = pickupOwnsRecovery(data);
        if (owns !== undefined) {
            pickupOwnsContinuation = owns;
            pickupHasRecoveryState =
                data !== null && typeof data === "object" && "recovery" in data;
        }
        if (owns && !pickupHasRecoveryState)
            continuation.relinquish();
    });
    const asyncRuns = new Set();
    let unsubscribeAsync = [];
    const clearAsync = () => {
        for (const unsubscribe of unsubscribeAsync)
            unsubscribe();
        unsubscribeAsync = [];
        asyncRuns.clear();
    };
    const watchAsync = (ctx) => {
        clearAsync();
        // pi-subagents uses the session file when persisted; other producers use the UUID.
        const sessionIds = new Set([
            ctx.sessionManager.getSessionId?.(),
            ctx.sessionManager.getSessionFile?.(),
        ].filter((id) => typeof id === "string" && id.length > 0));
        if (sessionIds.size === 0 || !pi.events.on)
            return;
        for (const [event, started] of [
            ["subagent:async-started", true],
            ["subagent:async-complete", false],
        ]) {
            unsubscribeAsync.push(pi.events.on(event, (data) => {
                if (!data ||
                    typeof data !== "object" ||
                    !("sessionId" in data) ||
                    typeof data.sessionId !== "string" ||
                    !sessionIds.has(data.sessionId))
                    return;
                const id = started
                    ? "id" in data
                        ? data.id
                        : undefined
                    : "runId" in data
                        ? data.runId
                        : undefined;
                if (typeof id !== "string" || !id)
                    return;
                if (started)
                    asyncRuns.add(id);
                else
                    asyncRuns.delete(id);
            }));
        }
    };
    const semanticMonitor = createSemanticCapabilityMonitor();
    const replay = async (ctx, reason) => {
        continuation.reset();
        pilot.reset();
        const result = store.replay(ctx.sessionManager.getBranch());
        await reconcileTaskTools(pi, result.state);
        updateTaskUi(pi, ctx, result.state, reason);
        if (result.malformedEvents.length > 0) {
            ctx.ui.notify(`pi-tasks skipped ${result.malformedEvents.length} malformed event(s)`, "warning");
        }
        const recovered = Object.values(result.state.tasks).filter((task) => unresolvedEvidenceCollision(task));
        if (recovered.length > 0) {
            ctx.ui.notify(`pi-tasks recovered conflicting evidence IDs in ${recovered.map((task) => task.id).join(", ")}. Review /tasks detail before completion.`, "warning");
        }
        await semanticMonitor.refresh(ctx);
    };
    for (const reason of ["session_start", "session_switch"]) {
        pi.on(reason, async (_event, ctx) => {
            watchAsync(ctx);
            await replay(ctx, reason);
        });
    }
    pi.on("session_tree", async (_event, ctx) => replay(ctx, "session_tree"));
    pi.on("input", () => {
        continuation.reset();
        pilot.reset();
    });
    pi.on("session_shutdown", () => {
        pilot.shutdown();
        continuation.reset();
        clearAsync();
        unsubscribePickup?.();
        pickupOwnsContinuation = false;
    });
    pi.on("tool_result", (event, ctx) => {
        pilot.observeTool(event, ctx);
        if (pickupOwnsContinuation && !pickupHasRecoveryState)
            continuation.relinquish();
        continuation.observeToolResult(event.toolName, event.isError, event.input, event.details);
    });
    pi.on("agent_before_settle", (event, ctx) => {
        if (event.outcome !== "completed" ||
            event.continue ||
            event.context.pendingMessages.length > 0 ||
            ctx.signal?.aborted ||
            ctx.hasPendingMessages?.() ||
            asyncRuns.size > 0 ||
            pickupOwnsContinuation)
            return;
        const content = continuation.take(store.getState());
        if (!content)
            return;
        return {
            entries: [
                ...(event.entries ?? []),
                {
                    type: "custom_message",
                    customType: "pi-tasks:yield-check",
                    content,
                    display: true,
                },
            ],
            continue: true,
        };
    });
    pi.on("session_before_compact", async (compactEvent, ctx) => {
        const state = store.getState();
        if (Object.keys(state.tasks).length > 0) {
            const createdAt = new Date().toISOString();
            const event = {
                version: 2,
                id: createEventId(state.activeTaskId ?? "snapshot", createdAt, "task.snapshot"),
                type: "task.snapshot",
                taskId: state.activeTaskId ?? "snapshot",
                createdAt,
                source: "system",
                state: snapshotState(state),
                resume: buildTaskResume(state),
                reason: "compaction",
            };
            const next = store.append(event, (customType, data) => {
                pi.appendEntry(customType, data);
            });
            updateTaskUi(pi, ctx, next, "task_mutation");
        }
        return pilot.before(compactEvent);
    });
    const pilot = registerCompactionPilot(pi, store, () => asyncRuns.size > 0);
    registerTaskTools(pi, store);
    registerTaskCommands(pi, store, semanticMonitor);
}
