import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { readRunRecord, type RunRecord, type RunRef } from "../artifacts/registry.ts";
import type { ResolveInput, ResolvedBackend, ThinkingLevel } from "../core/constants.ts";
import { isThinkingLevel } from "../core/constants.ts";
import { resolveRunRef } from "../orchestrate/run-ref.ts";
import { resolveWorktreeIntent } from "../workspace/intent.ts";
import { assertSessionDirectory, assertSessionLockHeld, sessionDirectory, sessionIsLeased, SessionValidationError, withSessionLock } from "./lease.ts";
import { assertSessionLaunch, type RunSessionMetadata, type SessionExecutionConfig } from "./types.ts";
import { reconcileSessionReferences, writeSessionReference } from "./references.ts";
import { restoreSessionConfig } from "./config.ts";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface SessionState {
	id: string;
	cwd: string;
	model?: string;
	thinking?: ThinkingLevel;
	tools?: string[];
}

/** Read Pi's header and selected branch settings, never trust a file-name match alone. */
export async function readSessionState(file: string): Promise<SessionState> {
	if (!(await lstat(file)).isFile()) throw new SessionValidationError("parent/session file must be a regular persisted Pi session.");
	const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
	let state: SessionState | undefined;
	const entries = new Map<string, { parentId: string | null; model?: string; thinking?: ThinkingLevel; added?: string[]; removed?: string[] }>();
	let leaf: string | undefined;
	try {
		for await (const line of lines) {
			let value: unknown;
			try { value = JSON.parse(line); } catch { continue; } // A live parent can have one torn trailing line.
			if (!record(value)) continue;
			if (state === undefined) {
				if (value.type !== "session" || typeof value.id !== "string" || typeof value.cwd !== "string")
					throw new SessionValidationError("file does not contain a persisted Pi session header.");
				state = { id: value.id, cwd: value.cwd };
				continue;
			}
			if (typeof value.id !== "string") continue;
			const entry: { parentId: string | null; model?: string; thinking?: ThinkingLevel; added?: string[]; removed?: string[] } = { parentId: typeof value.parentId === "string" ? value.parentId : null };
			if (value.type === "model_change" && typeof value.provider === "string" && typeof value.modelId === "string") entry.model = `${value.provider}/${value.modelId}`;
			if (value.type === "thinking_level_change" && isThinkingLevel(value.thinkingLevel)) entry.thinking = value.thinkingLevel;
			const message = value.type === "compaction" ? value.systemMessage : value.message;
			if (record(message)) {
				if (message.role === "assistant" && typeof message.provider === "string" && typeof message.model === "string") entry.model = `${message.provider}/${message.model}`;
				if (isThinkingLevel(message.thinkingLevel)) entry.thinking = message.thinkingLevel;
				if (Array.isArray(message.toolsAdded)) entry.added = message.toolsAdded.flatMap((tool) => record(tool) && typeof tool.name === "string" ? [tool.name] : []);
				if (Array.isArray(message.toolsRemoved)) entry.removed = message.toolsRemoved.flatMap((tool) => record(tool) && typeof tool.name === "string" ? [tool.name] : []);
			}
			entries.set(value.id, entry);
			leaf = value.id;
		}
	} finally { lines.close(); }
	if (state === undefined) throw new SessionValidationError("session file is empty or unavailable.");
	const branch: Array<NonNullable<ReturnType<typeof entries.get>>> = [];
	const seen = new Set<string>();
	while (leaf !== undefined && !seen.has(leaf)) {
		seen.add(leaf);
		const entry = entries.get(leaf);
		if (entry === undefined) break;
		branch.push(entry);
		leaf = entry.parentId ?? undefined;
	}
	let tools: Set<string> | undefined;
	for (const entry of branch.reverse()) {
		if (entry.model !== undefined) state.model = entry.model;
		if (entry.thinking !== undefined) state.thinking = entry.thinking;
		if (entry.added !== undefined || entry.removed !== undefined) {
			tools ??= new Set();
			for (const tool of entry.removed ?? []) tools.delete(tool);
			for (const tool of entry.added ?? []) tools.add(tool);
		}
	}
	if (tools !== undefined) state.tools = [...tools];
	return state;
}

export function freshSession(input: Pick<ResolveInput, "session" | "sessionId" | "parentSessionId">, runId: string, backend: ResolvedBackend): RunSessionMetadata {
	// Legacy sessionId is Pi-managed in its cwd session folder, never engine-owned.
	const keep = input.sessionId === undefined && backend !== "inline" && input.session?.keep !== false;
	return { mode: input.session?.mode ?? "fresh", keep, ...(keep ? { id: runId, directory: sessionDirectory(input.parentSessionId, runId) } : {}) };
}

