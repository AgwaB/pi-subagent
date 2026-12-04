import assert from "node:assert/strict";
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { runSubagent as runEngine, waitForSubagent } from "../../src/api.ts";
import { readRunRecord } from "../../src/artifacts/index.ts";
import { startAsyncSubagentRun } from "../../src/orchestrate/async.ts";
import { discardPreparedSession, discardSubagentExecution, prepareSubagentExecution } from "../../src/orchestrate/run.ts";
import { pruneSubagentRuns } from "../../src/orchestrate/prune.ts";
import { readSessionState } from "../../src/sessions/continuity.ts";
import { acquireSessionLease, releaseSessionLease, sessionDirectory, sessionIsLeased } from "../../src/sessions/lease.ts";
import { buildPiArgv, resultSessionMetadata } from "../../src/runners/headless-model.ts";

const root = await mkdtemp(join(tmpdir(), "pi-subagent-session-regressions-"));
const cwd = join(root, "workspace");
const previous = { PATH: process.env.PATH, log: process.env.PI_SUBAGENT_SESSION_TEST_LOG, delay: process.env.PI_SUBAGENT_DURABLE_WORKER_START_DELAY_MS };
const exists = (path) => lstat(path).then(() => true, () => false);
const refs = (session) => readdir(join(session.directory, ".runs"));
const readRecord = (result) => readRunRecord({ cwd, runId: result.runId });
const recordPath = (runId) => join(cwd, ".pi/agent/runs", runId, "run.json");
const log = join(root, "argv.jsonl");
const last = async () => { const entry = JSON.parse((await readFile(log, "utf8")).trim().split("\n").at(-1)); assert.equal(entry.backend, "headless-fixture"); return entry; };
async function runSubagent(options) {
	const result = await runEngine({ backend: "headless", ...options });
	assert.equal(result.backend, "headless");
	if (!options.async) assert.equal((await last()).args.at(-1).endsWith(options.task), true, "offline fixture actually ran this task");
	return result;
}
const flag = (args, name) => args[args.indexOf(name) + 1];
const originalList = SessionManager.list;
const sandboxMethods = ["initialize", "isSupportedPlatform", "checkDependencies", "wrapWithSandboxArgv", "cleanupAfterCommand", "reset"];
const originals = Object.fromEntries(sandboxMethods.map((key) => [key, SandboxManager[key]]));
try {
	await mkdir(cwd, { recursive: true });
	const bin = join(root, "bin");
	await mkdir(bin);
	await copyFile(new URL("../fixtures/session-pi.mjs", import.meta.url), join(bin, "pi"));
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${previous.PATH}`;
	process.env.PI_SUBAGENT_SESSION_TEST_LOG = log;

	// E1: same legacy argv and pre-launch disposition as HEAD; never reserve engine storage.
	SessionManager.list = async (listedCwd) => {
		assert.equal(listedCwd, await realpath(cwd));
		return await exists(join(cwd, ".fixture-sessions/fixture_legacy-id.jsonl")) ? [{ id: "legacy-id" }] : [];
	};
	const legacy1 = await runSubagent({ cwd, backend: "headless", task: "Remember PLUM-42", sessionId: "legacy-id" });
	assert.equal(legacy1.metadata.session.disposition, "created");
	const legacy2 = await runSubagent({ cwd, backend: "headless", task: "Continue", sessionId: "legacy-id" });
	assert.equal(legacy2.metadata.session.disposition, "resumed");
	assert.equal((await last()).inherited, true);
	for (const result of [legacy1, legacy2]) {
		assert.equal(await exists(sessionDirectory(undefined, result.runId)), false);
		assert.equal((await readRecord(result)).session.directory, undefined);
	}
	const legacyArgs = (await last()).args;
	assert.equal(flag(legacyArgs, "--session-id"), "legacy-id");
	for (const flag of ["--session-dir", "--session", "--no-session"]) assert.equal(legacyArgs.includes(flag), false);
	SessionManager.list = async () => { throw new Error("fixture store unavailable"); };
	assert.equal((await resultSessionMetadata(cwd, "legacy-id")).session.reason, "session_store_error");
	SessionManager.list = undefined;
	assert.equal((await resultSessionMetadata(cwd, "legacy-id")).session.reason, "resume_unsupported");
	SessionManager.list = originalList;

	// E5/E10/E14: Pi-shaped deltas, no ambient tools pin, observed model replaces selector.
	const fresh = await runSubagent({ cwd, backend: "headless", task: "Remember PLUM-42", model: "fake/selector*" });
	const source = await readRecord(fresh);
	assert.equal(source.sessionConfig.model, "fake/observed");
	assert.equal(source.sessionConfig.tools, undefined);
	assert.deepEqual((await readSessionState(source.session.file)).tools, ["edit", "read"]);
	delete source.session.file; // Crash after Pi flush but before finalizing either file or model.
	source.sessionConfig.model = "fake/selector*";
	await writeFile(recordPath(fresh.runId), JSON.stringify(source));
	const recovered = await runSubagent({ cwd, task: "--follow-up", session: { mode: "resume", runId: fresh.runId } });
	assert.equal(recovered.status, "completed");
	assert.equal(flag((await last()).args, "--session"), fresh.metadata.session.file);
	assert.equal(flag((await last()).args, "--model"), "fake/observed");
	assert.equal((await last()).args.includes("--tools"), false);
	assert.equal((await last()).args.includes("--no-tools"), false);

	// E4: exercise actual runner sandbox wiring with an offline wrapper (not OS enforcement).
	const policies = [];
	SandboxManager.initialize = async (config) => { policies.push(config.network.allowedDomains); };
	SandboxManager.isSupportedPlatform = () => true;
	SandboxManager.checkDependencies = () => ({ warnings: [], errors: [] });
	SandboxManager.wrapWithSandboxArgv = async (command) => ({ argv: ["/bin/sh", "-c", command], env: {} });
	SandboxManager.cleanupAfterCommand = () => {};
	SandboxManager.reset = async () => {};
	const sandbox = { allowedDomains: ["example.invalid"] };
	const confined = await runSubagent({ cwd, backend: "headless", task: "confined fixture", sandbox });
	assert.equal(confined.status, "completed");
	assert.deepEqual((await readRecord(confined)).sessionConfig.sandbox, sandbox);
	const inherited = await runSubagent({ cwd, task: "continue confined", session: { mode: "resume", runId: confined.runId } });
	assert.equal(inherited.sandbox.enabled, true);
	assert.deepEqual(inherited.sandbox.allowedDomains, sandbox.allowedDomains);
	assert.deepEqual(policies, [sandbox.allowedDomains, sandbox.allowedDomains]);
	const override = await runSubagent({ cwd, task: "explicit override", sandbox: false, session: { mode: "resume", runId: confined.runId } });
	assert.equal(override.sandbox.enabled, false);
	assert.equal(Boolean((await readRecord(override)).sessionConfig.sandbox), false);

	// E7: dispatch pins complete lines before a delayed durable worker starts.
	const parentFile = join(root, "parent.jsonl");
	const parentText = [
		{ type: "session", version: 3, id: "parent", cwd },
		{ type: "model_change", id: "p1", parentId: null, provider: "fake", modelId: "parent" },
		{ type: "message", id: "p2", parentId: "p1", message: { role: "user", content: "PLUM-42 at dispatch" } },
	].map((value) => JSON.stringify(value)).join("\n") + "\n";
	await writeFile(parentFile, parentText + '{"torn":');
	process.env.PI_SUBAGENT_DURABLE_WORKER_START_DELAY_MS = "600";
	const fork = await runSubagent({ cwd, async: true, task: "fork snapshot", parentSessionFile: parentFile, session: { mode: "fork" } });
	const pendingFork = await readRecord(fork);
	assert.equal(await readFile(pendingFork.session.forkSnapshot, "utf8"), parentText);
	await writeFile(parentFile, parentText);
	await appendFile(parentFile, JSON.stringify({ type: "message", id: "p3", parentId: "p2", message: { role: "user", content: "LATER TURN" } }) + "\n");
	const waited = await waitForSubagent({ cwd, runId: fork.runId, timeoutMs: 30000, pollIntervalMs: 50 });
	assert.equal(waited.snapshot.status, "completed");
	const forkRecord = await readRecord(fork);
	assert.equal(forkRecord.session.forkedFrom, parentFile);
	assert.equal(await readFile(forkRecord.session.forkSnapshot, "utf8"), parentText);
	assert.equal(flag((await last()).args, "--fork"), forkRecord.session.forkSnapshot);
	delete process.env.PI_SUBAGENT_DURABLE_WORKER_START_DELAY_MS;

	// E8: rollback on workspace, attempt/artifact preparation and async launcher failures.
	for (const [runId, extra] of [["run_bad_worktree", { worktree: true }], ["run_bad_store", { runsDir: "blocked-runs" }]]) {
		await writeFile(join(cwd, "blocked-runs"), "not a directory");
		await assert.rejects(() => prepareSubagentExecution({ cwd, runId, input: { backend: "headless", task: "not launched", parentSessionId: runId, ...extra } }));
		const directory = sessionDirectory(runId, runId);
		assert.equal(await exists(directory), false);
		assert.equal(await exists(dirname(directory)), false);
	}
	await assert.rejects(() => startAsyncSubagentRun({ cwd, backend: "headless", runId: "run_bad_async", input: { backend: "headless", task: "not launched", runsDir: "blocked-runs", parentSessionId: "async-rollback" } }));
	assert.equal(await exists(sessionDirectory("async-rollback", "run_bad_async")), false);
	const before = await refs(source.session);
	await assert.rejects(() => prepareSubagentExecution({ cwd, runId: "run_bad_resume_store", input: { task: "not launched", runsDir: "blocked-runs", session: { mode: "resume", runId: fresh.runId } } }));
	assert.deepEqual((await refs(source.session)).sort(), before.sort());
	await assert.rejects(() => startAsyncSubagentRun({ cwd, backend: "headless", runId: "run_bad_async_resume", input: { task: "not launched", runsDir: "blocked-runs", session: { mode: "resume", runId: fresh.runId } } }));
	assert.deepEqual((await refs(source.session)).sort(), before.sort());
	const prepared = await prepareSubagentExecution({ cwd, input: { task: "discarded resume", session: { mode: "resume", runId: fresh.runId } } });
	assert.ok((await refs(source.session)).includes(`${prepared.runId}.json`));
	await discardSubagentExecution(prepared);
	assert.deepEqual((await refs(source.session)).sort(), before.sort());
	// If a different resume wins the release/unregister gap, rollback must still drop its own ref.
	const superseded = await prepareSubagentExecution({ cwd, input: { task: "discard gap", session: { mode: "resume", runId: fresh.runId } } });
	await releaseSessionLease(source.session.directory, superseded.sessionLaunch.leaseToken);
	const competing = await acquireSessionLease(source.session.directory, { cwd, runId: "run_competing_resume" });
	try {
		await discardSubagentExecution(superseded);
		assert.deepEqual((await refs(source.session)).sort(), before.sort());
		assert.equal(await sessionIsLeased(source.session.directory), true);
		assert.equal(await exists(fresh.metadata.session.file), true);
	} finally { await releaseSessionLease(source.session.directory, competing); }

	// Source disappeared between discovery and reservation; the recreated directory is removed.
	const vanished = sessionDirectory("vanished-parent", "run_vanished");
	await assert.rejects(() => prepareSubagentExecution({ cwd, runId: "run_vanished_resume", input: { backend: "headless", task: "not launched" }, sessionLaunch: { session: { mode: "resume", keep: true, id: "run_vanished", directory: vanished, file: join(vanished, "gone.jsonl") }, config: { cwd, agent: "worker", profile: "fresh" } } }), /disappeared/);
	assert.equal(await exists(vanished), false);
	assert.equal(await exists(dirname(vanished)), false);

	// E6: even in-process serialized launch consumption invokes the runtime guard.
	await assert.rejects(() => prepareSubagentExecution({ cwd, input: { backend: "headless", task: "invalid launch" }, sessionLaunch: { session: { mode: "fresh", keep: false, directory: "/invalid-grant" }, config: { cwd, agent: "worker", profile: "fresh" } } }), /unkept session/);
	// E12: arbitrary trusted parent ids get deterministic, safe buckets, not refusals.
	for (const parentSessionId of ["wf:node-1", "team/a", ".hidden", "../escape", "a".repeat(256)]) {
		const result = await runSubagent({ cwd, backend: "headless", task: "unsafe parent bucket", parentSessionId });
		assert.equal(result.status, "completed");
		assert.match(dirname(result.metadata.session.directory).split("/").at(-1), /^parent-[a-f0-9]{24}$/u);
		assert.equal(result.metadata.session.directory, sessionDirectory(parentSessionId, result.runId));
	}
	// Fresh discard also cleans the parent bucket, without affecting successful references.
	const discarded = await prepareSubagentExecution({ cwd, input: { backend: "headless", task: "discarded fresh", parentSessionId: "discard-bucket" } });
	await discardPreparedSession(discarded.sessionLaunch, discarded.runId);
	assert.equal(await exists(dirname(discarded.sessionLaunch.session.directory)), false);
	await discardSubagentExecution(discarded);
	assert.equal(buildPiArgv({ agent: "worker", task: "legacy", sessionId: "legacy" }).includes("--session-dir"), false);
	const pruned = await pruneSubagentRuns({ cwd, keep: 0, yes: true });
	assert.deepEqual(pruned.deleteErrors, []);
	assert.equal(await exists(fresh.metadata.session.file), false, "discard did not leave an immortal resume reference");
	console.log(JSON.stringify({ name: "check-session-regressions", status: "completed", fixes: ["E1", "E4", "E5", "E6", "E7", "E8", "E10", "E12", "E14", "F8", "F10"] }));
} finally {
	SessionManager.list = originalList;
	Object.assign(SandboxManager, originals);
	process.env.PATH = previous.PATH;
	for (const [key, value] of [["PI_SUBAGENT_SESSION_TEST_LOG", previous.log], ["PI_SUBAGENT_DURABLE_WORKER_START_DELAY_MS", previous.delay]]) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	await rm(root, { recursive: true, force: true });
}
