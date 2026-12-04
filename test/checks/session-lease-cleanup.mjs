import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beginRunRecord, readRunRecord } from "../../src/artifacts/index.ts";
import { captureProcessIdentity } from "../../src/process-identity.ts";
import { prepareSubagentExecution, discardSubagentExecution } from "../../src/orchestrate/run.ts";
import { pruneSubagentRuns } from "../../src/orchestrate/prune.ts";
import { pruneStaleRunLocators, readRunLocator, writeRunLocator, awaitRunLocatorSweepForTests, removeRunLocator } from "../../src/orchestrate/run-ref.ts";
import { acquireSessionLease, releaseSessionLease, sessionDirectory, sessionIsLeased, SESSION_LEASE_FILE, withSessionLock, updateSessionLease } from "../../src/sessions/lease.ts";
import { registerSessionReference } from "../../src/sessions/continuity.ts";

const root = await mkdtemp(join(tmpdir(), "pi-subagent-session-lease-"));
const cwd = join(root, "workspace");
await mkdir(cwd);
const old = new Date(Date.now() - 45 * 86400000);
const exists = async (path) => await readFile(path).then(() => true, () => false);
const ref = (runId) => ({ cwd, runId });
const sessions = new Map();
async function seed(runId, options = {}) {
	const directory = options.directory ?? sessionDirectory("lease-parent", runId);
	const session = { mode: "fresh", keep: true, id: runId, directory, file: join(directory, `fixture_${runId}.jsonl`) };
	await mkdir(directory, { recursive: true });
	await writeFile(session.file, JSON.stringify({ type: "session", id: runId, cwd }) + "\n");
	await beginRunRecord({ ...ref(runId), mode: "single", backend: "headless", session, sessionConfig: { cwd, agent: "worker", profile: "fresh" }, attempts: [{ attemptId: "a", status: options.active ? "running" : "completed", startedAt: old.toISOString(), completedAt: options.active ? null : old.toISOString() }], startedAt: old });
	await registerSessionReference(session, ref(runId));
	await writeRunLocator({ ...ref(runId), session });
	await awaitRunLocatorSweepForTests();
	const locatorPath = join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, `${runId}.json`);
	await utimes(locatorPath, old, old);
	sessions.set(runId, session);
	return session;
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const directoryExists = (path) => lstat(path).then(() => true, () => false);
let probe;
try {
	const directory = sessionDirectory("lease-parent", "run_exclusive");
	const token = await acquireSessionLease(directory, ref("run_exclusive"));
	assert.equal(await sessionIsLeased(directory), true);
	await assert.rejects(() => acquireSessionLease(directory, ref("run_collision")), /leased/);
	await releaseSessionLease(directory, "wrong-token");
	assert.equal(await sessionIsLeased(directory), true);
	await releaseSessionLease(directory, token);
	assert.equal(await sessionIsLeased(directory), false);

	// Separate processes must compete on the same lease, not an in-memory map.
	const modulePath = new URL("../../src/sessions/lease.ts", import.meta.url).href;
	const code = `import { acquireSessionLease } from ${JSON.stringify(modulePath)}; const token = await acquireSessionLease(${JSON.stringify(directory)}, { cwd: ${JSON.stringify(cwd)}, runId: 'run_cross_process' }); console.log(token); setInterval(() => {}, 1000);`;
	probe = spawn(process.execPath, ["--input-type=module", "-e", code], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const [bytes] = await once(probe.stdout, "data");
	assert.match(bytes.toString().trim(), /^[a-f0-9]{48}$/);
	const identity = await captureProcessIdentity(probe.pid);
	await assert.rejects(() => acquireSessionLease(directory, ref("run_other")), /leased/);
	const exited = once(probe, "exit");
	probe.kill("SIGKILL");
	await exited;
	probe = undefined;
	const reclaimed = await acquireSessionLease(directory, ref("run_reclaimed"));
	assert.notEqual(reclaimed, bytes.toString().trim());
	await releaseSessionLease(directory, reclaimed);

	// E9: SIGKILL inside the short mutation mutex must not strand it forever.
	const mutexDirectory = sessionDirectory("lease-parent", "run_killed_mutex");
	probe = spawn(process.execPath, ["--input-type=module", "-e", `import { withSessionLock } from ${JSON.stringify(modulePath)}; await withSessionLock(${JSON.stringify(mutexDirectory)}, async () => { console.log('locked'); await new Promise(() => { setInterval(() => {}, 1000); }); });`], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
	assert.equal((await once(probe.stdout, "data"))[0].toString().trim(), "locked");
	const mutexExit = once(probe, "exit");
	probe.kill("SIGKILL");
	await mutexExit;
	probe = undefined;
	const recoveredMutexLease = await acquireSessionLease(mutexDirectory, ref("run_mutex_recovered"));
	await releaseSessionLease(mutexDirectory, recoveredMutexLease);

	// E9: relinquishment waits for children, not the still-live parent that finished cleanup.
	const relinquishedDirectory = sessionDirectory("lease-parent", "run_relinquished");
	const relinquished = await acquireSessionLease(relinquishedDirectory, ref("run_relinquished"));
	probe = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
	await once(probe.stdout, "data");
	const childIdentity = await captureProcessIdentity(probe.pid);
	await updateSessionLease(relinquishedDirectory, relinquished, { pid: childIdentity.pid, processGroupId: childIdentity.processGroupId, processBirthIdentity: childIdentity.birthIdentity });
	await releaseSessionLease(relinquishedDirectory, relinquished);
	assert.equal(JSON.parse(await readFile(join(relinquishedDirectory, SESSION_LEASE_FILE), "utf8")).relinquished, true);
	await assert.rejects(() => acquireSessionLease(relinquishedDirectory, ref("run_children_still_live")), /leased/);
	const childExit = once(probe, "exit");
	probe.kill("SIGKILL");
	await childExit;
	probe = undefined;
	const afterChildren = await acquireSessionLease(relinquishedDirectory, ref("run_children_dead"));
	await releaseSessionLease(relinquishedDirectory, afterChildren);

	// A dead owner is insufficient while an owned child/group is still alive.
	const blockedDirectory = sessionDirectory("lease-parent", "run_child_alive");
	await mkdir(blockedDirectory, { recursive: true });
	await writeFile(join(blockedDirectory, SESSION_LEASE_FILE), JSON.stringify({ token: "dead-owner", owner: identity, run: ref("run_child_alive"), children: [await captureProcessIdentity(process.pid)], groups: [] }));
	await assert.rejects(() => acquireSessionLease(blockedDirectory, ref("run_other")), /leased/);
	await writeFile(join(blockedDirectory, SESSION_LEASE_FILE), "{broken");
	await assert.rejects(() => acquireSessionLease(blockedDirectory, ref("run_other")), /cannot be proven dead/);
	assert.equal(await sessionIsLeased(blockedDirectory), true);
	const unsafe = sessionDirectory("lease-parent", "run_symlink");
	await symlink(cwd, unsafe);
	await assert.rejects(() => acquireSessionLease(unsafe, ref("run_unsafe")), /symlinks/);
	await assert.rejects(() => acquireSessionLease(resolve(root, "outside"), ref("run_unsafe")), /outside/);

	const removed = await seed("run_prune_kept");
	const active = await seed("run_prune_active", { active: true });
	const leased = await seed("run_prune_leased");
	const lease = await acquireSessionLease(leased.directory, ref("run_prune_leased"));
	const pruned = await pruneSubagentRuns({ cwd, keep: 0, yes: true });
	assert.ok(pruned.deletedRunIds.includes("run_prune_kept"));
	assert.ok(pruned.skippedActive.includes("run_prune_active"));
	assert.ok(pruned.skippedActive.includes("run_prune_leased"));
	assert.equal(await exists(removed.file), false);
	assert.equal(await exists(active.file), true);
	assert.equal(await exists(leased.file), true);
	assert.equal(await readRunLocator("run_prune_kept"), null);
	await releaseSessionLease(leased.directory, lease);

	// Pruning one link must not break a retained later resume of the same file.
	const chain = await seed("run_chain_first");
	await beginRunRecord({ ...ref("run_chain_second"), mode: "single", backend: "headless", session: { ...chain, mode: "resume", resumedFrom: "run_chain_first" }, sessionConfig: { cwd, agent: "worker", profile: "fresh" }, attempts: [{ attemptId: "a", status: "completed", completedAt: new Date().toISOString() }] });
	await registerSessionReference(chain, ref("run_chain_second"));
	const partial = await pruneSubagentRuns({ cwd, keep: 1, yes: true });
	assert.ok(partial.deletedRunIds.includes("run_chain_first"));
	assert.ok(!partial.deletedRunIds.includes("run_chain_second"));
	assert.equal(await exists(chain.file), true);
	await pruneSubagentRuns({ cwd, keep: 0, yes: true });
	assert.equal(await exists(chain.file), false);

	const swept = await seed("run_sweep_terminal");
	const sweepActive = await seed("run_sweep_active", { active: true });
	const sweepLeased = await seed("run_sweep_leased");
	const sweepLease = await acquireSessionLease(sweepLeased.directory, ref("run_sweep_leased"));
	const count = await pruneStaleRunLocators();
	assert.ok(count >= 1);
	assert.equal(await exists(swept.file), false);
	assert.equal(await readRunLocator("run_sweep_terminal"), null);
	assert.equal(await exists(sweepActive.file), true);
	assert.equal(await readRunLocator("run_sweep_active"), null, "expired non-terminal locator is removed without session cleanup");
	assert.equal(await exists(sweepLeased.file), true);
	assert.ok(await readRunLocator("run_sweep_leased"));
	await releaseSessionLease(sweepLeased.directory, sweepLease);
	await pruneStaleRunLocators();
	assert.equal(await exists(sweepLeased.file), false);
	assert.equal((await readRunRecord(ref("run_sweep_terminal"))).status, "completed", "locator retention does not delete run artifacts");

	// E13: unreadable stale records lose their index only; their session is untouched.
	for (const [runId, contents] of [["run_sweep_unreadable", "{broken"], ["run_sweep_invalid_shape", "{}"]]) {
		const unreadable = await seed(runId);
		await writeFile(join(cwd, ".pi/agent/runs", runId, "run.json"), contents);
		await assert.rejects(() => readRunRecord(ref(runId)));
		assert.equal(await removeRunLocator(runId), false, "direct cleanup must refuse existing invalid records");
		await pruneStaleRunLocators();
		assert.equal(await readRunLocator(runId), null);
		assert.equal(await exists(unreadable.file), true);
	}
	// An examination budget applies even when none of the visited entries can be deleted.
	const indexBefore = process.env.PI_SUBAGENT_RUN_INDEX_DIR;
	process.env.PI_SUBAGENT_RUN_INDEX_DIR = join(root, "bounded-index");
	try {
		await mkdir(process.env.PI_SUBAGENT_RUN_INDEX_DIR);
		for (let i = 0; i < 4; i += 1) {
			const path = join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, `run_bounded_${i}.json`);
			await writeFile(path, "{}");
			await utimes(path, old, old);
		}
		assert.equal(await pruneStaleRunLocators({ maxEntries: 0 }), 0);
		assert.equal(await pruneStaleRunLocators({ maxEntries: 2, maxDeletes: 500 }), 2);
		await rm(process.env.PI_SUBAGENT_RUN_INDEX_DIR, { recursive: true });
		await mkdir(process.env.PI_SUBAGENT_RUN_INDEX_DIR);
		// Start a fresh cursor after exhausting the previous one.
		await pruneStaleRunLocators();
		for (let i = 0; i < 5; i += 1) await mkdir(join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, `prefix-${i}`));
		const late = join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, "run_after_prefix.json");
		await writeFile(late, "{}");
		await utimes(late, old, old);
		for (let i = 0; i < 4; i += 1) await pruneStaleRunLocators({ maxEntries: 2 });
		assert.equal(await exists(late), false, "bounded sweeps advance beyond non-deletable entries");
	} finally { process.env.PI_SUBAGENT_RUN_INDEX_DIR = indexBefore; }

	// E8: changing roots skips session cleanup, but still prunes local runs and locators.
	const foreignPrune = await seed("run_foreign_prune");
	const foreignSweep = await seed("run_foreign_sweep");
	const rootBefore = process.env.PI_SUBAGENT_SESSION_ROOT;
	process.env.PI_SUBAGENT_SESSION_ROOT = join(root, "another-session-root");
	try {
		const warnings = [];
		assert.equal(await removeRunLocator("run_foreign_sweep", { onWarning: (warning) => warnings.push(warning) }), true);
		assert.equal(warnings.length, 1);
		const pruned = await pruneSubagentRuns({ cwd, keep: 0, yes: true });
		assert.ok(pruned.deletedRunIds.includes("run_foreign_prune"));
		assert.ok(pruned.warnings.some((warning) => warning.runId === "run_foreign_prune"));
		assert.deepEqual(pruned.deleteErrors, []);
		assert.equal(await readRunLocator("run_foreign_prune"), null);
		assert.equal(await exists(foreignPrune.file), true);
		assert.equal(await exists(foreignSweep.file), true);
	} finally { process.env.PI_SUBAGENT_SESSION_ROOT = rootBefore; }
	// Last reference removal removes the now-empty run and parent bucket too.
	const bucket = sessionDirectory("empty-bucket", "run_empty_bucket");
	await seed("run_empty_bucket", { directory: bucket });
	await pruneSubagentRuns({ cwd, keep: 0, yes: true });
	assert.equal(await directoryExists(bucket), false);
	assert.equal(await directoryExists(join(bucket, "..")), false);

	// E16: real prune/resume contention on the same mutex, not an uncontended lease query.
	const race = await seed("run_sweep_race");
	const lockfile = createRequire(import.meta.url)("proper-lockfile");
	const originalLock = lockfile.lock;
	const lockPath = join(process.env.PI_SUBAGENT_SESSION_ROOT, ".locks", `${createHash("sha256").update(resolve(race.directory)).digest("hex")}.lock`);
	let contenders = 0;
	let launch;
	let pruning;
	let launchSettled = false;
	let pruneSettled = false;
	try {
		await withSessionLock(race.directory, async () => {
			lockfile.lock = (...args) => {
				if (args[0] === lockPath) contenders += 1;
				return originalLock(...args);
			};
			launch = prepareSubagentExecution({ cwd, input: { task: "racing resume", session: { mode: "resume", runId: "run_sweep_race" } } }).then((value) => { launchSettled = true; return { value }; }, (error) => { launchSettled = true; return { error }; });
			pruning = pruneSubagentRuns({ cwd, keep: 0, yes: true }).then((value) => { pruneSettled = true; return value; });
			for (let i = 0; i < 400 && contenders < 2; i += 1) await sleep(10);
			assert.ok(contenders >= 2, "both paths attempted the held mutation mutex");
			assert.equal(launchSettled, false);
			assert.equal(pruneSettled, false);
		});
		const [launched, pruned] = await Promise.all([launch, pruning]);
		if (launched.value) {
			assert.equal(pruned.deletedRunIds.includes("run_sweep_race"), false);
			assert.equal(await exists(race.file), true);
			await discardSubagentExecution(launched.value);
		} else {
			assert.match(launched.error.message, /disappeared/);
			assert.ok(pruned.deletedRunIds.includes("run_sweep_race"));
			assert.equal(await directoryExists(race.directory), false);
		}
	} finally { lockfile.lock = originalLock; }
	console.log(JSON.stringify({ name: "check-session-lease-cleanup", status: "completed", checks: ["exclusive", "cross-process", "dead-owner-reclaim", "live-child", "unknown-owner", "symlink-refusal", "prune", "resume-chain", "30-day-sweep"] }));
} finally {
	if (probe !== undefined) { const exited = once(probe, "exit"); probe.kill("SIGKILL"); await exited; }
	await rm(root, { recursive: true, force: true });
}