export async function discoverSessionFile(session: RunSessionMetadata): Promise<string | undefined> {
	if (!session.keep || session.directory === undefined || session.id === undefined) return undefined;
	await assertSessionDirectory(session.directory);
	if (session.file !== undefined) {
		if (resolve(dirname(session.file)) !== resolve(session.directory)) throw new SessionValidationError("session file is outside its engine-owned directory.");
		const state = await readSessionState(session.file);
		return state.id === session.id ? session.file : undefined;
	}
	const names = await readdir(session.directory).catch(() => [] as string[]);
	for (const name of names) {
		if (!name.endsWith(`_${session.id}.jsonl`)) continue;
		const file = join(session.directory, name);
		try { if ((await readSessionState(file)).id === session.id) return file; } catch { /* Not a completed session file. */ }
	}
	return undefined;
}

async function sameCwd(a: string, b: string): Promise<boolean> {
	const physical = async (path: string) => await realpath(path).catch(() => resolve(path));
	return await physical(a) === await physical(b);
}

function assertTerminal(record: RunRecord): void {
	if (!["completed", "failed", "cancelled"].includes(record.status) || record.attempts.some((attempt) => ["pending", "running"].includes(attempt.status)))
		throw new SessionValidationError("resume source run is still running; wait or reconcile it first.");
}

async function resumeSourceCwd(session: ResolveInput["session"], cwd: string): Promise<string | undefined> {
	if (session?.mode !== "resume" || session.runId === undefined) return undefined;
	try {
		const recorded = (await readRunRecord(await resolveRunRef({ runId: session.runId }, cwd)))?.sessionConfig?.cwd;
		return typeof recorded === "string" && recorded.length > 0 ? recorded : undefined;
	} catch {
		return undefined; // resolveContinuation reports the missing or unreadable source.
	}
}

/**
 * An omitted cwd on resume means the source run's recorded cwd. Explicit cwd
 * values (top-level or per task) are left alone and checked by resolveContinuation.
 */
export async function applyResumeSourceCwd(input: ResolveInput, cwd: string): Promise<void> {
	if (input.cwd !== undefined) return;
	if (input.tasks === undefined) {
		const sourceCwd = await resumeSourceCwd(input.session, cwd);
		if (sourceCwd !== undefined) input.cwd = sourceCwd;
		return;
	}
	for (const task of input.tasks) {
		if (task.cwd !== undefined) continue;
		const sourceCwd = await resumeSourceCwd(task.session ?? input.session, cwd);
		if (sourceCwd !== undefined) task.cwd = sourceCwd;
	}
}

export async function resolveContinuation(input: ResolveInput, cwd: string, backend: ResolvedBackend): Promise<{ session?: RunSessionMetadata; config?: SessionExecutionConfig }> {
	const mode = input.session?.mode ?? "fresh";
	if (mode === "fresh") return {};
	if (backend === "inline") throw new SessionValidationError(`${mode} is not supported by the inline backend.`);
	if (resolveWorktreeIntent(input) === "worktree") throw new SessionValidationError(`${mode} is not supported with worktree execution.`);
	if (mode === "resume") {
		const sourceRunId = input.session?.runId;
		if (sourceRunId === undefined) throw new SessionValidationError("session.runId is required for resume.");
		const ref = await resolveRunRef({ runId: sourceRunId }, cwd);
		const source = await readRunRecord(ref);
		if (source === null) throw new SessionValidationError(`resume run ${sourceRunId} was not found.`);
		assertTerminal(source);
		if (source.backend === "inline" || source.attempts.some((attempt) => attempt.workspace?.mode === "worktree"))
			throw new SessionValidationError("resume does not support inline or worktree source runs.");
		const session = source.session;
		const storedConfig = source.sessionConfig;
		const file = session?.keep === true ? await discoverSessionFile(session).catch(() => undefined) : undefined;
		if (session === undefined || storedConfig === undefined || file === undefined)
			throw new SessionValidationError("resume source has no kept session file (unkept, expired, or unavailable).");
		const config = await restoreSessionConfig(session, storedConfig);
		const observed = await readSessionState(file);
		config.modelSelector ??= config.model;
		config.model = observed.model ?? config.model;
		const launch = { session: { ...session, mode: "resume" as const, file, resumedFrom: sourceRunId }, config };
		assertSessionLaunch(launch);
		if (!await sameCwd(cwd, config.cwd)) throw new SessionValidationError(`resume cwd mismatch: the source run used cwd ${config.cwd}; omit cwd or pass that cwd.`);
		for (const key of ["agent", "model", "thinking", "tools", "systemPrompt", "skills", "extensions", "noExtensions", "speed", "persistence"] as const) {
			if (key === "model" && input.model !== undefined && input.model === config.modelSelector) continue;
			if (input[key] !== undefined && JSON.stringify(input[key]) !== JSON.stringify(config[key]))
				throw new SessionValidationError(`resume must reuse the original ${key}; omit the override or use a fresh session.`);
		}
		return launch;
	}
	if (input.parentSessionFile === undefined) throw new SessionValidationError("fork requires a persisted parentSessionFile; --no-session parents cannot fork.");
	const file = resolve(input.parentSessionFile);
	let parent: SessionState;
	try { parent = await readSessionState(file); } catch { throw new SessionValidationError("fork requires a readable persisted parent Pi session file."); }
	if (!await sameCwd(cwd, parent.cwd)) throw new SessionValidationError("fork cwd mismatch: cache-sharing forks must use the parent cwd.");
	if (input.parentSessionId !== undefined && parent.id !== input.parentSessionId) throw new SessionValidationError("parentSessionFile does not match parentSessionId.");
	const model = input.parentModel ?? parent.model;
	if (model === undefined) throw new SessionValidationError("fork parent model is unavailable; provide a persisted session with a selected model.");
	return {
		session: { mode: "fork", keep: true, forkedFrom: file },
		config: { cwd, agent: "fork-worker", profile: "fork", model, thinking: input.parentThinking ?? parent.thinking, forkParentSessionId: parent.id, sandbox: input.sandbox ?? false },
	};
}

