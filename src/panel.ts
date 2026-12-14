import { constants } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResultEnvelope, RunEvent } from "./artifacts/index.ts";
import type { Status } from "./core/constants.ts";
import { mapWithConcurrency } from "./core/concurrency.ts";
import { fingerprintFiles } from "./core/file-fingerprint.ts";
import {
	charWidth,
	clip,
	stripAnsi,
	visibleLength,
} from "./core/text-width.ts";
import { DURABLE_WORKER_TASK_FILE } from "./durable-worker-payload.ts";
import {
	listRecentRunLocators,
	listRunLocators,
	readRunLocator,
	locatorOlderThanPruneThreshold,
	removeRunLocator,
	type RunLocatorCache,
	type RunRefLocator,
} from "./orchestrate/run-ref.ts";
import {
	summarizeChildEvents,
	type RunChildSummary,
} from "./orchestrate/status.ts";
import { ATTEMPT_ACTIVITY_FILE } from "./runners/activity.ts";

const DEFAULT_RUNS_DIR = ".pi/agent/runs";
const LIVE_REFRESH_MS = 1_500;
const EVENT_TAIL_LINES = 5;
const STALE_RUN_AFTER_MS = 30_000;
/** Bytes read from task.md for a list row's one-line summary. */
const TASK_LINE_READ_BYTES = 4_096;
const TASK_LINE_MAX_CHARS = 300;
/** Bytes read for the detail view; `t`/`o`/`l` read up to FULL_VIEW_BYTES. */
const TASK_READ_BYTES = 64 * 1024;
const OUTPUT_PREVIEW_BYTES = 256 * 1024;
const STDERR_TAIL_BYTES = 64 * 1024;
const FULL_VIEW_BYTES = 2 * 1024 * 1024;
const DETAIL_TASK_LINES = 6;
const DETAIL_RESULT_LINES = 8;
/** The detail shows the last rows of stderr (one line can be huge). */
const DETAIL_STDERR_ROWS = 6;
/** A summary line keeps at most this many characters before clipping. */
const SUMMARY_MAX_CHARS = 400;
const ACTIVITY_READ_BYTES = 16 * 1024;
const PANEL_MIN_LINES = 12;
const PANEL_MAX_LINES = 30;
const PANEL_RESERVED_TUI_LINES = 8;
const DEFAULT_RECENT_TERMINAL_LIMIT = 20;
const ALL_SCOPE_RECENT_TERMINAL_LIMIT = 50;
const INDEX_LOAD_CONCURRENCY = 32;
const BACKGROUND_BACKOFF_FACTOR = 2;
/** Background loads bypass the file caches at least this often per scope. */
const CACHE_REVALIDATE_MS = 30_000;

type ScopeFilter = "session" | "cwd" | "all";
/** list → enter → detail; detail → i/t/o/l → info or a full text view. */
type PanelView = "list" | "detail" | "info" | TextViewKind;
type TextViewKind = "task" | "output" | "stderr";

const SCOPE_ORDER: ScopeFilter[] = ["session", "cwd", "all"];
const SCOPE_TITLES: Record<ScopeFilter, string> = {
	session: "this conversation",
	cwd: "this workspace",
	all: "all workspaces",
};
const SCOPE_TABS: Record<ScopeFilter, string> = {
	session: "conversation",
	cwd: "workspace",
	all: "all",
};

interface TaskUsage {
	tokens: number | null;
	cost: number | null;
}

interface TaskRow {
	attemptId: string;
	status: Status;
	backend: string;
	failureKind: string | null;
	startedAt: string;
	completedAt: string | null;
	durationMs: number | null;
	resultPath: string;
	logPath: string | null;
	/** Attempt directory (holds task.md and activity.json), when its result path is safe. */
	attemptDir: string | null;
	/** Output and stderr files, when their recorded paths are safe. */
	outputFile: string | null;
	stderrFile: string | null;
	workspace: string;
	worktreePath: string | null;
	modelLabel: string;
	usage: TaskUsage | null;
}

interface RunRow {
	key: string;
	runId: string;
	/** Requested agent name recorded in run.json, when known. */
	agent: string | null;
	sourceCwd: string;
	runsDir: string;
	status: Status;
	backend: string;
	updatedMs: number;
	startedAt: string;
	completedAt: string | null;
	dependency: string | null;
	/** First line of the task, for the list row. */
	taskLine: string | null;
	/** Requested model, thinking level, speed tier and persistence recorded in run.json. */
	model: string | null;
	thinking: string | null;
	speed: string | null;
	persistence: boolean;
	childSummary?: RunChildSummary;
	tasks: TaskRow[];
}

/** What the detail view shows for the selected run, read on demand. */
interface RunDetail {
	task: TextFile | null;
	taskFile: string | null;
	activity: { toolCalls: number; lastTool: string | null } | null;
	output: TextFile | null;
	stderr: TextFile | null;
	events: string[];
}

interface TextFile {
	lines: string[];
	/** The file was larger than the bytes read. */
	truncated: boolean;
	/** Size and mtime when read; an unchanged file is not read again. */
	stamp: string;
	/** File size in bytes. */
	size: number;
	/** Not text (NUL bytes or mostly undecodable); `lines` is empty. */
	binary: boolean;
}

interface PanelSnapshot {
	runs: RunRow[];
	totalRuns: number;
	hiddenRuns: number;
}

interface PanelTheme {
	// Method signatures are intentionally used so the host Theme (with a narrower
	// ThemeColor union) remains assignable under bivariant method checks.
	fg?(color: string, text: string): string;
	bg?(color: string, text: string): string;
	bold?(text: string): string;
}

interface PanelTui {
	requestRender?: () => void;
}

interface LoadOptions {
	cwd: string;
	scope: ScopeFilter;
	currentSessionId?: string;
	showMorePages: number;
	/** Per-panel caches for indexed (global) runs; omitted = always re-read. */
	cache?: PanelLoadCache;
	/** Ignore cache hits for this load (manual refresh). */
	fresh?: boolean;
}

/** A finished indexed run, reusable while its files are unchanged. */
interface CachedRunRow {
	fingerprint: string;
	resultPaths: string[];
	parentSessionId?: string;
	row: RunRow;
}

interface PanelLoadCache {
	locators: RunLocatorCache;
	runs: Map<string, CachedRunRow>;
	/** Test seam: finished runs served from the cache without re-reading. */
	runHits: number;
}

function isInsideOrEqual(parent: string, child: string): boolean {
	const childRelative = relative(parent, child);
	return (
		childRelative === "" ||
		(!childRelative.startsWith("..") && !isAbsolute(childRelative))
	);
}

function safeRelative(cwd: string, path: string): string {
	const rel = relative(cwd, path);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return path;
	return rel.split(sep).join("/");
}

function style(theme: PanelTheme, color: string, text: string): string {
	return theme.fg?.(color, text) ?? text;
}

function bold(theme: PanelTheme, text: string): string {
	return theme.bold?.(text) ?? text;
}

function pad(text: string, width: number): string {
	const visible = visibleLength(text);
	return visible >= width
		? clip(text, width)
		: text + " ".repeat(width - visible);
}

/** OSC (titles, hyperlinks) and DCS/APC/PM/SOS strings, with their payload. */
const ESCAPE_STRING_PATTERN =
	/\u001b[\]P_^X][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
/** Two-character and nF escapes left after CSI removal (ESC 7, ESC (B, …). */
const SHORT_ESCAPE_PATTERN = /\u001b[ -/]*[0-~]/g;

/** Keep what a terminal shows for a line rewritten with \r (progress bars). */
function lastCarriageSegment(line: string): string {
	if (!line.includes("\r")) return line;
	const segments = line.split("\r").filter((segment) => segment.length > 0);
	return segments.at(-1) ?? "";
}

function sanitizeRunText(text: string, currentSessionId?: string): string {
	let sanitized = stripAnsi(text.replace(ESCAPE_STRING_PATTERN, ""))
		.replace(SHORT_ESCAPE_PATTERN, "")
		.replace(/[\u2028\u2029]/g, "\n")
		.split("\n")
		.map(lastCarriageSegment)
		.join("\n")
		// C0/C1 controls, BOM, and bidi controls that could reorder what is shown.
		.replace(
			/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufeff\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
			"",
		)
		// The host measures a tab as three columns but the terminal draws up to 8.
		.replace(/\t/g, "  ");
	if (currentSessionId && currentSessionId.length > 0)
		sanitized = sanitized.split(currentSessionId).join("[session]");
	return sanitized;
}

/** One terminal line of untrusted text. */
function oneLine(text: string, currentSessionId?: string): string {
	return sanitizeRunText(text, currentSessionId).replace(/\n/g, " ");
}

function nowMs(): number {
	const raw = process.env.PI_SUBAGENT_PANEL_NOW_MS;
	if (raw !== undefined && raw.length > 0) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed)) return parsed;
	}
	return Date.now();
}

function fmtAge(ms: number, now = nowMs()): string {
	const delta = Math.max(0, now - ms);
	if (delta < 1_000) return "now";
	if (delta < 60_000) return `${Math.floor(delta / 1_000)}s ago`;
	if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
	if (delta < 172_800_000) return `${Math.floor(delta / 3_600_000)}h ago`;
	return `${Math.floor(delta / 86_400_000)}d ago`;
}

