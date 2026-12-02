#!/usr/bin/env node
// Edge cases for what /subagent panel shows: very long or huge files, emoji
// and other wide text, terminal escapes, progress bars, binary output, empty
// and missing files, long names, big numbers. Every line of every view must
// fit the terminal by pi-tui's own measure (Pi throws otherwise), carry no
// terminal controls of its own, and render quickly.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";
import { visibleWidth } from "@earendil-works/pi-tui";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { SubagentPanel } = await jiti.import(resolve("src/panel.ts"));

const root = await mkdtemp(join(tmpdir(), "pi-subagent-panel-edge-"));
const cwd = join(root, "workspace");
const sessionId = "sess-edge-0001";
const oldIndex = process.env.PI_SUBAGENT_RUN_INDEX_DIR;
const indexDir = join(root, "index");
process.env.PI_SUBAGENT_RUN_INDEX_DIR = indexDir;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function writeRun(id, o) {
	const runsDir = ".pi/agent/runs";
	const runId = `run_${(now - o.startedAgo).toString(36)}_${id}`;
	const attemptId = `attempt_${id}`;
	const rel = (file) => `${runsDir}/${runId}/attempts/${attemptId}/${file}`;
	const dir = join(cwd, runsDir, runId, "attempts", attemptId);
	await mkdir(dir, { recursive: true });
	if (o.task !== undefined) await writeFile(join(dir, "task.md"), o.task);
	if (o.output !== undefined) await writeFile(join(dir, "output.log"), o.output);
	if (o.stderr !== undefined) await writeFile(join(dir, "stderr.log"), o.stderr);
	if (o.activity !== undefined) await writeFile(join(dir, "activity.json"), o.activity);
	const running = o.status === "running";
	const started = iso(now - o.startedAgo);
	const completed = running ? null : iso(now - (o.doneAgo ?? 1_000));
	const workspace = { mode: "shared", cwd, worktreePath: o.worktree ?? null };
	await writeFile(join(dir, "result.json"), JSON.stringify({ schemaVersion: 2, runId, attemptId, backend: "headless", status: o.status, failureKind: o.failureKind ?? null, cwd, startedAt: started, completedAt: completed, durationMs: null, workspace, sandbox: { enabled: false }, exitCode: 0, signal: null, artifacts: [{ type: "stderr", path: rel("stderr.log") }, { type: "output", path: rel("output.log") }, { type: "result", path: rel("result.json") }], metadata: { contextLengthExceeded: false, ...(o.metadata ?? {}) } }));
	await writeFile(join(cwd, runsDir, runId, "run.json"), JSON.stringify({ schemaVersion: 2, runId, parentSessionId: sessionId, agent: o.agent, model: o.model, thinking: o.thinking, speed: o.speed, mode: "single", status: o.status, failureKind: o.failureKind ?? null, dependency: null, backend: "headless", cwd, runsDir, startedAt: started, updatedAt: completed ?? iso(now), completedAt: completed, activeAttemptId: running ? attemptId : null, latestAttemptId: attemptId, attempts: [{ attemptId, status: o.status, backend: "headless", failureKind: o.failureKind ?? null, startedAt: started, updatedAt: iso(now), heartbeatAt: iso(now), completedAt: completed, artifactCwd: cwd, resultPath: rel("result.json"), outputPath: rel("output.log"), stderrPath: rel("stderr.log"), workspace, ...(running ? { process: { pid: process.pid } } : {}) }] }));
	await mkdir(indexDir, { recursive: true });
	await writeFile(join(indexDir, `${runId}.json`), JSON.stringify({ schemaVersion: 1, runId, cwd, runsDir, parentSessionId: sessionId, updatedAt: iso(now) }));
	return runId;
}

