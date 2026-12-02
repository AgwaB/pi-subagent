import { rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * What a running attempt is doing now, for `/subagent panel`: the number of
 * tool calls so far and the latest tool. Display only and best effort; a
 * failed write never affects the run.
 */
export const ATTEMPT_ACTIVITY_FILE = "activity.json";
const ACTIVITY_SCHEMA_VERSION = 1 as const;
const WRITE_INTERVAL_MS = 1_000;
const MAX_TARGET_CHARS = 160;
/**
 * Tools whose `path` argument names the file or folder they work on. Other
 * arguments (shell commands, search patterns, file content, queries) may hold
 * secrets and are never recorded.
 */
const PATH_TOOLS = new Set(["read", "edit", "write", "ls", "find", "grep"]);

export interface AttemptActivity {
	schemaVersion: typeof ACTIVITY_SCHEMA_VERSION;
	updatedAt: string;
	toolCalls: number;
	lastTool?: { name: string; target?: string; startedAt: string };
}

function cleanText(text: string, limit: number): string {
	const cleaned = text
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length <= limit
		? cleaned
		: `${cleaned.slice(0, Math.max(0, limit - 1))}…`;
}

function toolTarget(
	toolName: string,
	args: unknown,
	cwd: string,
): string | undefined {
	if (!PATH_TOOLS.has(toolName)) return undefined;
	if (typeof args !== "object" || args === null) return undefined;
	const path = (args as { path?: unknown }).path;
	if (typeof path !== "string" || path.trim().length === 0) return undefined;
	let shown = path.trim();
	if (isAbsolute(shown)) {
		const rel = relative(cwd, shown);
		if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel))
			shown = rel.split(sep).join("/");
	}
	return cleanText(shown, MAX_TARGET_CHARS);
}

export class AttemptActivityRecorder {
	private readonly path: string;
	private readonly cwd: string;
	private toolCalls = 0;
	private lastTool: AttemptActivity["lastTool"];
	private dirty = false;
	private lastWriteAt = 0;
	private timer: NodeJS.Timeout | undefined;
	private writing: Promise<void> = Promise.resolve();

	constructor(attemptDir: string, cwd: string) {
		this.path = join(attemptDir, ATTEMPT_ACTIVITY_FILE);
		this.cwd = cwd;
	}

	processEvent(event: unknown, observedAt: Date = new Date()): void {
		if (typeof event !== "object" || event === null) return;
		const record = event as Record<string, unknown>;
		if (record.type !== "tool_execution_start") return;
		if (typeof record.toolName !== "string" || record.toolName.length === 0)
			return;
		const name = cleanText(record.toolName, 64);
		const target = toolTarget(record.toolName, record.args, this.cwd);
		this.toolCalls += 1;
		this.lastTool = {
			name,
			...(target === undefined ? {} : { target }),
			startedAt: observedAt.toISOString(),
		};
		this.schedule();
	}

	/** Write the latest state now and cancel a pending timed write. */
	flush(): Promise<void> {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (!this.dirty) return this.writing;
		this.dirty = false;
		this.lastWriteAt = Date.now();
		const activity: AttemptActivity = {
			schemaVersion: ACTIVITY_SCHEMA_VERSION,
			updatedAt: new Date().toISOString(),
			toolCalls: this.toolCalls,
			...(this.lastTool === undefined ? {} : { lastTool: this.lastTool }),
		};
		const text = `${JSON.stringify(activity)}\n`;
		const temporary = `${this.path}.tmp`;
		this.writing = this.writing
			.then(async () => {
				await writeFile(temporary, text);
				await rename(temporary, this.path);
			})
			.catch(() => undefined);
		return this.writing;
	}

	private schedule(): void {
		this.dirty = true;
		if (this.timer !== undefined) return;
		const wait = Math.max(0, this.lastWriteAt + WRITE_INTERVAL_MS - Date.now());
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.flush();
		}, wait);
		this.timer.unref?.();
	}
}