function fmtElapsed(startedAt: string, completedAt: string | null): string {
	const start = Date.parse(startedAt);
	const end = completedAt === null ? nowMs() : Date.parse(completedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return "—";
	const seconds = Math.max(0, Math.floor((end - start) / 1_000));
	const hours = Math.floor(seconds / 3_600);
	const mins = Math.floor((seconds % 3_600) / 60);
	const secs = seconds % 60;
	const clock = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
	return hours > 0 ? `${hours}:${clock}` : clock;
}

function aggregateRunStatus(attempts: TaskRow[]): Status {
	return attempts.at(-1)?.status ?? "pending";
}

function aggregateLegacyRunStatus(attempts: TaskRow[]): Status {
	if (attempts.some((attempt) => attempt.status === "running"))
		return "running";
	if (attempts.some((attempt) => attempt.status === "pending"))
		return "pending";
	if (attempts.some((attempt) => attempt.status === "failed")) return "failed";
	if (attempts.some((attempt) => attempt.status === "cancelled"))
		return "cancelled";
	return attempts.length === 0 ? "pending" : "completed";
}

export function isEscapeKey(data: string): boolean {
	return (
		data === "\u001b" ||
		data === "escape" ||
		data === "esc" ||
		data === "Esc" ||
		data === "ctrl+[" ||
		data.startsWith("escape") ||
		data.startsWith("esc") ||
		/^\u001b\[27(?:;\d+)?(?::\d+)?u$/.test(data)
	);
}

export function isEnterKey(data: string): boolean {
	return (
		data === "\r" ||
		data === "\n" ||
		data === "enter" ||
		data === "return" ||
		data === "\u001b[13u"
	);
}

function isTabKey(data: string): boolean {
	return data === "\t" || data === "tab" || data === "\u001b[9u";
}

/**
 * Pi keeps PageUp/PageDown for its own scrolling (a custom component never
 * receives them), so Space/b and Ctrl+D/Ctrl+U page too.
 */
function isPageKey(data: string, direction: "up" | "down"): boolean {
	if (direction === "up")
		return ["b", "\u0015", "pageup", "pgup", "\u001b[5~"].includes(data);
	return [" ", "\u0004", "pagedown", "pgdown", "\u001b[6~"].includes(data);
}

function isEdgeKey(data: string, edge: "top" | "bottom"): boolean {
	if (edge === "top")
		return ["g", "home", "\u001b[1~", "\u001b[H", "\u001bOH"].includes(data);
	return ["G", "end", "\u001b[4~", "\u001b[F", "\u001bOF"].includes(data);
}

export function isArrowKey(
	data: string,
	direction: "up" | "down" | "left" | "right",
): boolean {
	if (data === direction) return true;
	const legacy: Record<typeof direction, string[]> = {
		up: ["\u001b[A", "\u001bOA", "\u001b[a"],
		down: ["\u001b[B", "\u001bOB", "\u001b[b"],
		left: ["\u001b[D", "\u001bOD", "\u001b[d"],
		right: ["\u001b[C", "\u001bOC", "\u001b[c"],
	};
	if (legacy[direction].includes(data)) return true;
	const suffix: Record<typeof direction, string> = {
		up: "A",
		down: "B",
		right: "C",
		left: "D",
	};
	return new RegExp(`^\\u001b\\[1;\\d+(?::\\d+)?${suffix[direction]}$`).test(
		data,
	);
}

function statusLabel(status: Status): string {
	if (status === "completed") return "done";
	return status;
}

function childFailureCount(summary: RunChildSummary | undefined): number {
	return (summary?.failed ?? 0) + (summary?.cancelled ?? 0);
}

function runHasFailure(run: Pick<RunRow, "status" | "childSummary">): boolean {
	return (
		run.status === "failed" ||
		run.status === "cancelled" ||
		childFailureCount(run.childSummary) > 0
	);
}

function runStatusDetail(run: Pick<RunRow, "status" | "childSummary">): string {
	const failures = childFailureCount(run.childSummary);
	return failures > 0
		? `${statusLabel(run.status)} (child failures: ${failures})`
		: statusLabel(run.status);
}

function isActive(status: Status): boolean {
	return status === "pending" || status === "running";
}

function pidAlive(pid: number | undefined): boolean {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (
			error !== null &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "EPERM"
		);
	}
}

function timestampFresh(
	value: string | undefined,
	staleAfterMs = STALE_RUN_AFTER_MS,
): boolean {
	if (value === undefined) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && nowMs() - time <= staleAfterMs;
}

function runKey(cwd: string, runsDir: string, runId: string): string {
	return `${cwd}\u0000${runsDir}\u0000${runId}`;
}

async function readJson(path: string): Promise<unknown | null> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return null;
	}
}

function isResultEnvelope(value: unknown): value is ResultEnvelope {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { runId?: unknown }).runId === "string" &&
		(typeof (value as { attemptId?: unknown }).attemptId === "string" ||
			typeof (value as { taskId?: unknown }).taskId === "string")
	);
}

interface RegistryTaskRecord {
	attemptId?: string;
	taskId?: string;
	status: Status;
	backend?: string;
	failureKind?: string | null;
	startedAt?: string;
	completedAt?: string | null;
	updatedAt?: string;
	heartbeatAt?: string;
	artifactCwd?: string;
	resultPath?: string;
	outputPath?: string;
	stdoutPath?: string;
	stderrPath?: string;
	process?: { pid?: number; workerPid?: number };
	workspace?: { cwd?: string; worktreePath?: string | null };
}

interface RegistryRunRecord {
	runId: string;
	agent?: string;
	model?: string;
	thinking?: string;
	speed?: string;
	persistence?: boolean;
	mode?: string;
	status: Status;
	backend?: string;
	dependency?: string | null;
	parentSessionId?: string;
	startedAt: string;
	updatedAt: string;
	completedAt: string | null;
	attempts?: RegistryTaskRecord[];
	tasks?: RegistryTaskRecord[];
}

function isRegistryRunRecord(value: unknown): value is RegistryRunRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { runId?: unknown }).runId === "string" &&
		typeof (value as { startedAt?: unknown }).startedAt === "string" &&
		typeof (value as { updatedAt?: unknown }).updatedAt === "string" &&
		(Array.isArray((value as { attempts?: unknown }).attempts) ||
			Array.isArray((value as { tasks?: unknown }).tasks))
	);
}

function parseRunEvents(text: string): RunEvent[] {
	return text
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => {
			try {
				return JSON.parse(line) as RunEvent;
			} catch {
				return null;
			}
		})
		.filter((event): event is RunEvent => event !== null);
}

/** A recorded artifact path resolved inside `cwd`, or null when it could escape it. */
function safeArtifactFile(
	cwd: string,
	path: string | undefined,
): string | null {
	if (path === undefined || isAbsolute(path) || path.split("/").includes(".."))
		return null;
	const absolute = resolve(cwd, path.split("/").join(sep));
	return isInsideOrEqual(resolve(cwd), absolute) ? absolute : null;
}

function resultFiles(
	cwd: string,
	result: ResultEnvelope,
): Pick<TaskRow, "logPath" | "outputFile" | "stderrFile"> {
	const output =
		result.artifacts.find((candidate) => candidate.type === "output") ??
		result.artifacts.find((candidate) => candidate.type === "stdout");
	const stderr = result.artifacts.find(
		(candidate) => candidate.type === "stderr",
	);
	return {
		logPath: (output ?? stderr)?.path ?? null,
		outputFile: safeArtifactFile(cwd, output?.path),
		stderrFile: safeArtifactFile(cwd, stderr?.path),
	};
}

function modelLabel(result: ResultEnvelope): string {
	return typeof result.metadata?.model === "string"
		? result.metadata.model
		: "";
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function resultUsage(result: ResultEnvelope): TaskUsage | null {
	const usage = (result.metadata as { usage?: unknown } | undefined)?.usage;
	if (typeof usage !== "object" || usage === null) return null;
	const record = usage as { totalTokens?: unknown; cost?: unknown };
	const tokens = finiteNumber(record.totalTokens);
	const cost =
		typeof record.cost === "object" && record.cost !== null
			? finiteNumber((record.cost as { total?: unknown }).total)
			: null;
	return tokens === null && cost === null ? null : { tokens, cost };
}

async function readTask(
	cwd: string,
	resultPath: string,
	mtimeMs: number,
	options: { staleOverride?: boolean } = {},
): Promise<TaskRow | null> {
	const parsed = await readJson(resultPath);
	if (!isResultEnvelope(parsed)) return null;
	const stale =
		isActive(parsed.status) &&
		(options.staleOverride ?? nowMs() - mtimeMs > STALE_RUN_AFTER_MS);
	return {
		attemptId: parsed.attemptId ?? parsed.taskId ?? "unknown",
		status: stale ? "failed" : parsed.status,
		backend: parsed.backend,
		failureKind: stale ? "stale" : parsed.failureKind,
		startedAt: parsed.startedAt,
		completedAt: stale ? new Date(mtimeMs).toISOString() : parsed.completedAt,
		durationMs: parsed.durationMs,
		resultPath: safeRelative(cwd, resultPath),
		...resultFiles(cwd, parsed),
		attemptDir: dirname(resultPath),
		workspace: parsed.workspace.cwd,
		worktreePath: parsed.workspace.worktreePath,
		modelLabel: modelLabel(parsed),
		usage: resultUsage(parsed),
	};
}

function registryTaskStale(task: RegistryTaskRecord): boolean {
	if (!isActive(task.status)) return false;
	if (pidAlive(task.process?.pid) || pidAlive(task.process?.workerPid))
		return false;
	if (timestampFresh(task.heartbeatAt) || timestampFresh(task.updatedAt))
		return false;
	return true;
}

/** The result.json a registry attempt points at, when it is safely inside its artifact cwd. */
function registryResultPath(task: RegistryTaskRecord): string | undefined {
	if (task.artifactCwd === undefined) return undefined;
	return safeArtifactFile(task.artifactCwd, task.resultPath) ?? undefined;
}

async function readTaskFromRegistry(
	cwd: string,
	task: RegistryTaskRecord,
): Promise<TaskRow> {
	const registryStale = registryTaskStale(task);
	const absolute = registryResultPath(task);
	if (task.artifactCwd !== undefined && absolute !== undefined) {
		const statInfo = await stat(absolute).catch(() => null);
		if (statInfo !== null) {
			const parsed = await readTask(
				task.artifactCwd,
				absolute,
				statInfo.mtimeMs,
				isActive(task.status) ? { staleOverride: registryStale } : undefined,
			);
			if (parsed !== null) return parsed;
		}
	}
	const stale = registryStale;
	const outputPath = task.outputPath ?? task.stdoutPath;
	const fileIn = (path: string | undefined): string | null =>
		task.artifactCwd === undefined
			? null
			: safeArtifactFile(task.artifactCwd, path);
	return {
		attemptId: task.attemptId ?? task.taskId ?? "unknown",
		status: stale ? "failed" : task.status,
		backend: task.backend ?? "unknown",
		failureKind: stale ? "stale" : (task.failureKind ?? null),
		startedAt:
			task.startedAt ?? task.updatedAt ?? new Date(nowMs()).toISOString(),
		completedAt:
			task.completedAt ??
			(stale
				? (task.updatedAt ??
					task.heartbeatAt ??
					new Date(nowMs()).toISOString())
				: null),
		durationMs: null,
		resultPath: task.resultPath ?? "—",
		logPath: outputPath ?? task.stderrPath ?? null,
		attemptDir: absolute === undefined ? null : dirname(absolute),
		outputFile: fileIn(outputPath),
		stderrFile: fileIn(task.stderrPath),
		workspace: task.workspace?.cwd ?? cwd,
		worktreePath: task.workspace?.worktreePath ?? null,
		modelLabel: "",
		usage: null,
	};
}

/** Text a panel line may show: no ANSI, control characters, tabs or session id. */
function displayLines(text: string, currentSessionId?: string): string[] {
	return sanitizeRunText(text, currentSessionId).split("\n");
}

function fileStamp(info: { size: number; mtimeMs: number }): string {
	return `${info.size}:${info.mtimeMs}`;
}

/**
 * Read at most `maxBytes` from the start or end of a regular file; null when
 * unreadable. Symlinks are refused and a FIFO cannot block the panel.
 */
async function readFileBytes(
	path: string,
	maxBytes: number,
	from: "head" | "tail",
): Promise<{
	text: string;
	truncated: boolean;
	stamp: string;
	size: number;
} | null> {
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch(() => null);
	if (handle === null) return null;
	try {
		const info = await handle.stat();
		if (!info.isFile()) return null;
		const { size } = info;
		const length = Math.min(size, maxBytes);
		const position = from === "tail" ? size - length : 0;
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, position);
		// A cut multi-byte character decodes to U+FFFD at the cut edge.
		const text = buffer
			.subarray(0, bytesRead)
			.toString("utf8")
			.replace(from === "tail" ? /^\uFFFD+/ : /\uFFFD+$/, "");
		return { text, truncated: size > length, stamp: fileStamp(info), size };
	} catch {
		return null;
	} finally {
		await handle.close().catch(() => undefined);
	}
}

