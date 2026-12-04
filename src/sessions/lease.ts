import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { lstat, mkdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { captureProcessIdentity, inspectProcessGroup, verifyProcessIdentity, type ProcessIdentity } from "../process-identity.ts";
import type { ProcessMetadata, ResultTmuxMetadata, RunRef } from "../artifacts/index.ts";
import { reconcileSessionReferences } from "./references.ts";

const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
	lock(path: string, options: Record<string, unknown>): Promise<() => Promise<void>>;
};
// A random token inside the mutex directory detects a recreated lock even when
// the filesystem reuses its inode. proper-lockfile removes the lock with rmdir,
// so drop the token first to keep release and stale takeover working.
const LOCK_TOKEN_FILE = "owner.token";
const lockFs = {
	...nodeFs,
	rmdir(path: string, callback: (error: NodeJS.ErrnoException | null) => void): void {
		nodeFs.rm(join(path, LOCK_TOKEN_FILE), { force: true }, () => nodeFs.rmdir(path, callback));
	},
	rmdirSync(path: string): void {
		nodeFs.rmSync(join(path, LOCK_TOKEN_FILE), { force: true });
		nodeFs.rmdirSync(path);
	},
};
const SAFE_COMPONENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;
export const SESSION_LEASE_FILE = ".lease.json";

export class SessionValidationError extends Error {
	readonly failureKind = "validation" as const;
}

export function sessionRoot(): string {
	return resolve(process.env.PI_SUBAGENT_SESSION_ROOT || join(homedir(), ".pi", "agent", "subagent-sessions"));
}

export function sessionDirectory(parentSessionId: string | undefined, runId: string): string {
	if (!SAFE_COMPONENT.test(runId)) throw new SessionValidationError("session runId is not a safe path component.");
	const parent = parentSessionId === undefined ? "no-parent" : SAFE_COMPONENT.test(parentSessionId) && Buffer.byteLength(parentSessionId, "utf8") <= 128
		? parentSessionId : `parent-${createHash("sha256").update(parentSessionId).digest("hex").slice(0, 24)}`;
	return join(sessionRoot(), parent, runId);
}

export function isSessionDirectoryInRoot(directory: string): boolean {
	const parts = relative(sessionRoot(), resolve(directory)).split(/[\\/]/u);
	return parts.length === 2 && parts.every((part) => SAFE_COMPONENT.test(part));
}

/** Never follow a stored location (or a symlinked bucket) outside the session root. */
export async function assertSessionDirectory(directory: string): Promise<void> {
	if (!isSessionDirectoryInRoot(directory))
		throw new SessionValidationError("session directory is outside the engine session root.");
	for (const path of [sessionRoot(), dirname(directory), directory]) {
		const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (info !== null && (!info.isDirectory() || info.isSymbolicLink()))
			throw new SessionValidationError("session directory must not traverse symlinks.");
	}
}

const sessionLockContext = new AsyncLocalStorage<{ directory: string; check: () => Promise<void> }>();

/** Check the actual mutex generation as well as the timer's compromise notification. */
export async function assertSessionLockHeld(directory: string): Promise<void> {
	const held = sessionLockContext.getStore();
	if (held === undefined || held.directory !== resolve(directory)) throw new SessionValidationError("session mutation requires its lock.");
	await held.check();
}

export async function withSessionLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
	await assertSessionDirectory(directory);
	const lockPath = join(sessionRoot(), ".locks", `${createHash("sha256").update(resolve(directory)).digest("hex")}.lock`);
	await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
	// Short mutation mutex with a heartbeat: a killed holder cannot strand the session.
	// The identity-fenced session lease below remains the long-running ownership gate.
	let compromised = false;
	const release = await lockfile.lock(lockPath, {
		realpath: false, lockfilePath: lockPath, stale: 5000, fs: lockFs,
		onCompromised: () => { compromised = true; }, // Never throw from a heartbeat timer into the host.
		update: 1000, retries: { retries: 300, factor: 1, minTimeout: 25, maxTimeout: 25 },
	});
	const token = randomBytes(16).toString("hex");
	const tokenPath = join(lockPath, LOCK_TOKEN_FILE);
	try {
		const acquired = await lstat(lockPath);
		await writeFile(tokenPath, token, { flag: "wx", mode: 0o600 });
		// Restore the mtime proper-lockfile recorded, or its heartbeat sees a foreign update.
		await utimes(lockPath, acquired.atime, acquired.mtime);
	} catch (error) {
		await release().catch(() => undefined);
		throw error;
	}
	const identity = await lstat(lockPath);
	const check = async () => {
		const current = await lstat(lockPath).catch(() => null);
		const currentToken = await readFile(tokenPath, "utf8").catch(() => null);
		if (current === null || current.dev !== identity.dev || current.ino !== identity.ino || currentToken !== token) compromised = true;
		if (compromised) throw new SessionValidationError("session mutation lock was compromised; retry the operation.");
	};
	try {
		return await sessionLockContext.run({ directory: resolve(directory), check }, async () => {
			await check();
			const result = await fn();
			await check();
			return result;
		});
	} finally {
		// A stale holder must never remove a successor's mutex.
		await check().catch(() => undefined);
		if (!compromised) await release();
	}
}

interface SessionLease {
	token: string;
	owner: ProcessIdentity;
	run: RunRef;
	children: ProcessIdentity[];
	groups: number[];
	/** Owner finished cleanup; only outstanding children now prevent reclamation. */
	relinquished?: boolean;
}

