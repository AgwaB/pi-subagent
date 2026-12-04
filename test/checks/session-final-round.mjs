#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";
import { runSubagent, waitForSubagent } from "../../src/api.ts";
import { readRunRecord } from "../../src/artifacts/index.ts";
import { isFullyTerminalRunRecord } from "../../src/artifacts/terminal.ts";
import { awaitRunLocatorSweepForTests, onRunLocatorWritten, pruneStaleRunLocators, readRunLocator, removeRunLocator } from "../../src/orchestrate/run-ref.ts";
import { acquireSessionLease, assertSessionLockHeld, releaseSessionLease, sessionDirectory, sessionIsLeased, withSessionLock } from "../../src/sessions/lease.ts";
import { restoreSessionConfig } from "../../src/sessions/config.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "pi-subagent-final-round-")));
const cwd = join(root, "workspace");
const previous = { PATH: process.env.PATH, sessionRoot: process.env.PI_SUBAGENT_SESSION_ROOT, log: process.env.PI_SUBAGENT_SESSION_TEST_LOG };
const log = join(root, "fixture.jsonl");
const entries = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
const exists = (path) => lstat(path).then(() => true, () => false);
const recordPath = (runId) => join(cwd, ".pi/agent/runs", runId, "run.json");
const ref = (runId) => ({ cwd, runId });
const record = (result) => readRunRecord(ref(result.runId));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check) { for (let i = 0; i < 400; i += 1) { if (await check()) return; await sleep(20); } throw new Error("fixture wait timed out"); }
async function terminal(result) {
	const waited = await waitForSubagent({ cwd, runId: result.runId, timeoutMs: 30000, pollIntervalMs: 25 });
	assert.equal(waited.snapshot.status, "completed", JSON.stringify(waited.snapshot));
	return await record(result);
}
async function expire(runId) {
	const path = join(process.env.PI_SUBAGENT_RUN_INDEX_DIR, `${runId}.json`);
	const locator = JSON.parse(await readFile(path, "utf8"));
	const old = new Date(Date.now() - 45 * 86400000);
	await writeFile(path, JSON.stringify({ ...locator, updatedAt: old.toISOString() }));
	await utimes(path, old, old);
}
let child;
let panel;
try {
	await mkdir(join(cwd, ".pi/agents"), { recursive: true });
	const bin = join(root, "bin");
	await mkdir(bin);
	await copyFile(new URL("../fixtures/session-pi.mjs", import.meta.url), join(bin, "pi"));
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${previous.PATH}`;
	process.env.PI_SUBAGENT_SESSION_TEST_LOG = log;

	// G2: omitted retention is best effort; explicit keep/resume/fork still fail closed.
	const parentFile = join(root, "parent.jsonl");
	await writeFile(parentFile, [
		{ type: "session", version: 3, id: "final-parent", cwd },
		{ type: "model_change", id: "p1", parentId: null, provider: "fake", modelId: "parent" },
	].map(JSON.stringify).join("\n") + "\n");
	for (const problem of ["unwritable", "symlink"]) {
		const badRoot = join(root, `${problem}-sessions`);
		process.env.PI_SUBAGENT_SESSION_ROOT = badRoot;
		let resumeSource;
		if (problem === "unwritable") {
			resumeSource = await runSubagent({ cwd, backend: "headless", task: "source before read-only root", session: { keep: true } });
			await rm(join(badRoot, ".locks"), { recursive: true });
			await chmod(badRoot, 0o500);
			await assert.rejects(() => mkdir(join(badRoot, ".locks")), /EACCES|EPERM/);
		} else {
			const target = join(root, "symlink-target");
			await mkdir(target);
			await symlink(target, badRoot);
		}
		try {
			for (const async of [false, true]) {
				const result = await runSubagent({ cwd, backend: "headless", async, task: `${problem} implicit ${async}` });
				assert.equal(result.metadata.session.disposition, "unavailable");
				assert.equal(result.metadata.session.reason, "session_store_error");
				const stored = async ? await terminal(result) : await record(result);
				assert.equal(stored.session.keep, false);
				assert.equal(stored.session.directory, undefined);
				assert.equal(stored.sessionConfig, undefined);
				const fixture = (await entries()).find((entry) => entry.args.at(-1).includes(`${problem} implicit ${async}`));
				assert.ok(fixture.args.includes("--no-session"));
				assert.equal(fixture.args.includes("--session-dir"), false);
			}
			for (const session of [{ keep: true }, { mode: "resume", runId: resumeSource?.runId ?? "run_missing" }, { mode: "fork" }]) {
				const before = (await entries()).length;
				await assert.rejects(() => runSubagent({ cwd, backend: "headless", task: "must refuse", session, parentSessionFile: parentFile }));
				assert.equal((await entries()).length, before);
			}
		} finally {
			if (problem === "unwritable") await chmod(badRoot, 0o700);
			process.env.PI_SUBAGENT_SESSION_ROOT = previous.sessionRoot;
		}
	}

	// G5/G10: no large config content in any run record; original and observed models both resume.
	const systemPrompt = "G5 private prompt fixture " + "z".repeat(32768);
	const agentBody = "G5 agent body fixture " + "b".repeat(8192);
	await writeFile(join(cwd, ".pi/agents/snapshot.md"), `---\nname: snapshot\ntools: read\n---\n${agentBody}\n`);
	let source;
	for (const async of [false, true]) {
		for (const retention of ["legacy", "unkept", "kept"]) {
			const result = await runSubagent({ cwd, backend: "headless", async, task: `record size ${retention} ${async}`, agent: "snapshot", agentScope: "project", systemPrompt, model: "fake/selector*", ...(retention === "legacy" ? { sessionId: `legacy-size-${async}` } : { session: { keep: retention === "kept" } }) });
			const checkRecord = async () => {
				const text = await readFile(recordPath(result.runId), "utf8");
				assert.equal(text.includes(systemPrompt), false);
				assert.equal(text.includes(agentBody), false);
				assert.ok(Buffer.byteLength(text) < 15000);
				const stored = JSON.parse(text);
				assert.equal(stored.sessionConfig?.systemPrompt, undefined);
				assert.equal(stored.sessionConfig?.agentDefinition, undefined);
				if (retention !== "kept") assert.equal(stored.sessionConfig, undefined);
				else {
					assert.ok(stored.sessionConfig.contentFile);
					const restored = await restoreSessionConfig(stored.session, stored.sessionConfig);
					assert.equal(restored.systemPrompt, systemPrompt);
					assert.ok(restored.agentDefinition.body.includes(agentBody));
				}
			};
			await checkRecord();
			if (async) await terminal(result);
			else assert.equal(result.status, "completed");
			await checkRecord();
			if (retention === "kept") source = result;
		}
	}
	const inline = await runSubagent({ cwd, backend: "inline", task: "inline is unkept", systemPrompt });
	assert.equal(inline.status, "failed"); // The offline SDK fence, not a provider.
	assert.equal((await record(inline)).sessionConfig, undefined);
	assert.equal((await readFile(recordPath(inline.runId), "utf8")).includes(systemPrompt), false);
	assert.equal((await record(source)).sessionConfig.model, "fake/observed");
	assert.equal((await record(source)).sessionConfig.modelSelector, "fake/selector*");
	for (const model of ["fake/selector*", "fake/observed"]) {
		const resumed = await runSubagent({ cwd, task: `repeat ${model}`, model, session: { mode: "resume", runId: source.runId } });
		assert.equal(resumed.status, "completed");
		const fixture = (await entries()).at(-1);
		assert.equal(fixture.args[fixture.args.indexOf("--model") + 1], "fake/observed");
		assert.equal(fixture.args[fixture.args.indexOf("--system-prompt") + 1], systemPrompt);
	}
	await assert.rejects(() => runSubagent({ cwd, task: "different model", model: "fake/not-original", session: { mode: "resume", runId: source.runId } }), /original model/);

	// G7: fail the reference commit after execution ownership, while this parent stays alive.
	let commitTarget;
	const unsubscribe = onRunLocatorWritten((locator) => {
		if (locator.session?.resumedFrom !== source.runId) return;
		commitTarget = join(locator.session.directory, ".runs", `${locator.runId}.json`);
		rmSync(commitTarget);
		mkdirSync(commitTarget); // rename(temp, target) will fail with EISDIR.
	});
	let failed;
	try { failed = await runSubagent({ cwd, task: "commit fault", session: { mode: "resume", runId: source.runId } }); }
	finally { unsubscribe(); }
	assert.ok(commitTarget);
	assert.equal(failed.status, "failed");
	assert.equal((await record(failed)).status, "failed");
	const sourceRecord = await record(source);
	assert.equal(await sessionIsLeased(sourceRecord.session.directory), false);
	await rm(commitTarget, { recursive: true });
	const reacquired = await acquireSessionLease(sourceRecord.session.directory, ref("run_commit_reacquired"));
	await releaseSessionLease(sourceRecord.session.directory, reacquired);

	// G6/H1: the panel never expires a locator that indexes a kept session; the sweep cleans both later.
	await awaitRunLocatorSweepForTests();
	const panelSource = await runSubagent({ cwd, backend: "headless", task: "panel missing run" });
	const panelSession = (await record(panelSource)).session;
	await rm(join(cwd, ".pi/agent/runs", panelSource.runId), { recursive: true });
	await expire(panelSource.runId);
	const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
	const { SubagentPanel } = await jiti.import("../../src/panel.ts");
	panel = new SubagentPanel(cwd, { fg: (_color, text) => text, bold: (text) => text }, { requestRender() {} }, () => {});
	clearInterval(panel.timer);
	await until(() => !panel.loading);
	assert.ok(panelSession.directory);
	assert.equal((await readRunLocator(panelSource.runId))?.session?.directory, panelSession.directory);
	assert.equal(await exists(panelSession.file), true);
	panel.dispose(); panel = undefined;
	for (let i = 0; i < 10 && await readRunLocator(panelSource.runId); i += 1) await pruneStaleRunLocators({ maxEntries: 10000 });
	assert.equal(await readRunLocator(panelSource.runId), null);
	assert.equal(await exists(panelSession.directory), false);
	const foreign = await runSubagent({ cwd, backend: "headless", task: "quiet foreign warning" });
	const foreignSession = (await record(foreign)).session;
	const warnings = [];
	const warn = console.warn;
	process.env.PI_SUBAGENT_SESSION_ROOT = join(root, "foreign-current-root");
	try {
		console.warn = (message) => warnings.push(message);
		assert.equal(await removeRunLocator(foreign.runId), true);
		assert.deepEqual(warnings, []);
		assert.equal(await exists(foreignSession.file), true);
	} finally { console.warn = warn; process.env.PI_SUBAGENT_SESSION_ROOT = previous.sessionRoot; }

	// G9: malformed v2 / non-terminal tasks expire the locator, never the session.
	for (const kind of ["attempt-id", "wrong-run-id", "task-running", "task-id"]) {
		const kept = await runSubagent({ cwd, backend: "headless", task: `malformed ${kind}` });
		const stored = await record(kept);
		if (kind === "attempt-id") delete stored.attempts[0].attemptId;
		if (kind === "wrong-run-id") stored.runId = "run_someone_else";
		if (kind === "task-running") stored.tasks = [{ taskId: "task", status: "running" }];
		if (kind === "task-id") stored.tasks = [{ status: "completed" }];
		await writeFile(recordPath(kept.runId), JSON.stringify(stored));
		try { assert.equal(isFullyTerminalRunRecord(stored, kept.runId), false); }
		catch (error) { assert.notEqual(error.code, "ERR_ASSERTION"); }
		assert.equal(await removeRunLocator(kept.runId), false);
		await expire(kept.runId);
		for (let i = 0; i < 10 && await readRunLocator(kept.runId); i += 1) await pruneStaleRunLocators({ maxEntries: 10000 });
		assert.equal(await readRunLocator(kept.runId), null);
		assert.equal(await exists(stored.session.file), true);
		assert.equal(await exists(join(stored.session.directory, ".runs", `${kept.runId}.json`)), true);
	}

	// G4: a paused stale holder must neither crash the host nor delete successor-owned data.
	const directory = sessionDirectory("final-round", "run_paused_holder");
	const marker = join(root, "successor-owned");
	const resume = join(root, "resume-holder");
	const leaseModule = new URL("../../src/sessions/lease.ts", import.meta.url).href;
	child = spawn(process.execPath, ["--input-type=module", "-e", `
		import { withSessionLock, assertSessionLockHeld } from ${JSON.stringify(leaseModule)};
		import { access, rm } from 'node:fs/promises';
		try {
			await withSessionLock(${JSON.stringify(directory)}, async () => {
				console.log('locked');
				while (!await access(${JSON.stringify(resume)}).then(() => true, () => false)) await new Promise(r => setTimeout(r, 25));
				await new Promise(r => setTimeout(r, 1200));
				await assertSessionLockHeld(${JSON.stringify(directory)});
				await rm(${JSON.stringify(marker)});
			});
			process.exitCode = 2;
		} catch (error) {
			if (!/compromised/.test(error.message)) throw error;
			console.log('compromised safely');
		}
	`], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	let stdout = "";
	child.stderr.on("data", (bytes) => { stderr += bytes; });
	child.stdout.on("data", (bytes) => { stdout += bytes; });
	const exited = once(child, "exit");
	await until(() => stdout.includes("locked"));
	child.kill("SIGSTOP");
	await sleep(5700); // proper-lockfile's mutation-mutex stale threshold is 5 seconds.
	await withSessionLock(directory, async () => {
		await writeFile(marker, "successor");
		await writeFile(resume, "continue");
		child.kill("SIGCONT");
		const [code, signal] = await exited;
		assert.equal(code, 0, stderr);
		assert.equal(signal, null);
		assert.match(stdout, /compromised safely/);
		assert.equal(stderr, "");
		assert.equal(await readFile(marker, "utf8"), "successor");
		await assertSessionLockHeld(directory);
	});
	child = undefined;
	await withSessionLock(directory, async () => { await assertSessionLockHeld(directory); });

	// H5: a recreated mutex directory fails the held-lock check, even if it reuses the inode.
	const recreated = sessionDirectory("final-round", "run_recreated_lock");
	const recreatedLock = join(process.env.PI_SUBAGENT_SESSION_ROOT, ".locks", `${createHash("sha256").update(resolve(recreated)).digest("hex")}.lock`);
	for (const recreate of ["directory", "same-inode"]) {
		await assert.rejects(() => withSessionLock(recreated, async () => {
			await assertSessionLockHeld(recreated);
			assert.deepEqual(await readdir(recreatedLock), ["owner.token"]);
			const before = await lstat(recreatedLock);
			if (recreate === "directory") {
				await rm(recreatedLock, { recursive: true });
				await mkdir(recreatedLock);
				await writeFile(join(recreatedLock, "owner.token"), "successor");
			} else {
				// Models ext4 inode reuse: same dev/ino, but a successor's token.
				await writeFile(join(recreatedLock, "owner.token"), "successor");
				const after = await lstat(recreatedLock);
				assert.equal(after.ino, before.ino);
				assert.equal(after.dev, before.dev);
			}
			await assertSessionLockHeld(recreated);
		}), /compromised/);
		assert.equal(await readFile(join(recreatedLock, "owner.token"), "utf8"), "successor", "a stale holder never removes the successor mutex");
		await rm(recreatedLock, { recursive: true });
	}
	await withSessionLock(recreated, async () => { await sleep(1200); await assertSessionLockHeld(recreated); });
	assert.equal(await exists(recreatedLock), false, "release removes the token and the mutex");
	console.log(JSON.stringify({ name: "check-session-final-round", status: "completed", fixes: ["G2", "G4", "G5", "G6", "G7", "G9", "G10", "H1", "H5"] }));
} finally {
	panel?.dispose();
	if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
	for (const [key, value] of [["PATH", previous.PATH], ["PI_SUBAGENT_SESSION_ROOT", previous.sessionRoot], ["PI_SUBAGENT_SESSION_TEST_LOG", previous.log]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	await rm(root, { recursive: true, force: true });
}