/** More than 5% NUL bytes or characters that did not decode as UTF-8. */
function looksBinary(text: string): boolean {
	let suspicious = 0;
	for (const ch of text) if (ch === "\ufffd" || ch === "\u0000") suspicious += 1;
	return suspicious > Math.max(8, text.length * 0.05);
}

function fmtBytes(bytes: number): string {
	if (bytes < 1_024) return `${bytes} B`;
	if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} KB`;
	return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

async function readTextFile(
	path: string | null,
	maxBytes: number,
	from: "head" | "tail",
	currentSessionId?: string,
): Promise<TextFile | null> {
	if (path === null) return null;
	const read = await readFileBytes(path, maxBytes, from);
	if (read === null) return null;
	const file = {
		truncated: read.truncated,
		stamp: read.stamp,
		size: read.size,
	};
	if (looksBinary(read.text)) return { ...file, lines: [], binary: true };
	const lines = displayLines(read.text, currentSessionId).map((line) =>
		line.trimEnd(),
	);
	// A tail read starts mid-line; drop the partial first line.
	if (from === "tail" && read.truncated) lines.shift();
	while (lines.length > 0 && lines[0] === "") lines.shift();
	while (lines.length > 0 && lines.at(-1) === "") lines.pop();
	return { ...file, lines, binary: false };
}

/** The task file of the latest attempt that kept one. */
async function findTaskFile(tasks: readonly TaskRow[]): Promise<string | null> {
	for (const task of [...tasks].reverse()) {
		if (task.attemptDir === null) continue;
		const path = join(task.attemptDir, DURABLE_WORKER_TASK_FILE);
		if ((await stat(path).catch(() => null))?.isFile()) return path;
	}
	return null;
}

async function readTaskLine(
	tasks: readonly TaskRow[],
	currentSessionId?: string,
): Promise<string | null> {
	const path = await findTaskFile(tasks);
	if (path === null) return null;
	const read = await readFileBytes(path, TASK_LINE_READ_BYTES, "head");
	if (read === null) return null;
	const line = displayLines(read.text, currentSessionId)
		.map((candidate) =>
			candidate
				.replace(/^\s*#+\s*/, "")
				.replace(/\s+/g, " ")
				.trim(),
		)
		// Code fences and horizontal rules say nothing about the task.
		.find(
			(candidate) =>
				candidate.length > 0 &&
				!/^(?:`{3,}|~{3,})\S*$/.test(candidate) &&
				!/^([-*_=])(?:\s*\1){2,}$/.test(candidate),
		);
	if (line === undefined) return null;
	return line.length <= TASK_LINE_MAX_CHARS
		? line
		: `${Array.from(line.slice(0, TASK_LINE_MAX_CHARS)).slice(0, TASK_LINE_MAX_CHARS - 1).join("")}…`;
}

/** A display-only run.json field. */
function optionalString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? oneLine(value) : null;
}

async function readRunFromRegistry(
	cwd: string,
	runsDir: string,
	runDir: string,
	registry: RegistryRunRecord,
	currentSessionId?: string,
): Promise<RunRow | null> {
	const eventsText = await readFile(join(runDir, "events.jsonl"), "utf8").catch(
		() => "",
	);
	const childSummary = summarizeChildEvents(parseRunEvents(eventsText));
	const records = registry.attempts ?? registry.tasks ?? [];
	const recordedActive = records.some((record) => isActive(record.status));
	const tasks = await Promise.all(
		records.map((task) => readTaskFromRegistry(cwd, task)),
	);
	tasks.sort((a, b) =>
		a.attemptId.localeCompare(b.attemptId, undefined, { numeric: true }),
	);
	const registryStatus = registry.status ?? aggregateRunStatus(tasks);
	// run.json keeps saying "running" when its worker died (or finished)
	// without finalizing the run. Attempts recorded as active were already
	// checked against their process, heartbeat, and result file; when none of
	// them is still active, neither is the run.
	const settled =
		isActive(registryStatus) &&
		recordedActive &&
		tasks.length > 0 &&
		!tasks.some((task) => isActive(task.status));
	return {
		key: runKey(cwd, runsDir, registry.runId),
		runId: registry.runId,
		agent: optionalString(registry.agent),
		sourceCwd: cwd,
		runsDir,
		status: settled ? aggregateRunStatus(tasks) : registryStatus,
		backend:
			registry.backend ??
			tasks.at(-1)?.backend ??
			tasks[0]?.backend ??
			"unknown",
		updatedMs: Number.isFinite(Date.parse(registry.updatedAt))
			? Date.parse(registry.updatedAt)
			: nowMs(),
		startedAt: registry.startedAt,
		completedAt:
			settled && registry.completedAt === null
				? (tasks
						.map((task) => task.completedAt)
						.filter((value): value is string => value !== null)
						.sort()
						.at(-1) ?? null)
				: registry.completedAt,
		dependency: registry.dependency ?? null,
		taskLine: await readTaskLine(tasks, currentSessionId),
		model: optionalString(registry.model),
		thinking: optionalString(registry.thinking),
		speed: optionalString(registry.speed),
		persistence: registry.persistence === true,
		...(childSummary === undefined ? {} : { childSummary }),
		tasks,
	};
}

async function loadRunsFromCwd(
	cwd: string,
	options: Pick<LoadOptions, "currentSessionId"> & { sessionOnly?: string },
): Promise<RunRow[]> {
	const runsDir = resolve(cwd, DEFAULT_RUNS_DIR);
	if (!isInsideOrEqual(cwd, runsDir)) return [];
	const runEntries = await readdir(runsDir, { withFileTypes: true }).catch(
		() => [],
	);
	const runs: RunRow[] = [];

	for (const runEntry of runEntries) {
		// Hidden entries such as the `.locks` directory are not runs.
		if (!runEntry.isDirectory() || runEntry.name.startsWith(".")) continue;
		const runDir = join(runsDir, runEntry.name);
		const registry = await readJson(join(runDir, "run.json"));
		if (isRegistryRunRecord(registry)) {
			if (
				options.sessionOnly !== undefined &&
				registry.parentSessionId !== options.sessionOnly
			)
				continue;
			const row = await readRunFromRegistry(
				cwd,
				DEFAULT_RUNS_DIR,
				runDir,
				registry,
				options.currentSessionId,
			).catch(() => null);
			if (row !== null) runs.push(row);
			continue;
		}

		if (options.sessionOnly !== undefined) continue;

		const taskEntries = await readdir(runDir, { withFileTypes: true }).catch(
			() => [],
		);
		const attemptEntries = await readdir(join(runDir, "attempts"), {
			withFileTypes: true,
		}).catch(() => []);
		const candidates = [
			...attemptEntries
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(runDir, "attempts", entry.name, "result.json")),
			...taskEntries
				.filter((entry) => entry.isDirectory() && entry.name !== "attempts")
				.map((entry) => join(runDir, entry.name, "result.json")),
		];
		const eventsText = await readFile(
			join(runDir, "events.jsonl"),
			"utf8",
		).catch(() => "");
		const childSummary = summarizeChildEvents(parseRunEvents(eventsText));
		const tasks: TaskRow[] = [];
		let updatedMs = 0;
		for (const resultPath of candidates) {
			const resultStat = await stat(resultPath).catch(() => null);
			if (resultStat === null) continue;
			updatedMs = Math.max(updatedMs, resultStat.mtimeMs);
			const task = await readTask(cwd, resultPath, resultStat.mtimeMs);
			if (task !== null) tasks.push(task);
		}
		if (tasks.length === 0) continue;
		tasks.sort((a, b) =>
			a.attemptId.localeCompare(b.attemptId, undefined, { numeric: true }),
		);
		const status = aggregateLegacyRunStatus(tasks);
		runs.push({
			key: runKey(cwd, DEFAULT_RUNS_DIR, runEntry.name),
			runId: runEntry.name,
			agent: null,
			sourceCwd: cwd,
			runsDir: DEFAULT_RUNS_DIR,
			status,
			backend: tasks[0]?.backend ?? "unknown",
			updatedMs,
			startedAt:
				tasks.map((task) => task.startedAt).sort()[0] ??
				new Date(updatedMs).toISOString(),
			completedAt: tasks.every((task) => task.completedAt !== null)
				? (tasks
						.map((task) => task.completedAt)
						.sort()
						.at(-1) ?? null)
				: null,
			dependency: null,
			taskLine: await readTaskLine(tasks, options.currentSessionId),
			model: null,
			thinking: null,
			speed: null,
			persistence: false,
			...(childSummary === undefined ? {} : { childSummary }),
			tasks,
		});
	}
	return runs;
}

/**
 * Files a registry-backed row is built from: run.json, events.jsonl, and
 * every attempt's result.json (task.md never changes once written).
 */
async function runFilesFingerprint(
	runDir: string,
	resultPaths: readonly string[],
): Promise<string> {
	return await fingerprintFiles([
		join(runDir, "run.json"),
		join(runDir, "events.jsonl"),
		...resultPaths,
	]);
}

/**
 * Only settled runs are cached: active rows depend on the clock (staleness),
 * and so does a run whose run.json still says active but whose attempts were
 * found dead.
 */
function isCacheableRun(row: RunRow, registry: RegistryRunRecord): boolean {
	return (
		!isActive(registry.status) &&
		!isActive(row.status) &&
		row.tasks.every((task) => !isActive(task.status)) &&
		Number.isFinite(Date.parse(registry.updatedAt))
	);
}

