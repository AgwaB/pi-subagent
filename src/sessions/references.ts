import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readRunRecord, type RunRef } from "../artifacts/registry.ts";
import { captureProcessIdentity, verifyProcessIdentity, type ProcessIdentity } from "../process-identity.ts";
import { assertSessionLockHeld } from "./lease.ts";

interface SessionReference extends RunRef {
	provisional?: boolean;
	owner?: ProcessIdentity;
}

/** Caller holds the session mutation lock. Never downgrade a committed reference. */
export async function writeSessionReference(directory: string, ref: RunRef, provisional: boolean): Promise<void> {
	const refs = join(directory, ".runs");
	await mkdir(refs, { recursive: true, mode: 0o700 });
	const path = join(refs, `${ref.runId}.json`);
	if (provisional) {
		const existing = await readFile(path, "utf8").catch(() => undefined);
		if (existing !== undefined && JSON.parse(existing).provisional !== true) return;
	}
	const value: SessionReference = { cwd: ref.cwd, runId: ref.runId, runsDir: ref.runsDir, ...(provisional ? { provisional: true, owner: await captureProcessIdentity(process.pid) } : {}) };
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
	await assertSessionLockHeld(directory);
	await rename(temp, path);
}

/** Caller holds the session lock. Unknown records/owners remain conservative fences. */
export async function reconcileSessionReferences(directory: string): Promise<void> {
	const refs = join(directory, ".runs");
	for (const name of await readdir(refs).catch(() => [] as string[])) {
		// No writer can still own a staging file while this mutation lock is held.
		if (name.endsWith(".tmp")) { await assertSessionLockHeld(directory); await rm(join(refs, name), { force: true }); continue; }
		if (!name.endsWith(".json")) continue;
		try {
			const ref: SessionReference = JSON.parse(await readFile(join(refs, name), "utf8"));
			if (ref.provisional !== true) continue;
			const record = await readRunRecord(ref);
			if (record?.session?.directory !== undefined && resolve(record.session.directory) === resolve(directory)) {
				await writeSessionReference(directory, ref, false);
				continue;
			}
			// A live launcher may not have committed its record yet.
			if (ref.owner === undefined) continue;
			const owner = await verifyProcessIdentity(ref.owner);
			if (owner === "dead" || owner === "mismatch") {
				await assertSessionLockHeld(directory);
				await rm(join(refs, name), { force: true });
			}
		} catch { /* Invalid records and unverifiable owners must not permit deletion. */ }
	}
}
