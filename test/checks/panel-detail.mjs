#!/usr/bin/env node
// What /subagent panel shows beyond the run list: the task each run was given,
// what a running run is doing now (activity.json), the requested model, effort
// and speed, and the result or error. Runs real headless subagents against a
// provider-free fake `pi`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AttemptActivityRecorder, ATTEMPT_ACTIVITY_FILE } = await jiti.import(
	resolve("src/runners/activity.ts"),
);
const { SubagentPanel } = await jiti.import(resolve("src/panel.ts"));

const stripAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(predicate, label) {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await sleep(25);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

const root = await mkdtemp(join(tmpdir(), "pi-subagent-panel-detail-"));
const oldPath = process.env.PATH;
try {
	// ---- activity recorder: tool name always, the path of file tools only ----
	const attemptDir = join(root, "attempt");
	await mkdir(attemptDir);
	const recorder = new AttemptActivityRecorder(attemptDir, "/work");
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/work/src/a.ts" } });
	await recorder.flush();
	const activityPath = join(attemptDir, ATTEMPT_ACTIVITY_FILE);
	let activity = JSON.parse(await readFile(activityPath, "utf8"));
	assert.equal(activity.toolCalls, 1);
	assert.deepEqual(
		{ name: activity.lastTool.name, target: activity.lastTool.target },
		{ name: "read", target: "src/a.ts" },
		"a path inside the child cwd is shown relative",
	);
	recorder.processEvent({ type: "tool_execution_end", toolCallId: "1", toolName: "read", result: {} });
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "2", toolName: "bash", args: { command: "curl -H 'Authorization: Bearer sk-secret-123' x" } });
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "3", toolName: "grep", args: { pattern: "password=hunter2", path: "/etc/\u001b[31mconf\nx" } });
	await recorder.flush();
	const activityText = await readFile(activityPath, "utf8");
	activity = JSON.parse(activityText);
	assert.equal(activity.toolCalls, 3, "only tool starts count");
	assert.equal(activity.lastTool.name, "grep");
	assert.equal(activity.lastTool.target, "/etc/ [31mconf x", "control characters are removed");
	assert.doesNotMatch(activityText, /sk-secret|hunter2|Authorization/, "commands and patterns are never recorded");
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "4", toolName: "bash", args: { command: "ls" } });
	await recorder.flush();
	activity = JSON.parse(await readFile(activityPath, "utf8"));
	assert.equal(activity.lastTool.target, undefined, "bash shows its name only");

	// ---- real headless runs through the extension tool -----------------------
	const cwd = join(root, "workspace");
	const bin = join(root, "bin");
	await mkdir(cwd);
	await mkdir(bin);
	await writeFile(
		join(bin, "pi"),
		`#!${process.execPath}
const task = process.argv.at(-1);
const emit = (event) => console.log(JSON.stringify(event));
emit({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: process.cwd() + "/src/app.ts" } });
emit({ type: "tool_execution_end", toolCallId: "1", toolName: "read", result: {}, isError: false });
emit({ type: "tool_execution_start", toolCallId: "2", toolName: "bash", args: { command: "echo TOKEN=sk-live-999" } });
emit({ type: "tool_execution_end", toolCallId: "2", toolName: "bash", result: {}, isError: false });
if (task.includes("please fail")) {
  process.stderr.write("boom details\\n");
  process.exit(2);
}
const usage = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
emit({ type: "message_end", message: { role: "assistant", provider: "fake", model: "gpt-fake", usage, stopReason: "stop", content: [{ type: "text", text: "done: first line\\nsecond line" }] } });
`,
	);
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${oldPath ?? ""}`;
	const extension = await jiti.import(resolve("src/index.ts"));
	let tool;
	(extension.default ?? extension)({ registerCommand() {}, registerTool(value) { tool = value; } });
	const sessionId = "sess-redact-123";
	const execute = async (args) => {
		const response = await tool.execute(
			"panel-detail",
			{ cwd, ...args },
			new AbortController().signal,
			() => {},
			{ cwd, sessionManager: { getSessionId: () => sessionId } },
		);
		return JSON.parse(response.content[0].text);
	};
	const task = `Summarize the panel data\nmention ${sessionId} here\n`;
	const done = await execute({
		backend: "headless",
		agent: "scout",
		task,
		model: "fake/gpt-fake",
		thinking: "high",
		speed: "fast",
		timeoutMs: 10_000,
	});
	assert.equal(done.status, "completed");
	const doneDir = join(cwd, ".pi/agent/runs", done.runId, "attempts", done.attemptId);
	assert.equal(await readFile(join(doneDir, "task.md"), "utf8"), task, "a foreground run keeps its task");
	const runJson = JSON.parse(await readFile(join(cwd, ".pi/agent/runs", done.runId, "run.json"), "utf8"));
	assert.deepEqual(
		[runJson.agent, runJson.model, runJson.thinking, runJson.speed],
		["scout", "fake/gpt-fake", "high", "fast"],
		"run.json records the requested model, effort and speed",
	);
	const doneActivity = await readFile(join(doneDir, ATTEMPT_ACTIVITY_FILE), "utf8");
	assert.deepEqual(
		(({ toolCalls, lastTool }) => [toolCalls, lastTool.name, lastTool.target])(JSON.parse(doneActivity)),
		[2, "bash", undefined],
	);
	assert.doesNotMatch(doneActivity, /sk-live/, "the child's commands never reach activity.json");

	const failed = await execute({ backend: "headless", agent: "worker", task: "please fail now", timeoutMs: 10_000 });
	assert.equal(failed.status, "failed");

	const asyncTask = "Background job\nwith a second line";
	const started = await execute({ backend: "headless", agent: "bg", task: asyncTask, async: true, timeoutMs: 10_000 });
	await execute({ action: "wait", runId: started.runId, attemptId: started.attemptId, timeoutMs: 20_000, pollIntervalMs: 50 });
	assert.equal(
		await readFile(join(cwd, ".pi/agent/runs", started.runId, "attempts", started.attemptId, "task.md"), "utf8"),
		asyncTask,
		"a durable worker's task file is kept as written",
	);

	// ---- the panel shows the recorded data -----------------------------------
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	const panel = new SubagentPanel(cwd, theme, { requestRender() {} }, () => {}, sessionId);
	const view = (width = 100) => stripAnsi(panel.render(width).join("\n"));
	const select = async (agent) => {
		for (let index = 0; index < 4 && !/^▸ \S (\S+)/m.exec(view())?.[1]?.startsWith(agent); index += 1)
			panel.handleInput("down");
		assert.match(view(), new RegExp(`^▸ \\S ${agent}`, "m"));
	};
	try {
		await waitFor(() => /bg\s+Background job/.test(view()), "list with task lines");
		let text = view();
		assert.match(text, /✓ scout\s+Summarize the panel data/, "the row shows the task's first line");
		assert.match(text, /✗ worker\s+please fail now/);
		await select("scout");
		await waitFor(() => /result\s+done: first line/.test(view()), "result preview");
		assert.match(view(), /model\s+gpt-fake · high · fast · 1\.5k tokens · \$0\.03/);
		panel.handleInput("\r");
		await waitFor(() => /Result\n\s+done: first line\n\s+second line/.test(view()), "detail result");
		text = view();
		assert.match(text, /Task\n\s+Summarize the panel data\n\s+mention \[session\] here/, "the session id is redacted");
		assert.doesNotMatch(text, new RegExp(sessionId));
		assert.match(text, /Model\n\s+gpt-fake · high · fast/);
		panel.handleInput("\u001b");
		await select("worker");
		await waitFor(() => /error\s+.*boom details/.test(view()), "error preview");
		panel.handleInput("\r");
		await waitFor(() => /Error\n[^\n]*\n\s+boom details\n\s+last tool: bash/.test(view()), "detail error");
		assert.match(view(), /l stderr/);
		panel.handleInput("l");
		await waitFor(() => /· stderr\n─+\nboom details/.test(view()), "stderr view");
		panel.handleInput("\u001b");
		panel.handleInput("\u001b");

		// Pi keeps PageUp/PageDown for itself; Space/b, Ctrl+D/U and g/G page.
		await writeFile(
			join(doneDir, "output.log"),
			Array.from({ length: 80 }, (_, index) => `output line ${index + 1}`).join("\n"),
		);
		await select("scout");
		panel.handleInput("\r");
		panel.handleInput("o");
		await waitFor(() => /output line 1\n/.test(view()), "long output view");
		const position = () => /scroll · (\d+-\d+\/\d+)/.exec(view())?.[1];
		assert.equal(position(), "1-26/80");
		for (const [key, expected] of [
			[" ", "27-52/80"],
			["b", "1-26/80"],
			["\u0004", "27-52/80"],
			["\u0015", "1-26/80"],
			["G", "55-80/80"],
			["g", "1-26/80"],
			["\u001b[4~", "55-80/80"],
			["\u001b[1~", "1-26/80"],
		]) {
			panel.handleInput(key);
			assert.equal(position(), expected, `key ${JSON.stringify(key)}`);
		}
		panel.handleInput("\u001b");
		panel.handleInput("\u001b");

		// Files a child could plant: a symlink is not followed, a FIFO cannot
		// block the panel, and terminal escapes in run.json never render.
		const secret = join(root, "secret.txt");
		await writeFile(secret, "TOP-SECRET-CONTENT\n");
		await rm(join(doneDir, "output.log"));
		await symlink(secret, join(doneDir, "output.log"));
		const failedDir = join(cwd, ".pi/agent/runs", failed.runId, "attempts", failed.attemptId);
		await rm(join(failedDir, "stderr.log"));
		execFileSync("mkfifo", [join(failedDir, "stderr.log")]);
		const doneRunJson = join(cwd, ".pi/agent/runs", done.runId, "run.json");
		await writeFile(
			doneRunJson,
			JSON.stringify({ ...JSON.parse(await readFile(doneRunJson, "utf8")), agent: "evil\u001b[2Jname\nx" }),
		);
		panel.handleInput("r");
		await waitFor(() => /evilname x/.test(view()), "escape-free agent name");
		assert.doesNotMatch(panel.render(100).join("\n"), /\u001b\[2J/);
		await select("evilname");
		panel.handleInput("\r");
		await waitFor(() => /Result\n\s+no output/.test(view()), "a symlinked output is not read");
		panel.handleInput("o");
		await waitFor(() => /No output recorded\./.test(view()), "output view refuses the symlink");
		assert.doesNotMatch(view(), /TOP-SECRET/);
		panel.handleInput("\u001b");
		panel.handleInput("\u001b");
		await select("worker");
		panel.handleInput("\r");
		await waitFor(() => /Error\n\s+model error\n\s+last tool: bash/.test(view()), "a FIFO stderr is skipped");
	} finally {
		panel.dispose();
	}

	console.log(
		JSON.stringify(
			{
				name: "check-panel-detail",
				status: "completed",
				providerCalls: 0,
				checks: [
					"activity.json: tool count, file-tool paths only, no commands",
					"task.md for foreground runs, durable worker task kept",
					"run.json model/thinking/speed",
					"list task line, result/error preview, model line with usage",
					"detail task/result/error, session id redaction, stderr view",
					"space/b, ctrl+d/u and g/G page a long view",
					"no symlink following, no FIFO blocking, no escapes from run.json",
				],
			},
			null,
			2,
		),
	);
} finally {
	if (oldPath === undefined) delete process.env.PATH;
	else process.env.PATH = oldPath;
	await rm(root, { recursive: true, force: true });
}