async function loadRunFromLocator(
	locator: RunRefLocator,
	options: Pick<LoadOptions, "scope" | "currentSessionId" | "cache" | "fresh">,
): Promise<{
	row: RunRow | null;
	stale: boolean;
	invalid: boolean;
	pruned: boolean;
}> {
	try {
		const cwd = resolve(locator.cwd);
		const runsDir = locator.runsDir ?? DEFAULT_RUNS_DIR;
		const absoluteRunsDir = resolve(cwd, runsDir);
		if (!isInsideOrEqual(cwd, absoluteRunsDir))
			return { row: null, stale: false, invalid: true, pruned: false };
		const runDir = join(absoluteRunsDir, locator.runId);
		const cacheKey = runKey(cwd, runsDir, locator.runId);
		const runDirStat = await stat(runDir).catch(() => null);
		if (runDirStat === null || !runDirStat.isDirectory()) {
			options.cache?.runs.delete(cacheKey);
			// A locator that records a kept session is the only index to that
			// session; leave it for the locator sweep, which also cleans the session.
			if (
				locator.session?.directory === undefined &&
				locatorOlderThanPruneThreshold(locator) &&
				(await removeRunLocator(locator.runId, { cleanupSession: false }))
			) {
				return { row: null, stale: false, invalid: false, pruned: true };
			}
			return { row: null, stale: true, invalid: false, pruned: false };
		}
		const outsideSession = (parentSessionId: string | undefined): boolean =>
			options.scope === "session" &&
			(options.currentSessionId === undefined ||
				parentSessionId !== options.currentSessionId);
		const cached = options.fresh
			? undefined
			: options.cache?.runs.get(cacheKey);
		if (
			cached !== undefined &&
			(await runFilesFingerprint(runDir, cached.resultPaths)) ===
				cached.fingerprint
		) {
			if (outsideSession(cached.parentSessionId))
				return { row: null, stale: false, invalid: false, pruned: false };
			if (options.cache !== undefined) options.cache.runHits += 1;
			return { row: cached.row, stale: false, invalid: false, pruned: false };
		}
		// Fingerprint run.json/events.jsonl before reading them: a write racing
		// the read then leaves a stale fingerprint, so the next load re-reads.
		const headFingerprint =
			options.cache === undefined
				? undefined
				: await runFilesFingerprint(runDir, []);
		const registry = await readJson(join(runDir, "run.json"));
		if (!isRegistryRunRecord(registry)) {
			options.cache?.runs.delete(cacheKey);
			return { row: null, stale: false, invalid: true, pruned: false };
		}
		if (outsideSession(registry.parentSessionId))
			return { row: null, stale: false, invalid: false, pruned: false };
		const resultPaths = (registry.attempts ?? registry.tasks ?? [])
			.map(registryResultPath)
			.filter((path): path is string => path !== undefined);
		const resultFingerprint =
			options.cache === undefined
				? undefined
				: await fingerprintFiles(resultPaths);
		const row = await readRunFromRegistry(
			cwd,
			runsDir,
			runDir,
			registry,
			options.currentSessionId,
		);
		if (options.cache !== undefined) {
			if (
				row !== null &&
				headFingerprint !== undefined &&
				resultFingerprint !== undefined &&
				isCacheableRun(row, registry)
			) {
				options.cache.runs.set(cacheKey, {
					fingerprint: [headFingerprint, resultFingerprint]
						.filter((part) => part.length > 0)
						.join(","),
					resultPaths,
					...(registry.parentSessionId === undefined
						? {}
						: { parentSessionId: registry.parentSessionId }),
					row,
				});
			} else options.cache.runs.delete(cacheKey);
		}
		return { row, stale: row === null, invalid: false, pruned: false };
	} catch {
		return { row: null, stale: false, invalid: true, pruned: false };
	}
}

function recentTerminalLimit(
	scope: ScopeFilter,
	showMorePages: number,
): number {
	const base =
		scope === "all"
			? ALL_SCOPE_RECENT_TERMINAL_LIMIT
			: DEFAULT_RECENT_TERMINAL_LIMIT;
	return base * Math.max(1, showMorePages + 1);
}

function compareRecentRuns(a: RunRow, b: RunRow): number {
	return b.updatedMs - a.updatedMs || a.key.localeCompare(b.key);
}

function takeRecentRuns(runs: RunRow[], limit: number): RunRow[] {
	if (runs.length <= limit) return runs;
	const visibleKeys = new Set(
		runs
			.toSorted(compareRecentRuns)
			.slice(0, limit)
			.map((run) => run.key),
	);
	return runs.filter((run) => visibleKeys.has(run.key));
}

/** Every active run plus the most recent finished ones. */
function limitRunsForPanel(
	runs: RunRow[],
	options: Pick<LoadOptions, "scope" | "showMorePages">,
): { runs: RunRow[]; hiddenRuns: number } {
	const limit = recentTerminalLimit(options.scope, options.showMorePages);
	const active = runs.filter((run) => isActive(run.status));
	const terminal = runs.filter((run) => !isActive(run.status));
	const limitedTerminal = takeRecentRuns(terminal, limit);
	return {
		runs: [...active, ...limitedTerminal],
		hiddenRuns: Math.max(0, terminal.length - limitedTerminal.length),
	};
}

/** Every run of one scope, before paging. */
interface LoadedScope {
	runs: RunRow[];
}

async function loadScope(
	options: Pick<
		LoadOptions,
		"cwd" | "scope" | "currentSessionId" | "cache" | "fresh"
	>,
): Promise<LoadedScope> {
	const effectiveScope =
		options.scope === "session" && options.currentSessionId === undefined
			? "cwd"
			: options.scope;
	const loaded = await loadRunsForScope({
		...options,
		scope: effectiveScope,
		showMorePages: 0,
	});
	const unique = new Map<string, RunRow>();
	for (const run of loaded) unique.set(run.key, run);
	const runs = [...unique.values()].sort(compareListedRuns);
	return { runs };
}

/**
 * Running runs first, newest start first (heartbeats must not reorder them),
 * then finished runs, most recently updated first.
 */
function compareListedRuns(a: RunRow, b: RunRow): number {
	const activeA = isActive(a.status);
	const activeB = isActive(b.status);
	if (activeA !== activeB) return activeA ? -1 : 1;
	const timeA = activeA ? Date.parse(a.startedAt) || 0 : a.updatedMs;
	const timeB = activeB ? Date.parse(b.startedAt) || 0 : b.updatedMs;
	return timeB - timeA || a.key.localeCompare(b.key);
}

/** Apply paging to an already loaded scope (no I/O). */
function projectSnapshot(
	loaded: LoadedScope,
	options: Pick<LoadOptions, "scope" | "showMorePages">,
): PanelSnapshot {
	const limited = limitRunsForPanel(loaded.runs, options);
	return {
		runs: limited.runs,
		totalRuns: loaded.runs.length,
		hiddenRuns: limited.hiddenRuns,
	};
}

async function loadRunsForScope(options: LoadOptions): Promise<RunRow[]> {
	if (options.scope === "cwd") {
		// Indexed runs recorded for this workspace include runs kept under a
		// custom runsDir (e.g. `.pi/agent/runs/<batch>/<task>/`), which the
		// direct scan below cannot find.
		const indexed = await loadRunsFromIndex(options);
		const local = await loadRunsFromCwd(options.cwd, options);
		return [...indexed, ...local];
	}
	if (options.scope === "session") {
		const indexed = await loadRunsFromIndex(options);
		if (options.currentSessionId === undefined) return indexed;
		const local = await loadRunsFromCwd(options.cwd, {
			currentSessionId: options.currentSessionId,
			sessionOnly: options.currentSessionId,
		});
		return [...indexed, ...local];
	}
	const indexed = await loadRunsFromIndex(options);
	const local = await loadRunsFromCwd(options.cwd, options);
	return [...indexed, ...local];
}

/** A workspace path and its symlink-resolved form; locators may record either. */
async function workspaceKeys(cwd: string): Promise<Set<string>> {
	const resolved = resolve(cwd);
	const real = await realpath(resolved).catch(() => resolved);
	return new Set([resolved, real]);
}

async function loadRunsFromIndex(options: LoadOptions): Promise<RunRow[]> {
	const listed = await listRunLocators({
		...(options.cache === undefined ? {} : { cache: options.cache.locators }),
		...(options.fresh === true ? { fresh: true } : {}),
	});
	const cwdKeys =
		options.scope === "cwd" ? await workspaceKeys(options.cwd) : undefined;
	const locators = listed.locators.filter((locator) => {
		if (options.scope === "session" && options.currentSessionId !== undefined)
			return locator.parentSessionId === options.currentSessionId;
		if (cwdKeys !== undefined) return cwdKeys.has(locator.cwd);
		return true;
	});
	// Each locator costs several small reads; loading them one by one made the
	// `all` scope take seconds per refresh. Missing and unreadable runs are
	// left out (old missing ones are pruned from the index while loading).
	const results = await mapWithConcurrency(
		locators,
		INDEX_LOAD_CONCURRENCY,
		(locator) => loadRunFromLocator(locator, options),
	);
	return results
		.map((loaded) => loaded.row)
		.filter((row): row is RunRow => row !== null);
}

function splitLine(left: string, right: string, width: number): string {
	if (visibleLength(right) === 0) return clip(left, width);
	const gap = width - visibleLength(left) - visibleLength(right);
	if (gap <= 1) return clip(`${left} ${right}`, width);
	return `${left}${" ".repeat(gap)}${right}`;
}

function border(width: number): string {
	return "─".repeat(Math.max(1, width));
}

function panelLineBudget(): number {
	const rows = process.stdout.rows;
	if (typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0)
		return PANEL_MAX_LINES;
	return Math.max(
		PANEL_MIN_LINES,
		Math.min(PANEL_MAX_LINES, rows - PANEL_RESERVED_TUI_LINES),
	);
}

