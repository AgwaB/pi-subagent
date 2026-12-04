import type { RunRecord } from "./registry.ts";
import { STATUSES } from "../core/constants.ts";

const TERMINAL = new Set<string>(["completed", "failed", "cancelled"]);
const KNOWN_STATUS = new Set<string>(STATUSES);

function requireStatus(value: unknown, what: string): string {
	if (typeof value !== "string" || !KNOWN_STATUS.has(value))
		throw new Error(`${what} has an unknown status ${JSON.stringify(value)}`);
	return value;
}

/** Shared prune/sweep gate: malformed records throw; every run/attempt/task must be terminal. */
export function isFullyTerminalRunRecord(record: RunRecord, expectedRunId?: string): boolean {
	if (typeof record !== "object" || record === null) throw new Error("run record is not an object");
	if (typeof record.runId !== "string" || record.runId.length === 0)
		throw new Error("run record has no runId");
	if (expectedRunId !== undefined && record.runId !== expectedRunId)
		throw new Error(`run record id ${record.runId} does not match directory ${expectedRunId}`);
	const status = requireStatus(record.status, "run record");
	if (!Array.isArray(record.attempts)) throw new Error("run record has no attempts array");
	const attemptIds = new Set<string>();
	let terminal = TERMINAL.has(status);
	for (const attempt of record.attempts) {
		if (typeof attempt?.attemptId !== "string" || attempt.attemptId.length === 0)
			throw new Error("attempt record has no attemptId");
		attemptIds.add(attempt.attemptId);
		if (!TERMINAL.has(requireStatus(attempt.status, `attempt ${attempt.attemptId}`))) terminal = false;
	}
	for (const task of record.tasks ?? []) {
		if (typeof task?.taskId !== "string" || task.taskId.length === 0)
			throw new Error("task record has no taskId");
		if (!TERMINAL.has(requireStatus(task.status, `task ${task.taskId}`))) terminal = false;
	}
	if (record.activeAttemptId !== null && record.activeAttemptId !== undefined && !attemptIds.has(record.activeAttemptId))
		throw new Error(`run record activeAttemptId ${record.activeAttemptId} is not an attempt`);
	return terminal;
}