const emoji = "✅ 배포 확인 ⚠️ 롤백 준비 ❤️ 1️⃣ 🇰🇷 👨‍👩‍👧 ☕⭐🀄 ✔️ ©️";
const huge = Array.from({ length: 60_000 }, (_, i) => `line ${i} ${"x".repeat(i % 50)}`).join("\n");
const ids = {
	longline: await writeRun("aaaa01", { agent: "longline", status: "completed", startedAgo: 9_000_000, doneAgo: 4 * 86_400_000, task: `${"긴작업".repeat(200)}\n`, output: "eyJ".repeat(8_000), metadata: { model: "gpt-x", usage: { totalTokens: 1_234_567_890, cost: { total: 1234.5 } } } }),
	huge: await writeRun("aaaa02", { agent: "huge", status: "completed", startedAgo: 300_000, task: "Make a 5 MB report", output: `${huge}\n${huge}\n${huge}` }),
	emoji: await writeRun("aaaa03", { agent: "emoji", status: "running", startedAgo: 3_700_000, task: `${emoji}\n${emoji.repeat(6)}`, output: `${emoji}\n`.repeat(50), activity: JSON.stringify({ schemaVersion: 1, toolCalls: 3, lastTool: { name: "read", target: `src/${emoji}.ts` } }), model: "openai-codex/gpt-6.2-sol", thinking: "high", speed: "ultrafast" }),
	escapes: await writeRun("aaaa04", { agent: "escapes", status: "completed", startedAgo: 200_000, task: "\ufeff```bash\n---\n# Run the build\nnpm run build", output: "\u001b[31mred\u001b[0m \u001b]8;;https://x.test\u0007link\u001b]8;;\u0007 \u001b]0;title\u0007\u001b7\u001b(Bdone\r\nprogress 10%\rprogress 55%\rprogress 100%\nbell\u0007 back\bspace nul\u0000 del\u007f c1\u009b\ttab\tsep\nwin\r\nline\u2028sep\u00ad \u202eevil\u202c\n", stderr: "warn\r\n" }),
	binary: await writeRun("aaaa05", { agent: "binary", status: "completed", startedAgo: 100_000, task: "Dump the binary", output: Buffer.from(Array.from({ length: 20_000 }, (_, i) => (i * 7919) % 256)) }),
	empty: await writeRun("aaaa06", { agent: "empty", status: "completed", startedAgo: 50_000, task: "\n\n   \n", output: "\n  \n\t\n", stderr: "" }),
	missing: await writeRun("aaaa07", { agent: undefined, status: "failed", failureKind: "internal_weird_kind", startedAgo: 40_000, activity: "{not json" }),
	stderr: await writeRun("aaaa08", { agent: "a-really-long-agent-name-that-keeps-going-and-going", status: "failed", failureKind: "timeout", startedAgo: 30_000, task: "x", stderr: `${"at minified.js:1:".repeat(3_000)}\nError: boom\n`, model: "openrouter/anthropic/claude-sonnet-4.5-20250929-extended-thinking-preview:xhigh" }),
	cjk: await writeRun("aaaa09", { agent: "한국어에이전트이름", status: "completed", startedAgo: 20_000, task: "가".repeat(3_000), output: `${"漢字かなカナ한글".repeat(400)}\n${"Z̴̡a̶l̷g̸o ".repeat(50)}\nمرحبا بالعالم ${"ผู้ใหญ่".repeat(20)}\n`, metadata: { usage: { totalTokens: 0, cost: { total: 0 } } } }),
	manylines: await writeRun("aaaa10", { agent: "manylines", status: "completed", startedAgo: 10_000, task: Array.from({ length: 100 }, (_, i) => `step ${i}`).join("\n"), output: `${sessionId} leaked\n` }),
};

const themes = {
	plain: { fg: (_c, t) => t, bold: (t) => t },
	ansi: { fg: (_c, t) => `\u001b[38;5;141m${t}\u001b[39m`, bold: (t) => `\u001b[1m${t}\u001b[22m` },
};
const widths = [12, 20, 30, 41, 56, 80, 100, 160, 240];
const problems = [];
let renders = 0;
let slowest = { ms: 0, where: "" };
let slowestFirst = { ms: 0, where: "" };
function check(panel, theme, where) {
	for (const width of widths) {
		// The first render at a width wraps the file; later ones (key presses,
		// live refreshes) reuse it.
		let started = performance.now();
		panel.render(width);
		let ms = performance.now() - started;
		if (ms > slowestFirst.ms) slowestFirst = { ms, where: `${where} @${width}` };
		started = performance.now();
		const lines = panel.render(width);
		ms = performance.now() - started;
		renders += 2;
		if (ms > slowest.ms) slowest = { ms, where: `${where} @${width}` };
		if (lines.length > 30) problems.push(`${where} @${width}: ${lines.length} lines`);
		lines.forEach((line, index) => {
			if (visibleWidth(line) > width) problems.push(`${where} @${width} line ${index}: width ${visibleWidth(line)}`);
			const controls = (theme === "plain" ? line : line.replace(/\u001b\[[0-9;]*m/g, "")).match(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\u202a-\u202e\u2066-\u2069]/);
			if (controls) problems.push(`${where} @${width} line ${index}: control U+${controls[0].codePointAt(0).toString(16)}`);
			if (line.includes(sessionId)) problems.push(`${where}: session id`);
		});
	}
}

