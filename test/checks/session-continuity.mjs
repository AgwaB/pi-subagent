import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { runSubagent as runEngine, waitForSubagent } from "../../src/api.ts";
import { readRunRecord } from "../../src/artifacts/index.ts";
import { prepareSubagentExecution, discardSubagentExecution } from "../../src/orchestrate/run.ts";
import { buildPiArgv } from "../../src/runners/headless-model.ts";
import forkChildExtension from "../../src/runners/fork-child-extension.ts";
import { restoreSessionConfig } from "../../src/sessions/config.ts";

const root = await mkdtemp(join(tmpdir(), "pi-subagent-continuity-"));
const previous = { PATH: process.env.PATH, log: process.env.PI_SUBAGENT_SESSION_TEST_LOG, cache: process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID };
const log = join(root, "argv.jsonl");
const cwd = join(root, "workspace");
const flag = (args, name) => args[args.indexOf(name) + 1];
const entries = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const last = async () => { const entry = (await entries()).at(-1); assert.equal(entry.backend, "headless-fixture"); return entry; };
async function runSubagent(options) {
	const before = (await entries()).length;
	const result = await runEngine({ backend: "headless", ...options });
	for (const child of result.results ?? [result]) assert.equal(child.backend, "headless");
	if (!options.async) assert.equal((await entries()).length - before, result.results?.length ?? 1, "every executed child reached the offline fixture");
	return result;
}
const readRecord = (result) => readRunRecord({ cwd, runId: result.runId });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check) { for (let i = 0; i < 400; i += 1) { if (await check()) return; await sleep(25); } throw new Error("fixture wait timed out"); }
try {
	await mkdir(cwd, { recursive: true });
	const bin = join(root, "bin");
	await mkdir(bin);
	await copyFile(new URL("../fixtures/session-pi.mjs", import.meta.url), join(bin, "pi"));
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${previous.PATH}`;
	process.env.PI_SUBAGENT_SESSION_TEST_LOG = log;
	const agentPath = join(cwd, ".pi/agents/worker.md");
	await mkdir(join(cwd, ".pi/agents"), { recursive: true });
	await writeFile(agentPath, "---\nname: worker\nmodel: fake/original\nthinking: low\ntools: read, bash\n---\nORIGINAL-ROLE");
	const fresh = await runSubagent({ cwd, task: "Remember PLUM-42", agent: "worker", agentScope: "project", confirmProjectAgents: false, tools: ["read"] });
	assert.equal(fresh.status, "completed");
	assert.equal(fresh.backend, "headless");
	assert.equal(fresh.metadata.sessionId, fresh.runId);
	assert.equal(fresh.metadata.session.mode, "fresh");
	assert.equal(fresh.metadata.session.keep, true);
	assert.equal(fresh.metadata.session.disposition, "created");
	const initial = await last();
	assert.equal(flag(initial.args, "--session-id"), fresh.runId);
	assert.equal(flag(initial.args, "--session-dir"), join(process.env.PI_SUBAGENT_SESSION_ROOT, "no-parent", fresh.runId));
	assert.equal(initial.args.includes("--no-session"), false);
	assert.equal(initial.args.includes("--no-context-files"), true);
	assert.equal(flag(initial.args, "--exclude-tools"), "subagent");
	const freshRecord = await readRecord(fresh);
	assert.equal(freshRecord.session.file, initial.file);
	assert.equal(freshRecord.sessionConfig.agentDefinition, undefined);
	const freshConfig = await restoreSessionConfig(freshRecord.session, freshRecord.sessionConfig);
	assert.equal(freshConfig.agentDefinition.body, "ORIGINAL-ROLE");
	assert.deepEqual(freshRecord.sessionConfig.tools, ["read"]);
	await writeFile(agentPath, "---\nname: worker\nmodel: fake/changed\nthinking: high\ntools: write\n---\nCHANGED-ROLE");
	const resumed = await runSubagent({ cwd, task: "What did I ask you to remember?", session: { mode: "resume", runId: fresh.runId } });
	assert.equal(resumed.status, "completed");
	assert.equal(resumed.metadata.sessionId, fresh.runId);
	assert.equal(resumed.metadata.session.resumedFrom, fresh.runId);
	const resumeArgv = await last();
	assert.equal(flag(resumeArgv.args, "--session"), initial.file);
	assert.equal(resumeArgv.args.includes("--session-id"), false);
	assert.equal(resumeArgv.args.includes("--no-session"), false);
	assert.equal(resumeArgv.args.at(-1), "Follow-up instruction:\nWhat did I ask you to remember?");
	assert.equal(flag(resumeArgv.args, "--model"), "fake/original");
	assert.equal(flag(resumeArgv.args, "--thinking"), "low");
	assert.equal(flag(resumeArgv.args, "--tools"), "read");
	assert.match(flag(resumeArgv.args, "--append-system-prompt"), /ORIGINAL-ROLE/);
	assert.equal(resumeArgv.inherited, true);
	assert.equal((await readRecord(resumed)).session.resumedFrom, fresh.runId);
	assert.equal((await readRecord(resumed)).session.file, initial.file);
	const chain = await runSubagent({ cwd, task: "One more follow-up", session: { mode: "resume", runId: resumed.runId } });
	assert.equal((await readRecord(chain)).session.resumedFrom, resumed.runId);
	assert.equal(chain.metadata.sessionId, fresh.runId);

	for (const override of [{ agent: "different" }, { model: "fake/changed" }, { thinking: "high" }, { tools: ["write"] }]) {
		await assert.rejects(() => runSubagent({ cwd, task: "inspect", ...override, session: { mode: "resume", runId: fresh.runId } }), /must reuse the original/);
	}
	await assert.rejects(() => runSubagent({ cwd: root, task: "inspect", session: { mode: "resume", runId: fresh.runId } }), (error) => /cwd mismatch/.test(error.message) && error.message.includes(cwd));
	// H2: an omitted cwd resumes in the source run's recorded cwd, not the process cwd.
	assert.notEqual(process.cwd(), cwd);
	const omittedCwd = await runSubagent({ task: "Resume without cwd", session: { mode: "resume", runId: chain.runId } });
	assert.equal(omittedCwd.status, "completed");
	assert.equal(flag((await last()).args, "--session"), initial.file);
	assert.equal((await readRecord(omittedCwd)).sessionConfig.cwd, cwd);
	const omittedParallel = await runSubagent({ tasks: [{ task: "Parallel resume without cwd", session: { mode: "resume", runId: omittedCwd.runId } }] });
	assert.equal(omittedParallel.results[0].status, "completed");
	assert.equal((await readRecord(omittedParallel.results[0])).session.resumedFrom, omittedCwd.runId);
	// Code-API legacy per-task sessionId keeps its runner behavior.
	const legacyTask = await runSubagent({ cwd, tasks: [{ task: "legacy task session", sessionId: "legacy-task-session" }] });
	assert.equal(legacyTask.results[0].status, "completed");
	assert.equal(flag((await last()).args, "--session-id"), "legacy-task-session");
	await assert.rejects(() => runSubagent({ cwd, task: "inspect", session: { mode: "resume", runId: "run_missing" } }), /not found/);
	const ephemeral = await runSubagent({ cwd, backend: "headless", task: "do not save", session: { keep: false } });
	assert.equal((await last()).args.includes("--no-session"), true);
	assert.equal(ephemeral.metadata.session.keep, false);
	assert.equal(ephemeral.metadata.sessionId, undefined);
	await assert.rejects(() => runSubagent({ cwd, task: "inspect", session: { mode: "resume", runId: ephemeral.runId } }), /no kept session/);
	const inline = await prepareSubagentExecution({ cwd, input: { backend: "inline", task: "no SDK/model call" } });
	assert.equal(inline.sessionLaunch.session.keep, false);
	assert.equal(inline.sessionLaunch.session.id, undefined);
	await discardSubagentExecution(inline);
	await assert.rejects(() => runSubagent({ cwd, task: "inspect", session: { mode: "resume", runId: inline.runId } }), /inline/);

	const forkParentFile = join(root, "parent.jsonl");
	const parentText = [
		{ type: "session", version: 3, id: "parent-session", cwd },
		{ type: "model_change", id: "p1", parentId: null, provider: "fake", modelId: "parent" },
		{ type: "thinking_level_change", id: "p2", parentId: "p1", thinkingLevel: "high" },
		{ type: "message", id: "p3", parentId: "p2", message: { role: "user", content: "Remember PLUM-42" } },
	].map((value) => JSON.stringify(value)).join("\n") + "\n";
	await writeFile(forkParentFile, parentText);
	const fork = await runSubagent({ cwd, task: "Read inherited context", roleContext: "Compare only this implementation", parentSessionFile: forkParentFile, parentSessionId: "parent-session", session: { mode: "fork" } });
	assert.equal(fork.status, "completed");
	const forkArgs = await last();
	assert.equal(flag(forkArgs.args, "--fork"), (await readRecord(fork)).session.forkSnapshot);
	assert.notEqual(flag(forkArgs.args, "--fork"), forkParentFile);
	assert.equal(flag(forkArgs.args, "--model"), "fake/parent");
	assert.equal(flag(forkArgs.args, "--thinking"), "high");
	assert.equal(flag(forkArgs.args, "--session-id"), fork.runId);
	assert.equal(flag(forkArgs.args, "--session-dir"), join(process.env.PI_SUBAGENT_SESSION_ROOT, "parent-session", fork.runId));
	for (const forbidden of ["--no-context-files", "--exclude-tools", "--append-system-prompt", "--system-prompt", "--tools", "--no-tools", "--no-skills", "--no-extensions"])
		assert.equal(forkArgs.args.includes(forbidden), false, forbidden);
	assert.match(flag(forkArgs.args, "--extension"), /fork-child-extension\.ts$/);
	assert.match(forkArgs.args.at(-1), /^<subagent_instructions>/);
	assert.match(forkArgs.args.at(-1), /Compare only this implementation/);
	assert.match(forkArgs.args.at(-1), /Do not launch other agents/);
	assert.equal(forkArgs.cacheParent, "parent-session");
	assert.equal(forkArgs.inherited, true);
	assert.equal(await readFile(forkParentFile, "utf8"), parentText);
	assert.equal((await readRecord(fork)).session.forkedFrom, forkParentFile);
	const forkResume = await runSubagent({ cwd, task: "Continue the fork", session: { mode: "resume", runId: fork.runId } });
	assert.equal(forkResume.status, "completed");
	const resumedFork = await last();
	assert.equal(flag(resumedFork.args, "--session"), fork.metadata.session.file);
	assert.equal(resumedFork.args.includes("--exclude-tools"), false);
	assert.match(flag(resumedFork.args, "--extension"), /fork-child-extension/);
	assert.equal(resumedFork.args.at(-1), "Follow-up instruction:\nContinue the fork");
	await assert.rejects(() => runSubagent({ cwd, task: "inspect", session: { mode: "fork" } }), /persisted parentSessionFile/);
	await assert.rejects(() => runSubagent({ cwd, task: "inspect", parentSessionFile: join(root, "missing"), session: { mode: "fork" } }), /persisted parent/);
	await assert.rejects(() => runSubagent({ cwd: root, task: "inspect", parentSessionFile: forkParentFile, session: { mode: "fork" } }), /cwd mismatch/);

	// The extension changes execution, not declarations; provider-neutral payloads stay untouched.
	process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID = "parent-cache-id";
	const hooks = new Map();
	forkChildExtension({ on(event, handler) { hooks.set(event, handler); } });
	assert.equal(hooks.get("tool_call")({ toolName: "subagent" }).block, true);
	assert.equal(hooks.get("tool_call")({ toolName: "read" }), undefined);
	const payload = { prompt_cache_key: "child-id", untouched: true };
	hooks.get("before_provider_request")({ payload });
	assert.deepEqual(payload, { prompt_cache_key: "parent-cache-id", untouched: true });
	const anthropic = { messages: [] };
	hooks.get("before_provider_request")({ payload: anthropic });
	assert.deepEqual(anthropic, { messages: [] });

	for (const payload of [{}, { prompt_cache_key: undefined }, { prompt_cache_key: "" }, { prompt_cache_key: null }]) {
		const before = { ...payload };
		hooks.get("before_provider_request")({ payload });
		assert.deepEqual(payload, before, "never inject a cache key or undo cache opt-out");
	}
	process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID = "😀".repeat(80);
	const longHooks = new Map();
	forkChildExtension({ on(event, handler) { longHooks.set(event, handler); } });
	const longPayload = { prompt_cache_key: "child" };
	longHooks.get("before_provider_request")({ payload: longPayload });
	assert.equal(longPayload.prompt_cache_key, "😀".repeat(64));
	delete process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;

	// Actual tool path injects the current model/thinking, rather than stale persisted settings.
	const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
	const mod = await jiti.import("../../src/index.ts");
	let tool;
	(mod.default ?? mod)({ registerCommand() {}, registerTool(value) { tool = value; }, getThinkingLevel() { return "max"; } });
	const toolResult = await tool.execute("fork-context", { task: "tool fork", session: { mode: "fork" } }, undefined, undefined, { cwd, model: { provider: "fake", id: "live" }, sessionManager: { getSessionId() { return "parent-session"; }, getSessionFile() { return forkParentFile; } } });
	assert.equal(toolResult.isError, false, toolResult.content[0].text);
	const compact = JSON.parse(toolResult.content[0].text);
	assert.equal(compact.sessionId, compact.runId);
	assert.equal(flag((await last()).args, "--model"), "fake/live");
	assert.equal(flag((await last()).args, "--thinking"), "max");

	// H2 on the tool path: an omitted cwd ignores the host context cwd; an explicit cwd must match.
	const hostCtx = { cwd: root };
	const toolOmitted = await tool.execute("resume-omitted-cwd", { task: "tool resume without cwd", session: { mode: "resume", runId: fresh.runId } }, undefined, undefined, hostCtx);
	assert.equal(toolOmitted.isError, false, toolOmitted.content[0].text);
	assert.equal(flag((await last()).args, "--session"), initial.file);
	const toolOmittedRun = JSON.parse(toolOmitted.content[0].text).runId;
	assert.equal((await readRunRecord({ cwd, runId: toolOmittedRun })).sessionConfig.cwd, cwd);
	const toolSame = await tool.execute("resume-same-cwd", { task: "tool resume same cwd", cwd, session: { mode: "resume", runId: toolOmittedRun } }, undefined, undefined, hostCtx);
	assert.equal(toolSame.isError, false, toolSame.content[0].text);
	const beforeToolDifferent = (await entries()).length;
	const toolDifferent = await tool.execute("resume-different-cwd", { task: "tool resume other cwd", cwd: root, session: { mode: "resume", runId: toolOmittedRun } }, undefined, undefined, { cwd });
	assert.equal(toolDifferent.isError, true);
	assert.match(toolDifferent.content[0].text, /cwd mismatch/);
	assert.ok(toolDifferent.content[0].text.includes(cwd), toolDifferent.content[0].text);
	assert.equal((await entries()).length, beforeToolDifferent);

	// H3: legacy per-task sessionId (and other unadvertised task keys) is code-API only.
	for (const extra of [{ sessionId: "model-chosen-session" }, { notAnOption: true }]) {
		const beforeTaskKey = (await entries()).length;
		const refusedTask = await tool.execute("task-session-id", { backend: "headless", tasks: [{ task: "inspect", ...extra }] }, undefined, undefined, { cwd });
		assert.equal(refusedTask.isError, true);
		assert.match(refusedTask.content[0].text, new RegExp(`unsupported subagent option\\(s\\) in tasks\\[0\\]: \\\\"${Object.keys(extra)[0]}\\\\"`));
		assert.equal((await entries()).length, beforeTaskKey, "no child launched");
	}

	// Live leases exclude both synchronous and durable follow-ups of a terminal source.
	const beforeConcurrent = (await entries()).length;
	const running = runSubagent({ cwd, task: "WAIT-FIXTURE", session: { mode: "resume", runId: fresh.runId } });
	await until(async () => (await entries()).length > beforeConcurrent);
	await assert.rejects(() => runSubagent({ cwd, task: "collision", session: { mode: "resume", runId: fresh.runId } }), /leased/);
	await running;
	const durable = await runSubagent({ cwd, backend: "headless", async: true, task: "WAIT-FIXTURE durable", session: { mode: "resume", runId: fresh.runId } });
	assert.equal(durable.status, "running");
	assert.equal(durable.metadata.sessionId, fresh.runId);
	await assert.rejects(() => runSubagent({ cwd, task: "collision", session: { mode: "resume", runId: fresh.runId } }), /leased/);
	const waited = await waitForSubagent({ cwd, runId: durable.runId, timeoutMs: 30000, pollIntervalMs: 50 });
	assert.equal(waited.snapshot.status, "completed", JSON.stringify(waited.snapshot));
	const durableRecord = await readRecord(durable);
	assert.equal(durableRecord.session.resumedFrom, fresh.runId);
	assert.equal(durableRecord.session.file, initial.file);
	const worker = JSON.parse(await readFile(join(cwd, ".pi/agent/runs", durable.runId, "attempts", durable.attemptId, "worker.json"), "utf8"));
	assert.deepEqual(worker.input.session, { mode: "resume", runId: fresh.runId });
	assert.equal(worker.sessionLaunch.config.model, "fake/original");
	assert.equal(worker.sessionLaunch.session.file, initial.file);
	assert.equal(typeof worker.sessionLaunch.leaseToken, "string");
	const durableFork = await runSubagent({ cwd, async: true, task: "durable fork", session: { mode: "fork" }, parentSessionFile: forkParentFile });
	const forkWait = await waitForSubagent({ cwd, runId: durableFork.runId, timeoutMs: 30000, pollIntervalMs: 50 });
	assert.equal(forkWait.snapshot.status, "completed");
	assert.equal((await readRecord(durableFork)).session.forkedFrom, forkParentFile);
	const active = await runSubagent({ cwd, backend: "auto", async: true, task: "WAIT-FIXTURE fresh" });
	assert.equal(active.backend, "headless");
	await assert.rejects(() => runSubagent({ cwd, task: "too soon", session: { mode: "resume", runId: active.runId } }), /still running/);
	const activeWait = await waitForSubagent({ cwd, runId: active.runId, timeoutMs: 30000, pollIntervalMs: 50 });
	assert.equal(activeWait.snapshot.status, "completed");
	assert.equal(activeWait.snapshot.backend, "headless");
	const activeRecord = await readRecord(active);
	assert.ok(activeRecord.session.file);
	assert.ok((await entries()).some((entry) => entry.backend === "headless-fixture" && entry.file === activeRecord.session.file));
	const parallel = await runSubagent({ cwd, tasks: [{ task: "parallel fresh" }, { task: "parallel resumed", session: { mode: "resume", runId: fresh.runId } }] });
	assert.equal(parallel.results.length, 2);
	assert.ok(parallel.results.every((result) => result.status === "completed"));
	assert.equal(parallel.results[1].metadata.session.resumedFrom, fresh.runId);

	// Managed worktrees can keep fresh sessions, but are never resume targets.
	const repo = join(root, "git");
	await mkdir(repo);
	execFileSync("git", ["init", "-q", repo]);
	await writeFile(join(repo, "file"), "fixture\n");
	execFileSync("git", ["-C", repo, "add", "file"]);
	execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
	const worktree = await runSubagent({ cwd: repo, task: "worktree fresh", worktree: true });
	assert.equal(worktree.status, "completed");
	assert.equal(worktree.metadata.session.keep, true);
	assert.ok(worktree.metadata.session.file);
	await assert.rejects(() => runSubagent({ cwd: repo, task: "inspect", session: { mode: "resume", runId: worktree.runId } }), /worktree/);

	// Tmux and headless share the exact session argv builder (no tmux/provider needed here).
	const forkRecord = await readRecord(fork);
	const argv = buildPiArgv({ agent: "fork-worker", task: "inspect", runId: fork.runId, sessionLaunch: { session: forkRecord.session, config: forkRecord.sessionConfig } });
	assert.equal(flag(argv, "--fork"), forkRecord.session.forkSnapshot);
	console.log(JSON.stringify({ name: "check-session-continuity", status: "completed", modes: ["fresh+keep", "keep:false", "resume", "fork", "resume-fork", "durable-resume", "durable-fork", "parallel", "worktree-fresh"] }));
} finally {
	process.env.PATH = previous.PATH;
	for (const [key, value] of [["PI_SUBAGENT_SESSION_TEST_LOG", previous.log], ["PI_SUBAGENT_FORK_PARENT_SESSION_ID", previous.cache]]) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	await rm(root, { recursive: true, force: true });
}