function currentSessionIdFromCtx(ctx: unknown): string | undefined {
	const raw = ctx as unknown as {
		sessionManager?: { getSessionId?: () => unknown };
	};
	try {
		const id = raw.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

interface RefreshRequest {
	preserveSelection: boolean;
	fresh: boolean;
}

function emptySnapshot(): PanelSnapshot {
	return { runs: [], totalRuns: 0, hiddenRuns: 0 };
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function failureText(kind: string | null, status: Status): string {
	switch (kind) {
		case "timeout":
			return "timed out";
		case "stale":
			return "stopped responding";
		case "abort":
		case "cancelled":
		case "user_cancelled":
			return "cancelled";
		case "model":
		case "model_error":
		case "provider_error":
			return "model error";
		case "spawn":
			return "could not start";
		case "exit":
			return "exited with an error";
		case "validation":
			return "invalid request";
		case "output_schema_error":
			return "output did not match the schema";
		case null:
			return status === "cancelled" ? "cancelled" : "failed";
		default:
			return `${oneLine(kind).replace(/_/g, " ")} error`;
	}
}

function runStatusWord(status: Status): string {
	if (status === "pending") return "waiting";
	return statusLabel(status);
}

function runIcon(run: RunRow): { icon: string; color: string } {
	if (run.status === "running") return { icon: "●", color: "warning" };
	if (run.status === "pending") return { icon: "○", color: "warning" };
	if (run.status === "completed")
		return childFailureCount(run.childSummary) > 0
			? { icon: "!", color: "error" }
			: { icon: "✓", color: "success" };
	return { icon: "✗", color: "error" };
}

/** `provider/name:level` → name and the thinking level suffix, if any. */
function splitModel(model: string): { name: string; thinking: string | null } {
	const name = model.slice(model.lastIndexOf("/") + 1);
	const colon = name.lastIndexOf(":");
	return colon > 0
		? { name: name.slice(0, colon), thinking: name.slice(colon + 1) || null }
		: { name, thinking: null };
}

function fmtTokens(tokens: number): string {
	if (tokens < 1_000) return `${tokens} tokens`;
	if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k tokens`;
	if (tokens < 1_000_000_000)
		return `${(tokens / 1_000_000).toFixed(1)}M tokens`;
	return `${(tokens / 1_000_000_000).toFixed(1)}B tokens`;
}

function fmtCost(cost: number): string {
	return cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`;
}

function homeRelative(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	return path.startsWith(`${home}${sep}`)
		? `~${path.slice(home.length)}`
		: path;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

function localTime(iso: string | null, withDate = true): string {
	if (iso === null) return "—";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "—";
	const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
	return withDate
		? `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`
		: time;
}

/** Word-wrap plain text to a display width (wide characters count twice). */
function wrapText(text: string, width: number): string[] {
	const limit = Math.max(1, width);
	const lines: string[] = [];
	let line = "";
	let lineWidth = 0;
	/** Index in `line` just after its last space, a preferred break point. */
	let breakAt = -1;
	for (const ch of text) {
		const chWidth = charWidth(ch.codePointAt(0) ?? 0);
		if (lineWidth + chWidth > limit && line.length > 0) {
			if (breakAt > 0 && ch !== " ") {
				lines.push(line.slice(0, breakAt).trimEnd());
				line = line.slice(breakAt);
				lineWidth = visibleLength(line);
			}
			if (lineWidth + chWidth > limit) {
				lines.push(line.trimEnd());
				line = "";
				lineWidth = 0;
			}
			breakAt = -1;
			if (ch === " " && line.length === 0) continue;
		}
		line += ch;
		lineWidth += chWidth;
		if (ch === " ") breakAt = line.length;
	}
	lines.push(line.trimEnd());
	return lines;
}

async function readActivity(
	attemptDir: string | null,
	currentSessionId?: string,
): Promise<RunDetail["activity"]> {
	if (attemptDir === null) return null;
	const read = await readFileBytes(
		join(attemptDir, ATTEMPT_ACTIVITY_FILE),
		ACTIVITY_READ_BYTES,
		"head",
	);
	if (read === null || read.truncated) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(read.text);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const record = parsed as { toolCalls?: unknown; lastTool?: unknown };
	const toolCalls = Math.max(0, Math.floor(finiteNumber(record.toolCalls) ?? 0));
	let lastTool: string | null = null;
	if (typeof record.lastTool === "object" && record.lastTool !== null) {
		const tool = record.lastTool as { name?: unknown; target?: unknown };
		if (typeof tool.name === "string") {
			const label = [tool.name, typeof tool.target === "string" ? tool.target : ""]
				.join(" ")
				.trim();
			lastTool = displayLines(label, currentSessionId).join(" ");
		}
	}
	return { toolCalls, lastTool };
}

async function readEventLines(
	run: RunRow,
	currentSessionId?: string,
): Promise<string[]> {
	const cwd = resolve(run.sourceCwd);
	const runDir = resolve(cwd, run.runsDir, run.runId);
	if (!isInsideOrEqual(cwd, runDir)) return [];
	const read = await readFileBytes(
		join(runDir, "events.jsonl"),
		STDERR_TAIL_BYTES,
		"tail",
	);
	if (read === null) return [];
	return parseRunEvents(read.text)
		.slice(-EVENT_TAIL_LINES)
		.map((event) =>
			displayLines(
				[
					localTime(event.timestamp, false),
					event.type,
					event.attemptId ?? "",
					event.message ?? "",
				]
					.filter((part) => part.length > 0)
					.join(" · "),
				currentSessionId,
			).join(" "),
		);
}

async function loadRunDetail(
	run: RunRow,
	currentSessionId?: string,
): Promise<RunDetail> {
	const latest = run.tasks.at(-1);
	const taskFile = await findTaskFile(run.tasks);
	const [task, activity, output, stderr, events] = await Promise.all([
		readTextFile(taskFile, TASK_READ_BYTES, "head", currentSessionId),
		readActivity(latest?.attemptDir ?? null, currentSessionId),
		readTextFile(
			latest?.outputFile ?? null,
			OUTPUT_PREVIEW_BYTES,
			"head",
			currentSessionId,
		),
		readTextFile(
			latest?.stderrFile ?? null,
			STDERR_TAIL_BYTES,
			"tail",
			currentSessionId,
		),
		readEventLines(run, currentSessionId),
	]);
	return { task, taskFile, activity, output, stderr, events };
}

const TEXT_VIEW_TITLES: Record<TextViewKind, string> = {
	task: "task",
	output: "output",
	stderr: "stderr",
};

export class SubagentPanel implements Component {
	private snapshot: PanelSnapshot = emptySnapshot();
	/** Latest unpaged load per scope; paging is projected from it. */
	private readonly loadedByScope = new Map<ScopeFilter, LoadedScope>();
	/** A user-requested refresh that arrived while a load was in flight. */
	private pendingRefresh: RefreshRequest | undefined;
	/** Finished indexed runs and parsed locators, valid while files are unchanged. */
	private readonly loadCache: PanelLoadCache = {
		locators: new Map(),
		runs: new Map(),
		runHits: 0,
	};
	/** Duration and end (performance.now) of the latest load, for timer backoff. */
	private lastLoadMs = 0;
	private lastLoadEndedAt = 0;
	/** performance.now() of each scope's latest cache-bypassing load. */
	private readonly lastFreshLoadAt = new Map<ScopeFilter, number>();
	private selectedRun = 0;
	private showMorePages = 0;
	private scope: ScopeFilter;
	private view: PanelView = "list";
	/** First shown body line of the detail, info and text views. */
	private scroll = 0;
	private timer: NodeJS.Timeout | undefined;
	private disposed = false;
	private loading = false;
	/** Run to select once its scope first loads, and the view to open on it. */
	private pendingSelectKey: string | undefined;
	private pendingView: PanelView | undefined;
	/** The selected run's detail; read on demand, never for the whole list. */
	private detail: { key: string; stamp: string; value: RunDetail } | undefined;
	private detailLoadingStamp: string | undefined;
	/** The open text view's file; `undefined` file = still loading. */
	private text:
		| { key: string; kind: TextViewKind; file: TextFile | null }
		| undefined;
	private textRequest = 0;
	/** Wrapped lines of a loaded file at the last width it was shown at. */
	private readonly wrapped = new WeakMap<
		TextFile,
		{ width: number; lines: string[] }
	>();

	constructor(
		private readonly cwd: string,
		private readonly theme: PanelTheme,
		private readonly tui: PanelTui,
		private readonly done: () => void,
		private readonly currentSessionId?: string,
		initialRunKey?: string,
		initialView: "list" | "detail" = "list",
	) {
		this.scope = currentSessionId === undefined ? "cwd" : "session";
		if (initialRunKey !== undefined) {
			this.pendingSelectKey = initialRunKey;
			this.pendingView = initialView;
		}
		void this.refresh({ preserveSelection: false });
		this.timer = setInterval(
			() => void this.refresh({ background: true }),
			LIVE_REFRESH_MS,
		);
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer !== undefined) clearInterval(this.timer);
	}

	invalidate(): void {
		// Stateless render; refresh loop owns data invalidation.
	}

	handleInput(data: string): void {
		if (data === "q") {
			this.close();
			return;
		}
		if (isEscapeKey(data)) {
			if (this.view === "list") this.close();
			else this.back();
			return;
		}
		if (data === "r") {
			// Manual refresh re-reads everything, bypassing the file caches.
			void this.refresh({ fresh: true });
			this.ensureDetail(true);
			if (this.view === "task" || this.view === "output" || this.view === "stderr")
				void this.loadText(this.view);
			return;
		}
		if (this.view === "list") {
			this.handleListInput(data);
			return;
		}
		if (isArrowKey(data, "left")) {
			this.back();
			return;
		}
		if (this.view === "detail") {
			if (data === "i") {
				this.openView("info");
				return;
			}
			if (data === "t" || data === "o" || data === "l") {
				const kind: TextViewKind =
					data === "t" ? "task" : data === "o" ? "output" : "stderr";
				this.openView(kind);
				void this.loadText(kind);
				return;
			}
		}
		if (isArrowKey(data, "up") || data === "k") this.scrollBy(-1);
		else if (isArrowKey(data, "down") || data === "j") this.scrollBy(1);
		else if (isPageKey(data, "up")) this.scrollBy(-this.bodyHeight());
		else if (isPageKey(data, "down")) this.scrollBy(this.bodyHeight());
		else if (isEdgeKey(data, "top")) this.scrollBy(-Number.MAX_SAFE_INTEGER);
		else if (isEdgeKey(data, "bottom")) this.scrollBy(Number.MAX_SAFE_INTEGER);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const maxLines = panelLineBudget();
		const run = this.selected();
		if (run === undefined) this.view = "list";
		let lines: string[];
		if (run === undefined || this.view === "list")
			lines = this.renderList(safeWidth, maxLines);
		else if (this.view === "detail")
			lines = this.renderDetailView(run, safeWidth, maxLines);
		else if (this.view === "info")
			lines = this.renderInfoView(run, safeWidth, maxLines);
		else lines = this.renderTextView(run, this.view, safeWidth, maxLines);
		return lines.slice(0, maxLines).map((line) => clip(line, safeWidth));
	}

	private close(): void {
		this.dispose();
		this.done();
	}

	private back(): void {
		this.view = this.view === "detail" ? "list" : "detail";
		this.scroll = 0;
		this.tui.requestRender?.();
	}

	private openView(view: PanelView): void {
		this.view = view;
		this.scroll = 0;
		this.ensureDetail();
		this.tui.requestRender?.();
	}

	private handleListInput(data: string): void {
		if (data === "m") {
			if (this.snapshot.hiddenRuns > 0) {
				this.showMorePages += 1;
				this.applySnapshot(true);
			}
			return;
		}
		if (isTabKey(data)) {
			this.cycleScope(1);
			return;
		}
		if (data === "shift+tab" || data === "\u001b[Z") {
			this.cycleScope(-1);
			return;
		}
		if (isEnterKey(data)) {
			if (this.selected() !== undefined) this.openView("detail");
			return;
		}
		if (isArrowKey(data, "up") || data === "k") this.moveRun(-1);
		else if (isArrowKey(data, "down") || data === "j") this.moveRun(1);
	}

	private wrap(file: TextFile, width: number): string[] {
		const cached = this.wrapped.get(file);
		if (cached?.width === width) return cached.lines;
		const lines = file.lines.flatMap((line) => wrapText(line, width));
		this.wrapped.set(file, { width, lines });
		return lines;
	}

	private selected(): RunRow | undefined {
		return this.snapshot.runs[this.selectedRun];
	}

	private detailFor(run: RunRow): RunDetail | undefined {
		return this.detail?.key === run.key ? this.detail.value : undefined;
	}

	/** Read the selected run's detail; active runs are re-read on every refresh. */
	private ensureDetail(force = false): void {
		const run = this.selected();
		if (run === undefined) return;
		const latest = run.tasks.at(-1);
		const stamp = [
			run.key,
			run.updatedMs,
			latest?.attemptId ?? "",
			latest?.status ?? "",
		].join("\u0000");
		if (!force && !isActive(run.status) && this.detail?.stamp === stamp)
			return;
		if (!force && this.detailLoadingStamp === stamp) return;
		this.detailLoadingStamp = stamp;
		const clear = () => {
			if (this.detailLoadingStamp === stamp)
				this.detailLoadingStamp = undefined;
		};
		void loadRunDetail(run, this.currentSessionId).then(
			(value) => {
				clear();
				if (this.disposed || this.selected()?.key !== run.key) return;
				this.detail = { key: run.key, stamp, value };
				this.tui.requestRender?.();
			},
			clear,
		);
	}

	private async loadText(kind: TextViewKind, force = true): Promise<void> {
		const run = this.selected();
		if (run === undefined) return;
		const latest = run.tasks.at(-1);
		const request = ++this.textRequest;
		const path =
			kind === "task"
				? await findTaskFile(run.tasks)
				: kind === "output"
					? (latest?.outputFile ?? null)
					: (latest?.stderrFile ?? null);
		// Live refreshes skip a file that has not changed (re-wrapping a large
		// file on every tick would make the view sluggish).
		const shown = this.text;
		if (
			!force &&
			path !== null &&
			shown?.key === run.key &&
			shown.kind === kind &&
			shown.file !== null
		) {
			const info = await stat(path).catch(() => null);
			if (info !== null && fileStamp(info) === shown.file.stamp) return;
		}
		const file = await readTextFile(
			path,
			FULL_VIEW_BYTES,
			kind === "stderr" ? "tail" : "head",
			this.currentSessionId,
		);
		if (this.disposed || request !== this.textRequest) return;
		this.text = { key: run.key, kind, file };
		this.tui.requestRender?.();
	}

	private emptyMessage(): string {
		if (this.scope === "session" && this.currentSessionId === undefined)
			return "No conversation id here; no runs in this workspace either";
		if (this.scope === "session")
			return "No subagent runs in this conversation";
		if (this.scope === "all") return "No subagent runs found";
		return "No subagent runs in this workspace";
	}

	/** Re-project the loaded scope with the current paging (no I/O). */
	private applySnapshot(preserveSelection: boolean): void {
		const loaded = this.loadedByScope.get(this.scope);
		if (loaded === undefined) return;
		const shownKey = this.selected()?.key;
		const previousKey =
			this.pendingSelectKey ?? (preserveSelection ? shownKey : undefined);
		this.snapshot = projectSnapshot(loaded, {
			scope: this.scope,
			showMorePages: this.showMorePages,
		});
		const nextIndex =
			previousKey === undefined
				? -1
				: this.snapshot.runs.findIndex((run) => run.key === previousKey);
		if (this.pendingSelectKey !== undefined) {
			if (nextIndex >= 0 && this.pendingView !== undefined)
				this.view = this.pendingView;
			this.pendingSelectKey = undefined;
			this.pendingView = undefined;
		}
		this.selectedRun =
			nextIndex >= 0
				? nextIndex
				: Math.min(this.selectedRun, Math.max(0, this.snapshot.runs.length - 1));
		const selectedKey = this.selected()?.key;
		if (selectedKey !== shownKey) {
			this.scroll = 0;
			// The open run left the list; do not show another run's detail.
			if (shownKey !== undefined && this.view !== "list") this.view = "list";
		}
		this.ensureDetail();
		const run = this.selected();
		if (
			run !== undefined &&
			isActive(run.status) &&
			(this.view === "task" ||
				this.view === "output" ||
				this.view === "stderr")
		)
			void this.loadText(this.view, false);
		this.tui.requestRender?.();
	}

	private async refresh(
		options: {
			preserveSelection?: boolean;
			background?: boolean;
			fresh?: boolean;
		} = {},
	): Promise<void> {
		if (this.disposed) return;
		const preserveSelection = options.preserveSelection !== false;
		// Caches are validated by file stats; as a backstop against changes a
		// stat cannot reveal (coarse timestamps), the timer periodically
		// re-reads everything so a missed change heals within the interval.
		const fresh =
			options.fresh === true ||
			(options.background === true &&
				performance.now() -
					(this.lastFreshLoadAt.get(this.scope) ?? Number.NEGATIVE_INFINITY) >=
					CACHE_REVALIDATE_MS);
		if (this.loading) {
			// Timer ticks may be skipped, but a user request (scope change, `r`)
			// must not be dropped: run it right after the in-flight load.
			if (options.background !== true)
				this.pendingRefresh = {
					preserveSelection:
						(this.pendingRefresh?.preserveSelection ?? true) &&
						preserveSelection,
					fresh: (this.pendingRefresh?.fresh ?? false) || fresh,
				};
			return;
		}
		// Back off timer ticks when loads are slow (busy machine, huge index):
		// stay idle at least BACKGROUND_BACKOFF_FACTOR x the last load time, so
		// background loading uses at most ~1/(factor+1) of wall time.
		if (
			options.background === true &&
			performance.now() - this.lastLoadEndedAt <
				this.lastLoadMs * BACKGROUND_BACKOFF_FACTOR
		)
			return;
		this.loading = true;
		let request: RefreshRequest | undefined = { preserveSelection, fresh };
		try {
			while (request !== undefined && !this.disposed) {
				const scope = this.scope;
				// A scope's first load reads everything, which also starts its
				// revalidation clock.
				const current: RefreshRequest = {
					...request,
					fresh: request.fresh || !this.lastFreshLoadAt.has(scope),
				};
				const startedAt = performance.now();
				const loaded = await loadScope({
					cwd: this.cwd,
					scope,
					currentSessionId: this.currentSessionId,
					cache: this.loadCache,
					fresh: current.fresh,
				});
				this.lastLoadEndedAt = performance.now();
				this.lastLoadMs = this.lastLoadEndedAt - startedAt;
				if (current.fresh) this.lastFreshLoadAt.set(scope, startedAt);
				request = this.pendingRefresh;
				this.pendingRefresh = undefined;
				if (this.disposed) return;
				this.loadedByScope.set(scope, loaded);
				// The scope changed mid-load: keep the result cached but do not show
				// it; load the scope the user is looking at next.
				if (scope !== this.scope) {
					request ??= { preserveSelection: false, fresh: false };
					continue;
				}
				this.applySnapshot(current.preserveSelection);
			}
		} finally {
			this.loading = false;
		}
	}

	private cycleScope(delta: number): void {
		this.view = "list";
		this.scroll = 0;
		this.selectedRun = 0;
		this.showMorePages = 0;
		const current = SCOPE_ORDER.indexOf(this.scope);
		this.scope =
			SCOPE_ORDER[(current + delta + SCOPE_ORDER.length) % SCOPE_ORDER.length] ??
			"cwd";
		// Never keep showing the previous scope's rows while the new one loads;
		// show this scope's last load (if any) at once and refresh it.
		this.snapshot = emptySnapshot();
		this.applySnapshot(false);
		this.tui.requestRender?.();
		void this.refresh({ preserveSelection: false });
	}

	private moveRun(delta: number): void {
		const runCount = this.snapshot.runs.length;
		if (runCount === 0) return;
		const current = Math.max(0, Math.min(runCount - 1, this.selectedRun));
		this.selectedRun = (current + delta + runCount) % runCount;
		this.ensureDetail();
		this.tui.requestRender?.();
	}

	/** Body lines of the detail, info and text views (header, footer and borders excluded). */
	private bodyHeight(): number {
		return Math.max(1, panelLineBudget() - 4);
	}

	private scrollBy(delta: number): void {
		// render() clamps the offset to the content.
		this.scroll = Math.max(0, this.scroll + delta);
		this.tui.requestRender?.();
	}

	private agentName(run: RunRow): string {
		return run.agent ?? "subagent";
	}

	private runLabel(run: RunRow): string {
		return run.taskLine ?? oneLine(run.runId);
	}

	private counts(compact = false): string {
		const runs = this.snapshot.runs;
		const running = runs.filter((run) => isActive(run.status)).length;
		const failed = runs.filter((run) => runHasFailure(run)).length;
		const done = runs.filter(
			(run) => run.status === "completed" && !runHasFailure(run),
		).length;
		return [
			running > 0 ? (compact ? `● ${running}` : `${running} running`) : "",
			done > 0 ? (compact ? `✓ ${done}` : `${done} done`) : "",
			failed > 0 ? (compact ? `✗ ${failed}` : `${failed} failed`) : "",
		]
			.filter(Boolean)
			.join(compact ? " " : " · ");
	}

	private renderList(width: number, maxLines: number): string[] {
		const loadingView = !this.loadedByScope.has(this.scope);
		let status = loadingView ? "loading…" : this.counts();
		// Narrow terminals: icons instead of words, so every count stays visible.
		if (visibleLength(status) + 14 > width && !loadingView)
			status = this.counts(true);
		let title = `${style(this.theme, "accent", "●")} ${bold(this.theme, "Subagents")}`;
		// Narrow terminals keep the counts; the footer still names the scope.
		const scopeTitle = ` ${style(this.theme, "muted", `· ${SCOPE_TITLES[this.scope]}`)}`;
		if (visibleLength(title + scopeTitle) + visibleLength(status) + 2 <= width)
			title += scopeTitle;
		const lines = [
			splitLine(title, style(this.theme, "muted", status), width),
			style(this.theme, "border", border(width)),
		];
		const runs = this.snapshot.runs;
		if (loadingView || runs.length === 0) {
			lines.push(
				style(
					this.theme,
					"muted",
					loadingView
						? `Loading ${SCOPE_TITLES[this.scope]}…`
						: this.emptyMessage(),
				),
			);
			lines.push(style(this.theme, "border", border(width)));
			lines.push(this.listFooter(false));
			return lines;
		}

		const selected = runs[Math.min(this.selectedRun, runs.length - 1)];
		const preview = this.renderPreview(selected, width);
		// header + border, border + preview, border + footer.
		const maxRows = Math.max(1, maxLines - 5 - preview.length);
		const maxStart = Math.max(0, runs.length - maxRows);
		const windowStart = Math.min(
			maxStart,
			Math.max(0, this.selectedRun - maxRows + 1),
		);
		const visible = runs.slice(windowStart, windowStart + maxRows);
		const agentWidth = Math.max(
			5,
			Math.min(
				14,
				Math.floor(width / 5),
				Math.max(...visible.map((run) => visibleLength(this.agentName(run)))),
			),
		);
		visible.forEach((run, index) => {
			lines.push(
				this.renderRow(
					run,
					windowStart + index === this.selectedRun,
					width,
					agentWidth,
				),
			);
		});
		lines.push(style(this.theme, "border", border(width)));
		lines.push(...preview);
		lines.push(style(this.theme, "border", border(width)));
		lines.push(this.listFooter(this.snapshot.hiddenRuns > 0));
		return lines;
	}

	private listFooter(more: boolean): string {
		const dim = (text: string) => style(this.theme, "dim", text);
		const tabs = SCOPE_ORDER.map((scope) =>
			scope === this.scope
				? style(this.theme, "accent", SCOPE_TABS[scope])
				: dim(SCOPE_TABS[scope]),
		).join(dim(" / "));
		const keys =
			this.snapshot.runs.length > 0 ? "↑↓ select · enter open · " : "";
		return `${dim(`${keys}tab `)}${tabs}${dim(`${more ? " · m more" : ""} · q close`)}`;
	}

	private rowMeta(run: RunRow, width: number): string {
		const elapsed = fmtElapsed(run.startedAt, run.completedAt);
		const age = fmtAge(run.updatedMs);
		let meta: string;
		if (run.status === "pending") meta = "waiting";
		else if (run.status === "running") meta = elapsed;
		else if (run.status === "completed")
			meta = width >= 72 ? `${elapsed} · ${age}` : age;
		else
			meta = `${failureText(run.tasks.at(-1)?.failureKind ?? null, run.status)} · ${age}`;
		if (
			this.scope !== "cwd" &&
			width >= 80 &&
			resolve(run.sourceCwd) !== resolve(this.cwd)
		)
			meta += ` · ${basename(run.sourceCwd) || run.sourceCwd}`;
		return meta;
	}

	private renderRow(
		run: RunRow,
		selected: boolean,
		width: number,
		agentWidth: number,
	): string {
		const marker = selected ? style(this.theme, "accent", "▸") : " ";
		const { icon, color } = runIcon(run);
		const agent = pad(clip(this.agentName(run), agentWidth), agentWidth);
		const meta = clip(this.rowMeta(run, width), Math.max(4, Math.floor(width / 3)));
		// "▸ ● agent  task  meta"
		const taskWidth = Math.max(
			0,
			width - 4 - agentWidth - 2 - visibleLength(meta) - 2,
		);
		const task = this.runLabel(run);
		const taskText = style(
			this.theme,
			run.taskLine === null ? "dim" : selected ? "text" : "muted",
			pad(clip(task, taskWidth), taskWidth),
		);
		return `${marker} ${style(this.theme, color, icon)} ${style(this.theme, selected ? "text" : "muted", agent)}  ${taskText}  ${style(this.theme, "dim", meta)}`;
	}

	/** The selected run's "now / result / error" line. */
	private summary(
		run: RunRow,
		detail: RunDetail | undefined,
	): { label: string; text: string; color: string } {
		if (isActive(run.status)) {
			const activity = detail?.activity;
			const text =
				detail === undefined
					? "…"
					: activity?.lastTool
						? `● ${activity.lastTool} · ${plural(activity.toolCalls, "tool call")}`
						: activity && activity.toolCalls > 0
							? plural(activity.toolCalls, "tool call")
							: run.status === "pending"
								? "waiting to start"
								: "no tool calls yet";
			return { label: "now", text, color: "text" };
		}
		if (run.status === "completed") {
			const output = detail?.output;
			const first = output?.lines.find((line) => line.trim() !== "");
			return {
				label: "result",
				text:
					detail === undefined
						? "…"
						: output?.binary
							? `binary output (${fmtBytes(output.size)})`
							: (first?.trim() ?? "no output"),
				color: output?.binary ? "muted" : "text",
			};
		}
		const reason = failureText(run.tasks.at(-1)?.failureKind ?? null, run.status);
		const last = detail?.stderr?.lines.at(-1)?.trim();
		return {
			label: "error",
			text: last ? `${reason}: ${last}` : reason,
			color: "error",
		};
	}

	/** Model, effort, speed and persistence; tokens and cost once the run finished. */
	private modelText(run: RunRow): string {
		const latest = run.tasks.at(-1);
		const recorded = latest?.modelLabel || run.model;
		const model = recorded ? splitModel(recorded) : null;
		const usage = isActive(run.status) ? null : latest?.usage;
		return [
			model?.name ?? "",
			run.thinking ?? model?.thinking ?? "",
			run.speed ?? "",
			run.persistence ? "persistent" : "",
			usage?.tokens ? fmtTokens(usage.tokens) : "",
			usage?.cost ? fmtCost(usage.cost) : "",
		]
			.filter((part) => part.length > 0)
			.join(" · ");
	}

	private renderPreview(run: RunRow, width: number): string[] {
		const label = (name: string) => style(this.theme, "dim", pad(name, 7));
		const summary = this.summary(run, this.detailFor(run));
		if (summary.text.length > SUMMARY_MAX_CHARS)
			summary.text = Array.from(summary.text.slice(0, SUMMARY_MAX_CHARS + 1))
				.slice(0, SUMMARY_MAX_CHARS)
				.join("");
		const lines = [
			clip(
				`  ${label(summary.label)}${style(this.theme, summary.color, summary.text)}`,
				width,
			),
		];
		const model = this.modelText(run);
		if (model.length > 0)
			lines.push(
				clip(`  ${label("model")}${style(this.theme, "muted", model)}`, width),
			);
		return lines;
	}

	/** Header, border, scrolled body, border, footer. */
	private framed(
		header: string,
		body: string[],
		footer: string,
		width: number,
		maxLines: number,
		styleLine: (line: string) => string = (line) => line,
	): string[] {
		const height = Math.max(1, maxLines - 4);
		const maxScroll = Math.max(0, body.length - height);
		this.scroll = Math.min(this.scroll, maxScroll);
		const shown = body.slice(this.scroll, this.scroll + height).map(styleLine);
		const position =
			body.length > height
				? ` · ↑↓ space scroll · ${this.scroll + 1}-${this.scroll + shown.length}/${body.length}`
				: "";
		return [
			header,
			style(this.theme, "border", border(width)),
			...shown,
			style(this.theme, "border", border(width)),
			style(this.theme, "dim", `${footer}${position}`),
		];
	}

	private viewHeader(run: RunRow, suffix: string, width: number): string {
		const where =
			resolve(run.sourceCwd) === resolve(this.cwd)
				? ""
				: homeRelative(run.sourceCwd);
		// A long agent name gives way first: the view name and state stay visible.
		const name = clip(
			this.agentName(run),
			Math.max(4, width - 2 - visibleLength(suffix)),
		);
		return splitLine(
			`${style(this.theme, "dim", "‹")} ${bold(this.theme, name)}${suffix}`,
			style(this.theme, "dim", where),
			width,
		);
	}

	private renderDetailView(
		run: RunRow,
		width: number,
		maxLines: number,
	): string[] {
		const detail = this.detailFor(run);
		const { icon, color } = runIcon(run);
		const elapsed = fmtElapsed(run.startedAt, run.completedAt);
		const timing = isActive(run.status)
			? elapsed
			: `${elapsed} · ${fmtAge(run.updatedMs)}`;
		const header = this.viewHeader(
			run,
			`  ${style(this.theme, color, `${icon} ${runStatusWord(run.status)}`)} ${style(this.theme, "muted", `· ${timing}`)}`,
			width,
		);
		const body: string[] = [];
		const textWidth = Math.max(1, width - 2);
		const section = (title: string): void => {
			if (body.length > 0) body.push("");
			body.push(style(this.theme, "accent", title));
		};
		const text = (value: string, color = "text", indent = "  "): void => {
			for (const line of wrapText(value, width - indent.length))
				body.push(`${indent}${style(this.theme, color, line)}`);
		};
		const note = (value: string): void => {
			body.push(`  ${style(this.theme, "dim", value)}`);
		};
		/** The first `limit` wrapped lines; true when some were left out. */
		const excerpt = (file: TextFile, limit: number, key: string): boolean => {
			const wrapped = this.wrap(file, textWidth);
			for (const line of wrapped.slice(0, limit))
				body.push(line === "" ? "" : `  ${style(this.theme, "text", line)}`);
			const cut = wrapped.length > limit || file.truncated;
			if (cut)
				note(
					`… ${wrapped.length > limit ? `${wrapped.length - limit} more lines` : "more"} · ${key} to read all`,
				);
			return cut;
		};

		section("Task");
		let taskCut = false;
		if (detail === undefined) note("loading…");
		else if (detail.task?.binary) note("binary, not shown");
		else if (detail.task === null || detail.task.lines.length === 0)
			note("not recorded");
		else taskCut = excerpt(detail.task, DETAIL_TASK_LINES, "t");

		if (isActive(run.status)) {
			section("Now");
			const activity = detail?.activity;
			if (detail === undefined) note("loading…");
			else if (activity?.lastTool) {
				for (const [index, line] of wrapText(
					activity.lastTool,
					width - 4,
				).entries())
					body.push(
						`  ${index === 0 ? style(this.theme, "accent", "●") : " "} ${line}`,
					);
				body.push(
					`    ${style(this.theme, "muted", `${plural(activity.toolCalls, "tool call")} so far`)}`,
				);
			} else if (activity && activity.toolCalls > 0)
				text(`${plural(activity.toolCalls, "tool call")} so far`, "muted");
			else note(run.status === "pending" ? "waiting to start" : "no tool calls yet");
		} else if (run.status === "completed") {
			section("Result");
			if (detail === undefined) note("loading…");
			else if (detail.output?.binary)
				note(`binary output (${fmtBytes(detail.output.size)}), not shown`);
			else if (detail.output === null || detail.output.lines.length === 0)
				note("no output");
			else excerpt(detail.output, DETAIL_RESULT_LINES, "o");
		} else {
			section("Error");
			text(
				failureText(run.tasks.at(-1)?.failureKind ?? null, run.status),
				"error",
			);
			// The end of stderr matters most; one huge line must not fill the view.
			const stderr = detail?.stderr;
			const wrapped =
				stderr && !stderr.binary ? this.wrap(stderr, textWidth) : [];
			if (wrapped.length > DETAIL_STDERR_ROWS)
				note("… earlier lines · l to read all");
			for (const line of wrapped.slice(-DETAIL_STDERR_ROWS))
				body.push(`  ${style(this.theme, "muted", line)}`);
			if (detail?.activity?.lastTool)
				note(`last tool: ${detail.activity.lastTool}`);
		}

		const model = this.modelText(run);
		if (model.length > 0) {
			section("Model");
			text(model, "muted");
		}
		if (run.childSummary !== undefined) {
			section("Children");
			const failures = childFailureCount(run.childSummary);
			text(
				`${run.childSummary.total} total · ${run.childSummary.running} running · ${failures} failed`,
				failures > 0 ? "error" : "muted",
			);
		}

		const keys = [
			taskCut ? "t task" : "",
			detail?.output && detail.output.lines.length > 0 ? "o output" : "",
			detail?.stderr && detail.stderr.lines.length > 0 ? "l stderr" : "",
			"i info",
			"esc back",
		].filter(Boolean);
		return this.framed(header, body, keys.join(" · "), width, maxLines);
	}

	private renderInfoView(
		run: RunRow,
		width: number,
		maxLines: number,
	): string[] {
		const latest = run.tasks.at(-1);
		const detail = this.detailFor(run);
		const rows: Array<[string, string]> = [
			["run", run.runId],
			[
				"attempt",
				latest === undefined
					? "—"
					: run.tasks.length > 1
						? `${run.tasks.length}/${run.tasks.length} · ${latest.attemptId}`
						: latest.attemptId,
			],
		];
		if (run.tasks.length > 1)
			rows.push([
				"attempts",
				run.tasks
					.map((task) => `${task.attemptId} ${statusLabel(task.status)}`)
					.join(", "),
			]);
		rows.push(
			[
				"status",
				`${runStatusDetail(run)}${latest?.failureKind ? ` · ${latest.failureKind}` : ""}`,
			],
			["backend", run.backend],
			["started", localTime(run.startedAt)],
			["finished", localTime(run.completedAt)],
			["workspace", homeRelative(run.sourceCwd)],
			["runs dir", run.runsDir],
			[
				"worktree",
				latest?.worktreePath ? homeRelative(latest.worktreePath) : "—",
			],
			["result", latest?.resultPath ?? "—"],
			["output", latest?.logPath ?? "—"],
		);
		if (run.dependency !== null) rows.push(["dependency", run.dependency]);
		const latestChild = run.childSummary?.latestFailure;
		if (latestChild)
			rows.push([
				"child failed",
				`${latestChild.childRunId}${latestChild.taskId ? `/${latestChild.taskId}` : ""}${latestChild.failureKind ? ` · ${latestChild.failureKind}` : ""}`,
			]);
		const labelWidth = Math.max(...rows.map(([label]) => label.length)) + 2;
		const body: string[] = [];
		for (const [label, value] of rows) {
			const wrapped = wrapText(
				oneLine(value, this.currentSessionId),
				width - labelWidth,
			);
			wrapped.forEach((line, index) => {
				body.push(
					`${style(this.theme, "dim", pad(index === 0 ? label : "", labelWidth))}${style(this.theme, "text", line)}`,
				);
			});
		}
		if (detail !== undefined && detail.events.length > 0) {
			body.push("", style(this.theme, "accent", "Events"));
			for (const event of detail.events)
				for (const line of wrapText(event, width - 2))
					body.push(`  ${style(this.theme, "muted", line)}`);
		}
		return this.framed(
			this.viewHeader(run, style(this.theme, "muted", " · info"), width),
			body,
			"esc back",
			width,
			maxLines,
		);
	}

	private renderTextView(
		run: RunRow,
		kind: TextViewKind,
		width: number,
		maxLines: number,
	): string[] {
		const loaded =
			this.text?.key === run.key && this.text.kind === kind
				? this.text
				: undefined;
		const file = loaded?.file;
		let body: string[];
		let styleLine = (line: string) => style(this.theme, "dim", line);
		if (loaded === undefined) body = ["loading…"];
		else if (file?.binary)
			body = [`Binary ${TEXT_VIEW_TITLES[kind]} (${fmtBytes(file.size)}), not shown.`];
		else if (file === null || file === undefined || file.lines.length === 0)
			body = [`No ${TEXT_VIEW_TITLES[kind]} recorded.`];
		else {
			// Only the shown lines are styled; the wrap is cached per width.
			body = this.wrap(file, width);
			styleLine = (line) => style(this.theme, "text", line);
		}
		const cut =
			file?.truncated === true
				? kind === "stderr"
					? " · last 2 MB"
					: " · first 2 MB"
				: "";
		return this.framed(
			this.viewHeader(
				run,
				style(this.theme, "muted", ` · ${TEXT_VIEW_TITLES[kind]}${cut}`),
				width,
			),
			body,
			"esc back",
			width,
			maxLines,
			styleLine,
		);
	}
}

export type PanelHostContext = Pick<
	ExtensionContext,
	"cwd" | "mode" | "hasUI" | "ui"
>;

export async function showSubagentPanel(
	ctx: PanelHostContext,
	options: { runKey?: string; view?: "list" | "detail" } = {},
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify?.(
			"/subagent panel is available only in the interactive TUI.",
			"warning",
		);
		return;
	}
	const currentSessionId = currentSessionIdFromCtx(ctx);
	await ctx.ui.custom<void>(
		(
			tui: PanelTui,
			theme: PanelTheme,
			_keybindings: unknown,
			done: () => void,
		) =>
			new SubagentPanel(
				ctx.cwd,
				theme,
				tui,
				done,
				currentSessionId,
				options.runKey,
				options.view,
			),
	);
}

/** One session run as the editor activity widget shows it. */
export interface ActivityRun {
	key: string;
	runId: string;
	agent: string | null;
	status: Status;
	/** The run or one of its children failed. */
	failed: boolean;
	backend: string;
	model: string;
	startedAt: string;
	completedAt: string | null;
	updatedMs: number;
	attempts: number;
	failureKind: string | null;
	children?: { total: number; running: number; failed: number };
}

/** Panel clock; tests pin it with PI_SUBAGENT_PANEL_NOW_MS. */
export function panelNowMs(): number {
	return nowMs();
}

export function isActiveStatus(status: Status): boolean {
	return isActive(status);
}

export function formatRunElapsed(
	startedAt: string,
	completedAt: string | null,
): string {
	return fmtElapsed(startedAt, completedAt);
}

function toActivityRun(run: RunRow): ActivityRun {
	const latest = run.tasks.at(-1);
	return {
		key: run.key,
		runId: run.runId,
		agent: run.agent,
		status: run.status,
		failed: runHasFailure(run),
		backend: run.backend,
		model: latest?.modelLabel ?? "",
		startedAt: run.startedAt,
		completedAt: run.completedAt,
		updatedMs: run.updatedMs,
		attempts: run.tasks.length,
		failureKind: latest?.failureKind ?? null,
		...(run.childSummary === undefined
			? {}
			: {
					children: {
						total: run.childSummary.total,
						running: run.childSummary.running,
						failed: childFailureCount(run.childSummary),
					},
				}),
	};
}

/** How long the activity loader keeps re-reading a run after it finished. */
const ACTIVITY_FORGET_AFTER_MS = 10 * 60_000;
/** Look for runs other processes started at most this often. */
const ACTIVITY_DISCOVER_INTERVAL_MS = 5_000;
/** Re-read run ids created this long before the previous discovery. */
const ACTIVITY_DISCOVER_OVERLAP_MS = 5 * 60_000;

export interface SessionActivityLoader {
	/** Start following a run (its locator was just written). */
	track(locator: RunRefLocator): void;
	/** Follow a run another process announced; true when it is newly followed. */
	trackRunId(runId: string): Promise<boolean>;
	/** Find this session's recent runs in the index (e.g. a resumed session). */
	seed(sinceMs: number): Promise<void>;
	/**
	 * Find this session's runs started since the last seed or discovery,
	 * including runs other processes launched (for example a subagent-dispatch
	 * coordinator). Throttled; reads only locators of recently created run ids.
	 */
	discover(nowMs?: number): Promise<void>;
	load(): Promise<ActivityRun[]>;
}

/**
 * Loads the current session's runs for the activity widget. Unlike the panel
 * it never reads the whole run index on a timer: it re-reads the runs it was
 * told about (`track`, `trackRunId`, `seed`) plus, at most every few seconds,
 * the locators of recently created run ids (`discover`), reusing the panel's
 * file caches so finished runs are not re-read while their files are unchanged.
 */
export function createSessionActivityLoader(
	sessionId: string,
): SessionActivityLoader {
	const cache: PanelLoadCache = {
		locators: new Map(),
		runs: new Map(),
		runHits: 0,
	};
	const tracked = new Map<string, RunRefLocator>();
	const track = (locator: RunRefLocator): void => {
		if (locator.parentSessionId === sessionId)
			tracked.set(locator.runId, locator);
	};
	let discoveredAt: number | undefined;
	return {
		track,
		async trackRunId(runId) {
			if (tracked.has(runId)) return false;
			const locator = await readRunLocator(runId).catch(() => null);
			if (locator === null) return false;
			track(locator);
			return tracked.has(runId);
		},
		async seed(sinceMs) {
			discoveredAt = nowMs();
			for (const locator of await listRecentRunLocators(sinceMs))
				track(locator);
		},
		async discover(now = nowMs()) {
			if (
				discoveredAt !== undefined &&
				now - discoveredAt < ACTIVITY_DISCOVER_INTERVAL_MS
			)
				return;
			const since = (discoveredAt ?? now) - ACTIVITY_DISCOVER_OVERLAP_MS;
			discoveredAt = now;
			for (const locator of await listRecentRunLocators(since))
				track(locator);
		},
		async load() {
			const locators = [...tracked.values()];
			const loaded = await mapWithConcurrency(
				locators,
				INDEX_LOAD_CONCURRENCY,
				(locator) =>
					loadRunFromLocator(locator, {
						scope: "session",
						currentSessionId: sessionId,
						cache,
					}),
			);
			const runs: ActivityRun[] = [];
			const now = nowMs();
			loaded.forEach((result, index) => {
				const locator = locators[index];
				if (locator === undefined) return;
				if (result.row === null) {
					// Gone or unreadable: stop following it once it is not new.
					if (result.invalid || result.pruned || result.stale)
						tracked.delete(locator.runId);
					return;
				}
				if (
					!isActive(result.row.status) &&
					now - result.row.updatedMs > ACTIVITY_FORGET_AFTER_MS
				) {
					tracked.delete(locator.runId);
					return;
				}
				runs.push(toActivityRun(result.row));
			});
			return runs;
		},
	};
}

export function currentSessionId(ctx: unknown): string | undefined {
	return currentSessionIdFromCtx(ctx);
}
