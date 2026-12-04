import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSubagent as runPublic, SubagentValidationError } from "../../api.mjs";
import { runSubagent, waitForSubagent } from "../../src/api.ts";
import { readRunRecord } from "../../src/artifacts/index.ts";
import { onRunLocatorWritten, pruneStaleRunLocators } from "../../src/orchestrate/run-ref.ts";
import { discardParallelTaskPlans, prepareParallelTaskPlans } from "../../src/orchestrate/run.ts";
import { pruneSubagentRuns } from "../../src/orchestrate/prune.ts";
import { resolveDurableWorkerPayload, writeDurableWorkerPayload } from "../../src/durable-worker-payload.ts";
import { snapshotForkSession } from "../../src/sessions/continuity.ts";
import { acquireSessionLease, releaseSessionLease, sessionDirectory } from "../../src/sessions/lease.ts";
import { runInlineModel } from "../../src/runners/inline.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "pi-subagent-round-two-")));
const cwd = join(root, "workspace");
const originalCwd = process.cwd();
const previous = { PATH: process.env.PATH, log: process.env.PI_SUBAGENT_SESSION_TEST_LOG, offline: process.env.PI_SUBAGENT_OFFLINE_CHECK };
const log = join(root, "fixture.jsonl");
const entries = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
const exists = (path) => lstat(path).then(() => true, () => false);
const record = (result) => readRunRecord({ cwd, runId: result.runId });
const flag = (args, name) => args[args.indexOf(name) + 1];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check) { for (let i = 0; i < 400; i += 1) { if (await check()) return; await sleep(20); } throw new Error("fixture wait timed out"); }
async function terminal(result) {
	const waited = await waitForSubagent({ cwd, runId: result.runId, timeoutMs: 30000, pollIntervalMs: 25 });
	assert.equal(waited.snapshot.status, "completed", JSON.stringify(waited.snapshot));
	assert.equal(waited.snapshot.backend, "headless");
	const observed = await record(result);
	assert.ok((await entries()).some((entry) => entry.backend === "headless-fixture" && entry.args.at(-1).includes(result.runId)) || observed.session.file && (await entries()).some((entry) => entry.file === observed.session.file));
	return observed;
}
let child;
try {
	await mkdir(cwd);
	const bin = join(root, "bin");
	await mkdir(bin);
	await copyFile(new URL("../fixtures/session-pi.mjs", import.meta.url), join(bin, "pi"));
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${previous.PATH}`;
	process.env.PI_SUBAGENT_SESSION_TEST_LOG = log;
	process.env.PI_SUBAGENT_OFFLINE_CHECK = "1";

	// F1: auto resolves headless in a foreign physical cwd and stays headless in the worker.
	const durable = await runSubagent({ cwd, async: true, task: "foreign auto fixture" });
	assert.equal(durable.backend, "headless");
	const source = await terminal(durable);
	assert.ok(await exists(source.session.file));
	assert.equal(JSON.parse(await readFile(join(source.session.directory, ".runs", `${durable.runId}.json`), "utf8")).provisional, undefined);

	// F3: public API retains launched siblings after a later validation refusal.
	let partial;
	await assert.rejects(() => runPublic({ cwd, backend: "headless", async: true, concurrency: 1, tasks: [
		{ task: "WAIT-FIXTURE launched sibling" },
		{ task: "missing resume", session: { mode: "resume", runId: "run_missing" } },
	] }), (error) => {
		assert.ok(error instanceof SubagentValidationError);
		assert.equal(error.startedResults.length, 1);
		assert.deepEqual(error.startedRunIds, error.startedResults.map((result) => result.runId));
		partial = error.startedResults[0];
		return true;
	});
	await terminal(partial);

	// G1: the model-facing tool must retain the same launched-sibling accounting.
	const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
	const mod = await jiti.import("../../src/index.ts");
	let tool;
	(mod.default ?? mod)({ registerCommand() {}, registerTool(value) { tool = value; } });
	const refused = await tool.execute("partial-tool-batch", { backend: "headless", async: true, concurrency: 1, tasks: [
		{ task: "WAIT-FIXTURE launched tool sibling" },
		{ task: "missing tool resume", session: { mode: "resume", runId: "run_missing" } },
	] }, undefined, undefined, { cwd });
	assert.equal(refused.isError, true);
	const compact = JSON.parse(refused.content[0].text);
	assert.equal(compact.failureKind, "validation");
	assert.equal(refused.details.results.length, 1);
	assert.deepEqual(compact.runIds, refused.details.results.map((result) => result.runId));
	assert.deepEqual(compact.runs.map((result) => result.runId), compact.runIds);
	assert.equal(compact.runs[0].status, "running");
	await terminal(refused.details.results[0]);

	// F4: concurrency-one siblings must branch from the same pre-scheduling boundary.
	const parentFile = join(root, "parent.jsonl");
	const parentText = [
		{ type: "session", version: 3, id: "batch-parent", cwd },
		{ type: "model_change", id: "p1", parentId: null, provider: "fake", modelId: "parent" },
		{ type: "message", id: "p2", parentId: "p1", message: { role: "user", content: "PLUM-42 boundary" } },
	].map(JSON.stringify).join("\n") + "\n";
	const later = JSON.stringify({ type: "message", id: "later", parentId: "p2", message: { role: "user", content: "LATER TURN" } }) + "\n";
	for (const async of [false, true]) {
		await writeFile(parentFile, parentText);
		const task = `WAIT-FIXTURE first fork ${async}`;
		let unsubscribe = () => {};
		if (async) {
			let grew = false;
			unsubscribe = onRunLocatorWritten((locator) => {
				if (!grew && locator.session?.mode === "fork") { grew = true; appendFileSync(parentFile, later); }
			});
		}
		const batchPromise = runSubagent({ cwd, backend: "headless", async, concurrency: 1, parentSessionFile: parentFile, tasks: [
			{ task, session: { mode: "fork" } }, { task: `second fork ${async}`, session: { mode: "fork" } },
		] });
		if (!async) {
			await until(async () => (await entries()).some((entry) => entry.args.at(-1).includes(task)));
			await appendFile(parentFile, later);
		}
		const batch = await batchPromise;
		unsubscribe();
		for (const result of batch.results) {
			assert.equal(result.backend, "headless");
			const observed = async ? await terminal(result) : await record(result);
			assert.equal(await readFile(observed.session.forkSnapshot, "utf8"), parentText);
		}
		assert.match(await readFile(parentFile, "utf8"), /LATER TURN/);
	}
	// Preflight failure and cancellation remove every unused fork snapshot.
	const before = (await readdir(join(process.env.PI_SUBAGENT_SESSION_ROOT, "no-parent"))).sort();
	await assert.rejects(() => prepareParallelTaskPlans({ backend: "headless", parentSessionFile: parentFile, tasks: [
		{ task: "prepared", session: { mode: "fork" } }, { task: "invalid", cwd: root, session: { mode: "fork" } },
	] }, cwd));
	assert.deepEqual((await readdir(join(process.env.PI_SUBAGENT_SESSION_ROOT, "no-parent"))).sort(), before);
	const plans = await prepareParallelTaskPlans({ backend: "headless", parentSessionFile: parentFile, tasks: [{ task: "unused", session: { mode: "fork" } }] }, cwd);
	const unused = plans[0].sessionLaunch.session.directory;
	await discardParallelTaskPlans(plans);
	assert.equal(await exists(unused), false);
	const controller = new AbortController(); controller.abort();
	for (const async of [false, true]) {
		const cancelled = await runSubagent({ cwd, backend: "headless", async, signal: controller.signal, concurrency: 1, parentSessionFile: parentFile, tasks: [{ task: "cancelled first", session: { mode: "fork" } }, { task: "unused second", session: { mode: "fork" } }] });
		assert.equal(cancelled.skippedCount, async ? 2 : 1);
		assert.deepEqual((await readdir(join(process.env.PI_SUBAGENT_SESSION_ROOT, "no-parent"))).sort(), before);
	}

	// F5: SIGKILL between reference registration and run commit leaves a recoverable reservation.
	for (const cleanup of ["acquire", "prune", "sweep"]) {
		const kept = await runSubagent({ cwd, backend: "headless", task: `provisional ${cleanup}` });
		const keptRecord = await record(kept);
		const abandonedId = `run_abandoned_${cleanup}`;
		const module = new URL("../../src/sessions/continuity.ts", import.meta.url).href;
		child = spawn(process.execPath, ["--input-type=module", "-e", `import { registerSessionReference } from ${JSON.stringify(module)}; await registerSessionReference(${JSON.stringify(keptRecord.session)}, {cwd:${JSON.stringify(cwd)},runId:${JSON.stringify(abandonedId)}}); console.log('reserved'); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "pipe"] });
		assert.equal((await once(child.stdout, "data"))[0].toString().trim(), "reserved");
		const abandoned = join(keptRecord.session.directory, ".runs", `${abandonedId}.json`);
		assert.equal(JSON.parse(await readFile(abandoned, "utf8")).provisional, true);
		const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; child = undefined;
		const staging = `${abandoned}.dead.tmp`;
		await writeFile(staging, "partial staging write");
		if (cleanup === "acquire") {
			const token = await acquireSessionLease(keptRecord.session.directory, { cwd, runId: "run_recover_reference" });
			assert.equal(await exists(abandoned), false);
			await releaseSessionLease(keptRecord.session.directory, token);
		}
		if (cleanup === "sweep") {
			const old = new Date(Date.now() - 45 * 86400000);
			await utimes(join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, `${kept.runId}.json`), old, old);
			await pruneStaleRunLocators();
		} else {
			const pruned = await pruneSubagentRuns({ cwd, keep: 0, yes: true });
			assert.deepEqual(pruned.deleteErrors, []);
		}
		assert.equal(await exists(keptRecord.session.file), false);
		assert.equal(await exists(staging), false);
	}

	// F6: keep:true forces auto siblings headless even in the physical process cwd.
	process.chdir(cwd);
	for (const async of [false, true]) {
		const batch = await runSubagent({ tasks: [{ task: `auto sibling ${async}` }, { task: `kept sibling ${async}`, session: { keep: true } }], async, concurrency: 1 });
		for (const result of batch.results) {
			assert.equal(result.backend, "headless");
			const observed = async ? await terminal(result) : await record(result);
			assert.equal(observed.session.keep, true);
			assert.ok((await entries()).some((entry) => entry.backend === "headless-fixture" && entry.file === observed.session.file));
		}
	}
	process.chdir(originalCwd);

	// F7: a multi-megabyte complete line and torn suffix copy exactly once, then truncate.
	const largeDirectory = sessionDirectory("round-two", "run_large_snapshot");
	await mkdir(largeDirectory, { recursive: true });
	const large = parentText + JSON.stringify({ type: "message", id: "large", parentId: "p2", message: { role: "user", content: "x".repeat(8 * 1024 * 1024) } }) + "\n";
	await writeFile(parentFile, large + '{"torn":"' + "y".repeat(200000));
	const snapshot = { mode: "fork", keep: true, directory: largeDirectory, forkedFrom: parentFile };
	await snapshotForkSession(snapshot);
	assert.equal(await readFile(snapshot.forkSnapshot, "utf8"), large);

	// F9: no prompt bytes anywhere in worker.json, including inherited resume-only config.
	const systemPrompt = "private fixture role " + "z".repeat(128 * 1024);
	for (const mode of ["fresh", "resume"]) {
		const payloadPath = join(root, `${mode}-worker.json`);
		const sessionLaunch = { session: mode === "fresh" ? { mode, keep: false } : { ...source.session, mode, resumedFrom: durable.runId }, config: { ...source.sessionConfig, systemPrompt } };
		const written = await writeDurableWorkerPayload({ payloadPath, input: { task: "prompt test", ...(mode === "fresh" ? { systemPrompt } : {}) }, sessionLaunch, cwd, backend: "headless", runId: `run_prompt_${mode}`, attemptId: "a", startedAt: new Date().toISOString() });
		assert.equal(written.text.includes(systemPrompt), false);
		assert.ok(written.bytes < 10000);
		const raw = JSON.parse(written.text);
		assert.equal(raw.sessionLaunch.config.systemPrompt, undefined);
		assert.ok(raw.sessionLaunch.config.systemPromptRef);
		const restored = await resolveDurableWorkerPayload(raw, payloadPath);
		assert.equal(restored.sessionLaunch.config.systemPrompt, systemPrompt);
		await writeFile(join(root, raw.sessionLaunch.config.systemPromptRef.path), "tampered");
		await assert.rejects(() => resolveDurableWorkerPayload(raw, payloadPath), /size mismatch/);
	}

	let promptSource;
	for (const mode of ["fresh", "resume"]) {
		const pending = await runSubagent({ cwd, backend: "headless", async: true, task: `actual ${mode} prompt fixture`, ...(mode === "fresh" ? { systemPrompt: systemPrompt.slice(0, 16000) } : { session: { mode, runId: promptSource.runId } }) });
		const worker = await readFile(join(cwd, ".pi/agent/runs", pending.runId, "attempts", pending.attemptId, "worker.json"), "utf8");
		assert.equal(worker.includes(systemPrompt.slice(0, 16000)), false);
		await terminal(pending);
		assert.equal(flag((await entries()).at(-1).args, "--system-prompt"), systemPrompt.slice(0, 16000));
		promptSource = pending;
	}

	// F12: initial results state known provenance, never an unconfirmed disposition.
	const resumeBase = await runSubagent({ cwd, backend: "headless", task: "resume metadata base" });
	const pendingResume = await runSubagent({ cwd, async: true, task: "WAIT-FIXTURE pending resume", session: { mode: "resume", runId: resumeBase.runId } });
	assert.equal(pendingResume.metadata.session.requested, true);
	assert.equal(pendingResume.metadata.session.resumedFrom, resumeBase.runId);
	assert.equal(pendingResume.metadata.session.disposition, undefined);
	await terminal(pendingResume);
	const pendingLegacy = await runSubagent({ cwd, backend: "headless", async: true, task: "WAIT-FIXTURE pending legacy", sessionId: "legacy-pending" });
	assert.equal(pendingLegacy.metadata.sessionId, "legacy-pending");
	assert.equal(pendingLegacy.metadata.session.requested, true);
	assert.equal(pendingLegacy.metadata.session.disposition, undefined);
	const legacyWait = await waitForSubagent({ cwd, runId: pendingLegacy.runId, timeoutMs: 30000, pollIntervalMs: 25 });
	assert.equal(legacyWait.snapshot.status, "completed");
	assert.equal(legacyWait.snapshot.backend, "headless");
	assert.ok((await entries()).some((entry) => entry.backend === "headless-fixture" && flag(entry.args, "--session-id") === "legacy-pending"));

	// Static-suite fail-closed fence runs before any real inline SDK import.
	const denied = await runInlineModel({ cwd, runId: "run_offline_guard", attemptId: "a", agent: "worker", task: "never reach a provider" });
	assert.equal(denied.status, "failed");
	const stderr = denied.artifacts.find((artifact) => artifact.type === "stderr");
	assert.match(await readFile(join(cwd, stderr.path), "utf8"), /offline check refuses the real inline Pi SDK/);
	console.log(JSON.stringify({ name: "check-session-round-two", status: "completed", fixes: ["F1", "F3", "F4", "F5", "F6", "F7", "F9", "F12", "G1"], fixtureCalls: (await entries()).length }));
} finally {
	if (child) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
	process.chdir(originalCwd);
	for (const [key, value] of [["PATH", previous.PATH], ["PI_SUBAGENT_SESSION_TEST_LOG", previous.log], ["PI_SUBAGENT_OFFLINE_CHECK", previous.offline]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	await rm(root, { recursive: true, force: true });
}
