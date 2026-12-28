import type { TaskState } from "./model.ts";
export interface IdGenerator {
    next(prefix: "E" | "D", state: TaskState): string;
}
export declare class SequentialIdGenerator implements IdGenerator {
    next(prefix: "E" | "D", state: TaskState): string;
}
export declare function createEventId(taskId: string, createdAt: string, type: string): string;