/** Snapshot only complete JSONL lines; a live parent's torn suffix is not a fork point. */
export async function snapshotForkSession(session: RunSessionMetadata): Promise<SessionState> {
	if (session.directory === undefined || session.forkedFrom === undefined) throw new SessionValidationError("fork snapshot location is missing.");
	const snapshot = join(session.directory, "fork-parent.jsonl");
	const source = await open(session.forkedFrom, "r");
	const size = (await source.stat()).size;
	const output = await open(snapshot, "wx", 0o600).catch(async (error) => { await source.close(); throw error; });
	try {
		if (size === 0) throw new SessionValidationError("fork parent session is empty.");
		let offset = 0;
		let lastNewline = 0;
		for await (const chunk of source.createReadStream({ end: size - 1, autoClose: false })) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			await output.writeFile(bytes);
			const newline = bytes.lastIndexOf(10);
			if (newline >= 0) lastNewline = offset + newline + 1;
			offset += bytes.length;
		}
		await output.truncate(lastNewline);
	} finally { await source.close(); await output.close(); }
	const state = await readSessionState(snapshot);
	session.forkSnapshot = snapshot;
	return state;
}

export async function registerSessionReference(session: RunSessionMetadata, ref: RunRef): Promise<void> {
	if (!session.keep || session.directory === undefined) return;
	await withSessionLock(session.directory, () => writeSessionReference(session.directory!, ref, true));
}

export async function commitSessionReference(session: RunSessionMetadata, ref: RunRef): Promise<void> {
	if (!session.keep || session.directory === undefined) return;
	await withSessionLock(session.directory, () => writeSessionReference(session.directory!, ref, false));
}

/** Shared files survive pruning any earlier link in a resume chain. Caller holds the session lock. */
export async function removeSessionReference(session: RunSessionMetadata | undefined, runId: string): Promise<boolean> {
	if (session?.directory === undefined || !session.keep) return true;
	const directory = session.directory;
	await assertSessionDirectory(directory);
	const refsDir = join(directory, ".runs");
	await assertSessionLockHeld(directory);
	await rm(join(refsDir, `${runId}.json`), { force: true });
	await reconcileSessionReferences(directory);
	const refs = await readdir(refsDir).catch(() => [] as string[]);
	if (refs.length > 0) return true;
	// Always unregister this run, even if another resume acquired the lease after rollback released it.
	if (await sessionIsLeased(directory)) return false;
	await assertSessionLockHeld(directory);
	await rm(directory, { recursive: true, force: true });
	await assertSessionLockHeld(directory);
	await rmdir(dirname(directory)).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
	});
	return true;
}

export async function sessionResultMetadata(session: RunSessionMetadata): Promise<{ sessionId?: string; session: import("../artifacts/result.ts").ResultSessionMetadata }> {
	if (!session.keep) return { session: { requested: false, disposition: session.reason === undefined ? "ephemeral" : "unavailable", mode: session.mode, keep: false, ...(session.reason === undefined ? {} : { reason: session.reason }) } };
	const file = await discoverSessionFile(session).catch(() => undefined);
	return {
		sessionId: session.id,
		session: { ...session, ...(file === undefined ? {} : { file }), requested: true,
			disposition: file === undefined ? "unavailable" : session.mode === "resume" ? "resumed" : "created",
			...(file === undefined ? { reason: "session_not_found" as const } : {}),
		},
	};
}