const texts = {};
const narrowHeaders = {};
try {
	for (const [themeName, theme] of Object.entries(themes)) {
		const panel = new SubagentPanel(cwd, theme, { requestRender() {} }, () => {}, sessionId);
		clearInterval(panel.timer);
		while (panel.loading || panel.snapshot.runs.length === 0) await sleep(20);
		assert.equal(panel.snapshot.runs.length, Object.keys(ids).length);
		check(panel, themeName, "list");
		if (themeName === "plain") narrowHeaders.list = panel.render(40)[0];
		for (const run of panel.snapshot.runs) {
			const name = Object.entries(ids).find(([, id]) => id === run.runId)?.[0];
			while (panel.snapshot.runs[panel.selectedRun]?.runId !== run.runId) panel.handleInput("down");
			while (panel.detail?.key !== run.key) await sleep(10);
			check(panel, themeName, `${name} list`);
			if (themeName === "plain") texts[`${name} list`] = panel.render(100).join("\n");
			panel.handleInput("\r");
			check(panel, themeName, `${name} detail`);
			if (themeName === "plain") texts[`${name} detail`] = panel.render(100).join("\n");
			if (themeName === "plain" && name === "stderr") narrowHeaders.detail = panel.render(30)[0];
			panel.handleInput("G");
			check(panel, themeName, `${name} detail end`);
			panel.handleInput("i");
			check(panel, themeName, `${name} info`);
			panel.handleInput("\u001b");
			for (const key of ["t", "o", "l"]) {
				panel.handleInput(key);
				while (panel.text?.key !== run.key || panel.text.kind !== { t: "task", o: "output", l: "stderr" }[key]) await sleep(10);
				check(panel, themeName, `${name} ${key}`);
				if (themeName === "plain") texts[`${name} ${key}`] = panel.render(100).join("\n");
				if (themeName === "plain" && name === "stderr" && key === "o") narrowHeaders.output = panel.render(30)[0];
				panel.handleInput("G");
				check(panel, themeName, `${name} ${key} end`);
				panel.handleInput("\u001b");
			}
			panel.handleInput("\u001b");
		}
		panel.dispose();
	}
	assert.deepEqual(problems.slice(0, 15), [], `${problems.length} problems`);

	const view = (key) => texts[key];
	assert.match(view("escapes list"), /result\s+red link done/, "escapes, OSC links and titles are removed");
	assert.match(view("escapes o"), /^progress 100%$/m, "a progress bar shows its last state");
	assert.match(view("escapes o"), /^win$/m, "CRLF lines end cleanly");
	assert.match(view("escapes o"), /^line$\n^sep/m, "a Unicode line separator breaks the line");
	assert.doesNotMatch(view("escapes o"), /title|8;;|\[31m/);
	assert.match(view("escapes list"), /escapes\s+Run the build/, "fences, rules and BOM are skipped for the task line");
	assert.match(view("huge o"), /· first 2 MB/, "a huge output says it shows the first 2 MB");
	assert.match(view("longline list"), /4d ago/, "ages beyond two days show days");
	assert.match(view("longline detail"), /1\.2B tokens · \$1234\.50/);
	assert.match(view("emoji list"), /1:01:\d\d/, "elapsed beyond an hour shows hours");
	assert.match(view("empty detail"), /Task\n\s+not recorded[\s\S]*Result\n\s+no output/);
	assert.doesNotMatch(view("cjk detail"), /tokens|\$0\.00/, "zero usage is left out");
	assert.match(view("missing detail"), /internal weird kind error/);
	assert.match(view("stderr detail"), /… earlier lines · l to read all/, "a huge stderr line is cut in the detail");
	assert.ok(view("stderr detail").split("\n").length <= 30);
	assert.match(view("manylines detail"), /… 94 more lines · t to read all/);
	// A long agent name gives way to the view name and state in the header.
	assert.match(narrowHeaders.output, /^‹ a-\S*… · output$/);
	assert.match(narrowHeaders.detail, /^‹ a-\S*…\s+✗ failed/);
	assert.match(view("manylines o"), /\[session\] leaked/);
	assert.match(view("binary list"), /result\s+binary output \(19\.5 KB\)/, "binary output is named, not dumped");
	assert.match(view("binary o"), /Binary output \(19\.5 KB\), not shown\./);
	assert.doesNotMatch(view("binary o"), /\ufffd/);
	assert.match(narrowHeaders.list, /^● Subagents\s+● 1 ✓ 7 ✗ 2$/, "a narrow header keeps every count");
	assert.ok(slowest.ms < 50, `slowest repeated render ${slowest.ms.toFixed(1)} ms at ${slowest.where}`);
	assert.ok(slowestFirst.ms < 1_000, `slowest first render ${slowestFirst.ms.toFixed(1)} ms at ${slowestFirst.where}`);

	console.log(JSON.stringify({ name: "check-panel-edge", status: "completed", renders, slowestRepeatedMs: Number(slowest.ms.toFixed(1)), slowestRepeatedAt: slowest.where, slowestFirstMs: Number(slowestFirst.ms.toFixed(1)), slowestFirstAt: slowestFirst.where }, null, 2));
} finally {
	if (oldIndex === undefined) delete process.env.PI_SUBAGENT_RUN_INDEX_DIR;
	else process.env.PI_SUBAGENT_RUN_INDEX_DIR = oldIndex;
	await rm(root, { recursive: true, force: true });
}
