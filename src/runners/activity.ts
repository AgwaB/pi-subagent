import { createHash } from "node:crypto";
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
	lastOutcome?: "ok" | "error";
	consecutiveErrors?: number;
	lastErrorTool?: string;
	lastErrorFingerprint?: string;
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

function errorFingerprint(toolName: string, record: Record<string, unknown>): string {
	// Secret-safe normalized hash: hashes only tool name + coarse error shape, never persists raw output.
	const result = record.result as { content?: Array<{ text?: unknown }> } | undefined;
	const raw =
		typeof result?.content?.[0]?.text === "string"
			? result.content[0].text
			: typeof record.error === "string"
				? record.error
				: "";
	const normalized = raw
		.slice(0, 240)
		.replace(/\b\d+\b/g, "#")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
	const digest = createHash("sha256")
		.update(`${toolName}:${normalized}`)
		.digest("hex")
		.slice(0, 12);
	return `err:${digest}`;
}

export class AttemptActivityRecorder {
	private readonly path: string;
	private readonly cwd: string;
	private toolCalls = 0;
	private lastTool: AttemptActivity["lastTool"];
	private lastOutcome: AttemptActivity["lastOutcome"];
	private consecutiveErrors = 0;
	private lastErrorTool: string | undefined;
	private lastErrorFingerprint: string | undefined;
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
		if (record.type === "tool_execution_start") {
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
			return;
		}
		if (record.type === "tool_execution_end") {
			const toolName =
				typeof record.toolName === "string" && record.toolName.length > 0
					? cleanText(record.toolName, 64)
					: (this.lastTool?.name ?? "unknown");
			if (record.isError === true) {
				this.consecutiveErrors += 1;
				this.lastOutcome = "error";
				this.lastErrorTool = toolName;
				this.lastErrorFingerprint = errorFingerprint(toolName, record);
			} else {
				this.consecutiveErrors = 0;
				this.lastOutcome = "ok";
				this.lastErrorTool = undefined;
				this.lastErrorFingerprint = undefined;
			}
			this.schedule();
		}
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
			...(this.lastOutcome === undefined ? {} : { lastOutcome: this.lastOutcome }),
			...(this.consecutiveErrors > 0
				? {
						consecutiveErrors: this.consecutiveErrors,
						...(this.lastErrorTool === undefined
							? {}
							: { lastErrorTool: this.lastErrorTool }),
						...(this.lastErrorFingerprint === undefined
							? {}
							: { lastErrorFingerprint: this.lastErrorFingerprint }),
					}
				: {}),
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
