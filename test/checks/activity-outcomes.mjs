#!/usr/bin/env node
// Verifies generic tool execution outcome tracking in activity.json:
// consecutive error counting, secret-safe normalized error fingerprinting,
// reset on success, and headless runner persistence.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AttemptActivityRecorder, ATTEMPT_ACTIVITY_FILE } = await jiti.import(
	resolve("src/runners/activity.ts"),
);
const { runSubagent } = await jiti.import(resolve("src/api.ts"));

const root = await mkdtemp(join(tmpdir(), "pi-subagent-activity-outcomes-"));
const oldPath = process.env.PATH;

try {
	// 1. Unit checks on AttemptActivityRecorder
	const attemptDir = join(root, "attempt");
	await mkdir(attemptDir, { recursive: true });
	const recorder = new AttemptActivityRecorder(attemptDir, "/work");

	for (let i = 1; i <= 4; i += 1) {
		recorder.processEvent({
			type: "tool_execution_start",
			toolCallId: `e${i}`,
			toolName: "bash",
			args: { command: "curl -H 'Authorization: Bearer sk-secret-999' https://example.test" },
		});
		recorder.processEvent({
			type: "tool_execution_end",
			toolCallId: `e${i}`,
			toolName: "bash",
			isError: true,
			result: { content: [{ text: `exit code 1: ECONNREFUSED 127.0.0.1:${9000 + i} sk-secret-999` }] },
		});
	}
	await recorder.flush();

	const rawErr = await readFile(join(attemptDir, ATTEMPT_ACTIVITY_FILE), "utf8");
	const errActivity = JSON.parse(rawErr);
	assert.equal(errActivity.toolCalls, 4, "only tool starts increment toolCalls");
	assert.equal(errActivity.lastOutcome, "error");
	assert.equal(errActivity.consecutiveErrors, 4);
	assert.equal(errActivity.lastErrorTool, "bash");
	assert.match(errActivity.lastErrorFingerprint, /^err:[0-9a-f]{12}$/);
	assert.doesNotMatch(
		rawErr,
		/sk-secret-999|Authorization|ECONNREFUSED/,
		"raw error text and secrets must never be written to activity.json",
	);

	// Numbers are normalized out so repeating the same failure with different port/line numbers shares a fingerprint.
	const fpFirst = errActivity.lastErrorFingerprint;
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "e5", toolName: "bash", args: { command: "x" } });
	recorder.processEvent({
		type: "tool_execution_end",
		toolCallId: "e5",
		toolName: "bash",
		isError: true,
		result: { content: [{ text: "exit code 1: ECONNREFUSED 127.0.0.1:4242 sk-secret-999" }] },
	});
	await recorder.flush();
	const errActivity2 = JSON.parse(await readFile(join(attemptDir, ATTEMPT_ACTIVITY_FILE), "utf8"));
	assert.equal(errActivity2.consecutiveErrors, 5);
	assert.equal(errActivity2.lastErrorFingerprint, fpFirst);

	// Subsequent success clears consecutive error counters cleanly.
	recorder.processEvent({ type: "tool_execution_start", toolCallId: "ok1", toolName: "read", args: { path: "/work/a.ts" } });
	recorder.processEvent({ type: "tool_execution_end", toolCallId: "ok1", toolName: "read", isError: false, result: {} });
	await recorder.flush();
	const okActivity = JSON.parse(await readFile(join(attemptDir, ATTEMPT_ACTIVITY_FILE), "utf8"));
	assert.equal(okActivity.toolCalls, 6);
	assert.equal(okActivity.lastOutcome, "ok");
	assert.equal(okActivity.consecutiveErrors, undefined);
	assert.equal(okActivity.lastErrorTool, undefined);
	assert.equal(okActivity.lastErrorFingerprint, undefined);

	// 2. End-to-end headless runner persists error outcome metadata in activity.json
	const cwd = join(root, "workspace");
	const bin = join(root, "bin");
	await mkdir(cwd, { recursive: true });
	await mkdir(bin, { recursive: true });
	await writeFile(
		join(bin, "pi"),
		`#!${process.execPath}
const emit = (ev) => console.log(JSON.stringify(ev));
emit({ type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "false" } });
emit({ type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: true, result: { content: [{ text: "secret-leak-token failed" }] } });
emit({ type: "tool_execution_start", toolCallId: "2", toolName: "bash", args: { command: "false" } });
emit({ type: "tool_execution_end", toolCallId: "2", toolName: "bash", isError: true, result: { content: [{ text: "secret-leak-token failed" }] } });
emit({ type: "message_end", message: { role: "assistant", provider: "fake", model: "m", stopReason: "stop", content: [{ type: "text", text: "done" }] } });
`,
	);
	await chmod(join(bin, "pi"), 0o700);
	process.env.PATH = `${bin}:${oldPath ?? ""}`;

	const result = await runSubagent({
		cwd,
		backend: "headless",
		agent: "worker",
		task: "emit tool errors",
		timeoutMs: 10_000,
	});
	assert.equal(result.status, "completed");
	const runActivityPath = join(cwd, ".pi/agent/runs", result.runId, "attempts", result.attemptId, ATTEMPT_ACTIVITY_FILE);
	const runActivityRaw = await readFile(runActivityPath, "utf8");
	const runActivity = JSON.parse(runActivityRaw);
	assert.equal(runActivity.toolCalls, 2);
	assert.equal(runActivity.lastOutcome, "error");
	assert.equal(runActivity.consecutiveErrors, 2);
	assert.equal(runActivity.lastErrorTool, "bash");
	assert.match(runActivity.lastErrorFingerprint, /^err:[0-9a-f]{12}$/);
	assert.doesNotMatch(runActivityRaw, /secret-leak-token/);

	console.log(JSON.stringify({ name: "check-activity-outcomes", status: "completed" }, null, 2));
} finally {
	process.env.PATH = oldPath;
	await rm(root, { recursive: true, force: true });
}