function isIdentity(value: unknown): value is ProcessIdentity {
	if (typeof value !== "object" || value === null) return false;
	const identity = value as Partial<ProcessIdentity>;
	return Number.isSafeInteger(identity.pid) && Number(identity.pid) > 0 &&
		Number.isSafeInteger(identity.processGroupId) && Number(identity.processGroupId) > 0 &&
		typeof identity.birthIdentity === "string" && identity.birthIdentity.length > 0;
}

async function readLease(directory: string): Promise<SessionLease | null> {
	try {
		const raw: unknown = JSON.parse(await readFile(join(directory, SESSION_LEASE_FILE), "utf8"));
		if (typeof raw !== "object" || raw === null) throw new Error("invalid lease");
		const lease = raw as SessionLease;
		if (!isIdentity(lease.owner) || typeof lease.token !== "string" || !Array.isArray(lease.children) ||
			!lease.children.every(isIdentity) || !Array.isArray(lease.groups) ||
			!lease.groups.every((group) => Number.isSafeInteger(group) && group > 0) ||
			(lease.relinquished !== undefined && typeof lease.relinquished !== "boolean")) throw new Error("invalid lease");
		return lease;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new SessionValidationError("session lease is unreadable; ownership cannot be proven dead.");
	}
}

async function childrenDead(lease: SessionLease): Promise<boolean> {
	for (const child of lease.children) {
		const state = await verifyProcessIdentity(child);
		if (state !== "dead" && state !== "mismatch") return false;
	}
	return lease.groups.every((group) => inspectProcessGroup(group) === "dead");
}

async function leaseDead(lease: SessionLease): Promise<boolean> {
	if (lease.relinquished === true) return await childrenDead(lease);
	const owner = await verifyProcessIdentity(lease.owner);
	return (owner === "dead" || owner === "mismatch") && await childrenDead(lease);
}

async function writeLease(directory: string, lease: SessionLease): Promise<void> {
	const path = join(directory, SESSION_LEASE_FILE);
	const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
	await writeFile(temp, `${JSON.stringify(lease)}\n`, { mode: 0o600 });
	await assertSessionLockHeld(directory);
	await rename(temp, path);
}

export async function acquireSessionLease(directory: string, run: RunRef): Promise<string> {
	const owner = await captureProcessIdentity(process.pid);
	return await withSessionLock(directory, async () => {
		const previous = await readLease(directory);
		if (previous !== null && !await leaseDead(previous))
			throw new SessionValidationError("session is leased by a live or unverifiable run; wait for it to finish before resuming.");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await reconcileSessionReferences(directory);
		const token = randomBytes(24).toString("hex");
		await writeLease(directory, { token, owner, run, children: [], groups: [] });
		return token;
	});
}

/** The authenticated durable worker takes over its launcher's reserved lease. */
export async function claimSessionLease(directory: string, token: string, run: RunRef): Promise<void> {
	const owner = await captureProcessIdentity(process.pid);
	await withSessionLock(directory, async () => {
		const lease = await readLease(directory);
		if (lease === null || lease.token !== token || lease.run.runId !== run.runId)
			throw new SessionValidationError("durable session lease reservation was lost.");
		await writeLease(directory, { ...lease, owner, run, relinquished: false });
	});
}

export async function handoffSessionLease(directory: string, token: string, owner: ProcessIdentity): Promise<void> {
	await withSessionLock(directory, async () => {
		const lease = await readLease(directory);
		if (lease === null || lease.token !== token) return; // Worker may already have finished.
		await writeLease(directory, { ...lease, owner });
	});
}

export async function updateSessionLease(directory: string, token: string, process?: ProcessMetadata, tmux?: ResultTmuxMetadata): Promise<void> {
	await withSessionLock(directory, async () => {
		const lease = await readLease(directory);
		if (lease === null || lease.token !== token) throw new SessionValidationError("session lease ownership was lost.");
		const candidates = process === undefined ? [] : [{ pid: process.pid, processGroupId: process.processGroupId, birthIdentity: process.processBirthIdentity }];
		for (const prefix of ["launch", "server", "pane"] as const) {
			if (tmux !== undefined) candidates.push({ pid: tmux[`${prefix}Pid`] ?? undefined, processGroupId: tmux[`${prefix}ProcessGroupId`] ?? undefined, birthIdentity: tmux[`${prefix}ProcessBirthIdentity`] ?? undefined });
		}
		for (const child of candidates) {
			if (!isIdentity(child)) continue;
			if (!lease.children.some((item) => item.pid === child.pid && item.birthIdentity === child.birthIdentity)) lease.children.push(child);
			if (!lease.groups.includes(child.processGroupId)) lease.groups.push(child.processGroupId);
		}
		await writeLease(directory, lease);
	});
}

export async function releaseSessionLease(directory: string, token: string): Promise<void> {
	await withSessionLock(directory, async () => {
		const lease = await readLease(directory);
		if (lease === null || lease.token !== token) return;
		if (lease.owner.pid !== process.pid && !await leaseDead(lease)) return;
		// Retain the child fence, but do not pin it to the long-lived parent forever.
		if (!await childrenDead(lease)) {
			await writeLease(directory, { ...lease, relinquished: true });
			return;
		}
		await assertSessionLockHeld(directory);
		await rm(join(directory, SESSION_LEASE_FILE), { force: true });
	});
}

/** Called under the same mutation lock as acquire/release. Unknown means locked. */
export async function sessionIsLeased(directory: string): Promise<boolean> {
	try {
		const lease = await readLease(directory);
		return lease !== null && !await leaseDead(lease);
	} catch { return true; }
}
