#!/usr/bin/env node
import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

async function loadExtension() {
	const jiti = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
	});
	const mod = await jiti.import(resolve("src/index.ts"));
	return mod.default ?? mod;
}

async function loadRunRefModule() {
	const jiti = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
	});
	return await jiti.import(resolve("src/orchestrate/run-ref.ts"));
}

function stripAnsi(text) {
	return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function renderText(component, width = 120) {
	return stripAnsi(component.render(width).join("\n"));
}

/** List rows: selection marker, state icon, agent, task. */
function rowLines(text) {
	return text.split("\n").filter((line) => /^[▸ ] [●○✓✗!] /.test(line));
}

function selectedLine(text) {
	return text.split("\n").find((line) => line.startsWith("▸ ")) ?? "";
}

// Independent display-width oracle: wide East Asian / fullwidth / emoji code
// points occupy 2 terminal columns. Mirrors how the host TUI validates lines.
function displayWidth(text) {
	let width = 0;
	for (const ch of stripAnsi(text)) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
		const wide =
			(cp >= 0x1100 && cp <= 0x115f) ||
			(cp >= 0x2e80 && cp <= 0x303e) ||
			(cp >= 0x3041 && cp <= 0x33ff) ||
			(cp >= 0x3400 && cp <= 0x4dbf) ||
			(cp >= 0x4e00 && cp <= 0x9fff) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe30 && cp <= 0xfe6f) ||
			(cp >= 0xff00 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x1f300 && cp <= 0x1faff) ||
			(cp >= 0x20000 && cp <= 0x3fffd);
		width += wide ? 2 : 1;
	}
	return width;
}

async function waitFor(predicate, label) {
	const deadline = Date.now() + 2_000;
	let last;
	while (Date.now() < deadline) {
		last = predicate();
		if (last) return last;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function writeRun(cwd, runId, attemptId, options) {
	const attemptDir = join(cwd, ".pi/agent/runs", runId, "attempts", attemptId);
	await mkdir(attemptDir, { recursive: true });
	const outputRel = `.pi/agent/runs/${runId}/attempts/${attemptId}/output.log`;
	const resultRel = `.pi/agent/runs/${runId}/attempts/${attemptId}/result.json`;
	await writeFile(join(cwd, outputRel), `${options.log}\n`);
	const result = {
		schemaVersion: 2,
		runId,
		attemptId,
		taskId: attemptId,
		backend: options.backend ?? "headless",
		status: options.status,
		failureKind: options.failureKind ?? null,
		cwd,
		startedAt: options.startedAt ?? new Date(Date.now() - 90_000).toISOString(),
		completedAt:
			options.completedAt ??
			(options.status === "completed" || options.status === "failed"
				? new Date().toISOString()
				: null),
		durationMs:
			options.status === "running" || options.status === "pending"
				? null
				: 1000,
		workspace: {
			mode: "shared",
			cwd,
			worktreePath: options.worktreePath ?? null,
		},
		sandbox: { enabled: false },
		exitCode: options.status === "failed" ? 1 : 0,
		signal: null,
		metadata: { contextLengthExceeded: false, ...(options.metadata ?? {}) },
		...(options.thinking === undefined ? {} : { thinking: options.thinking }),
		artifacts: [
			{ type: "output", path: outputRel },
			{ type: "result", path: resultRel },
		],
	};
	await writeFile(join(cwd, resultRel), `${JSON.stringify(result, null, 2)}\n`);
	return { result, outputRel, resultRel };
}

async function writeIndexedRun(indexDir, cwd, runId, attemptId, options) {
	const { result, outputRel, resultRel } = await writeRun(
		cwd,
		runId,
		attemptId,
		options,
	);
	const now = new Date().toISOString();
	const runDir = join(cwd, ".pi/agent/runs", runId);
	await writeFile(
		join(runDir, "run.json"),
		`${JSON.stringify(
			{
				schemaVersion: 2,
				runId,
				...(options.parentSessionId
					? { parentSessionId: options.parentSessionId }
					: {}),
				mode: "single",
				status: options.status,
				failureKind: options.failureKind ?? null,
				dependency: options.dependency ?? null,
				backend: options.backend ?? "headless",
				cwd,
				runsDir: ".pi/agent/runs",
				startedAt: result.startedAt,
				updatedAt: options.updatedAt ?? now,
				completedAt: result.completedAt,
				activeAttemptId:
					options.status === "running" || options.status === "pending"
						? attemptId
						: null,
				latestAttemptId: attemptId,
				attempts: [
					{
						attemptId,
						status: options.status,
						backend: options.backend ?? "headless",
						failureKind: options.failureKind ?? null,
						startedAt: result.startedAt,
						updatedAt: options.updatedAt ?? now,
						...(options.heartbeatAt
							? { heartbeatAt: options.heartbeatAt }
							: {}),
						completedAt: result.completedAt,
						artifactCwd: cwd,
						resultPath: resultRel,
						outputPath: outputRel,
						workspace: result.workspace,
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	if (options.resultMtime !== undefined) {
		await utimes(
			join(cwd, resultRel),
			options.resultMtime,
			options.resultMtime,
		);
	}
	await mkdir(indexDir, { recursive: true });
	await writeFile(
		join(indexDir, `${runId}.json`),
		`${JSON.stringify(
			{
				schemaVersion: 1,
				runId,
				cwd,
				...(options.parentSessionId
					? { parentSessionId: options.parentSessionId }
					: {}),
				updatedAt: now,
			},
			null,
			2,
		)}\n`,
	);
}

async function main() {
	const register = await loadExtension();
	const { listRunLocators } = await loadRunRefModule();
	let registeredTool;
	let registeredCommand;
	register({
		registerTool(tool) {
			registeredTool = tool;
		},
		registerCommand(name, command) {
			registeredCommand = { name, ...command };
		},
	});

	assert.ok(registeredTool, "subagent tool should still register");
	assert.equal(
		typeof registeredTool.renderCall,
		"function",
		"subagent tool should render an informative active call row",
	);
	const callTheme = {
		fg(_color, text) {
			return text;
		},
		bold(text) {
			return text;
		},
	};
	const singleCallText = renderText(
		registeredTool.renderCall(
			{
				agent: "reviewer",
				task: "Review clipboard image paste behavior",
				async: true,
			},
			callTheme,
		),
		120,
	);
	assert.match(
		singleCallText,
		/subagent run · single · reviewer · Review clipboard image paste behavior · async/,
	);
	const parallelCallText = renderText(
		registeredTool.renderCall(
			{
				mode: "parallel",
				tasks: [{ task: "a" }, { task: "b" }],
				onComplete: "notify",
			},
			callTheme,
		),
		120,
	);
	assert.match(parallelCallText, /subagent run · parallel · 2 runs · notify/);
	const statusCallText = renderText(
		registeredTool.renderCall(
			{ action: "status", runId: "run_example", attemptId: "attempt-1" },
			callTheme,
		),
		120,
	);
	assert.match(statusCallText, /subagent status · run_example · attempt-1/);
	const narrowCallText = renderText(
		registeredTool.renderCall(
			{
				task: "Review-only task. Do not edit files. Do not exceed the available TUI width.",
				async: true,
			},
			callTheme,
		),
		30,
	);
	assert.ok(
		narrowCallText.length <= 30,
		"renderCall should truncate to the available render width",
	);
	const cjkCallText = renderText(
		registeredTool.renderCall(
			{
				task: "지금 터미널 复制不是硬链接 🚀🚀🚀 wide task text must clip safely",
				async: true,
			},
			callTheme,
		),
		30,
	);
	assert.ok(
		displayWidth(cjkCallText) <= 30,
		"renderCall should truncate wide CJK/emoji text to terminal width",
	);
	assert.ok(registeredCommand, "subagent command should register");
	assert.equal(registeredCommand.name, "subagent");
	assert.equal(typeof registeredCommand.handler, "function");
	assert.equal(
		registeredCommand.getArgumentCompletions("pa")?.[0]?.value,
		"panel",
	);
	assert.equal(registeredCommand.getArgumentCompletions("zzz"), null);

	const tempRoot = await mkdtemp(join(tmpdir(), "pi-subagent-panel-"));
	const oldIndexDir = process.env.PI_SUBAGENT_RUN_INDEX_DIR;
	const oldPanelNow = process.env.PI_SUBAGENT_PANEL_NOW_MS;
	const oldPruneAfter = process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS;
	const fixedPanelNow = Date.parse("2026-01-01T00:10:00.000Z");
	try {
		process.env.PI_SUBAGENT_PANEL_NOW_MS = String(fixedPanelNow);
		const cwd = join(tempRoot, "workspace");
		const indexDir = join(tempRoot, "run-index");
		process.env.PI_SUBAGENT_RUN_INDEX_DIR = indexDir;
		await mkdir(cwd, { recursive: true });

		const notifications = [];
		let customCalls = 0;
		async function runCommand(args, overrides = {}) {
			let component;
			let closeCount = 0;
			const ctx = {
				cwd,
				mode: "tui",
				hasUI: true,
				ui: {
					notify(message, level) {
						notifications.push({ message, level });
					},
					async custom(factory) {
						customCalls += 1;
						component = await factory(
							{ requestRender() {} },
							{
								fg(_color, text) {
									return text;
								},
								bg(_color, text) {
									return text;
								},
								bold(text) {
									return text;
								},
							},
							{},
							() => {
								closeCount += 1;
							},
						);
					},
				},
				...overrides,
			};
			await registeredCommand.handler(args, ctx);
			return { component, closeCount: () => closeCount };
		}

		await registeredCommand.handler("", {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: {
				notify: (message, level) => notifications.push({ message, level }),
			},
		});
		assert.ok(
			notifications.some((item) => item.message.includes("/subagent panel")),
			"wrong args should show usage",
		);

		const beforeNonTuiCustomCalls = customCalls;
		await runCommand("panel", { mode: "json", hasUI: false });
		assert.equal(
			customCalls,
			beforeNonTuiCustomCalls,
			"non-TUI should not open custom panel",
		);
		assert.ok(
			notifications.some((item) => item.message.includes("interactive TUI")),
			"non-TUI should warn",
		);

		const empty = await runCommand("panel");
		assert.ok(empty.component, "empty panel should open");
		await waitFor(
			() =>
				renderText(empty.component).includes(
					"No subagent runs in this workspace",
				),
			"empty render",
		);
		empty.component.handleInput("q");
		assert.equal(empty.closeCount(), 1, "q should close empty panel");
		const fullInvocation = await runCommand("/subagent panel");
		assert.ok(
			fullInvocation.component,
			"full slash invocation should open the panel",
		);
		fullInvocation.component.handleInput("q");
		assert.equal(
			fullInvocation.closeCount(),
			1,
			"q should close full-invocation panel",
		);

		await writeRun(cwd, "run_active", "attempt-1", {
			status: "running",
			backend: "headless",
			log: "active attempt one latest",
		});
		await writeRun(cwd, "run_active", "attempt-2", {
			status: "completed",
			backend: "headless",
			log: "active attempt two result",
			metadata: { model: "gpt-5.5-low" },
			thinking: "dead-thinking-probe",
		});
		await writeFile(
			join(cwd, ".pi/agent/runs/run_active/events.jsonl"),
			`${JSON.stringify({
				schemaVersion: 2,
				timestamp: "2026-01-01T00:00:01.000Z",
				type: "child.started",
				runId: "run_active",
				status: "running",
				message: "child task started",
				data: {
					childRunId: "run_child_panel",
					workflowRunId: "workflow_panel",
					taskId: "task-4",
				},
			})}\n${JSON.stringify({
				schemaVersion: 2,
				timestamp: "2026-01-01T00:00:02.000Z",
				type: "child.failed",
				runId: "run_active",
				status: "failed",
				message: "child model failed",
				data: {
					childRunId: "run_child_panel",
					workflowRunId: "workflow_panel",
					taskId: "task-4",
					failureKind: "model",
				},
			})}\n`,
		);
		await writeRun(cwd, "run_queued", "attempt-1", {
			status: "pending",
			backend: "headless",
			log: "queued waiting slot",
			completedAt: null,
		});
		await writeRun(cwd, "run_done", "attempt-1", {
			status: "completed",
			backend: "tmux",
			log: "done result ready",
			metadata: { model: "gpt-5.5-low" },
			thinking: "dead-thinking-probe",
		});
		await writeRun(cwd, "run_failed", "attempt-1", {
			status: "failed",
			backend: "inline",
			failureKind: "timeout",
			log: "failed timeout tail",
		});
		const retryFailed = await writeRun(cwd, "run_retry_success", "attempt-1", {
			status: "failed",
			backend: "inline",
			failureKind: "model",
			log: "first attempt failed",
			startedAt: "2026-01-01T00:00:00.000Z",
			completedAt: "2026-01-01T00:00:01.000Z",
		});
		const retryCompleted = await writeRun(
			cwd,
			"run_retry_success",
			"attempt-2",
			{
				status: "completed",
				backend: "inline",
				log: "retry attempt completed",
				startedAt: "2026-01-01T00:00:02.000Z",
				completedAt: "2026-01-01T00:00:03.000Z",
			},
		);
		await writeFile(
			join(cwd, ".pi/agent/runs/run_retry_success/run.json"),
			`${JSON.stringify(
				{
					schemaVersion: 2,
					runId: "run_retry_success",
					mode: "single",
					status: "completed",
					failureKind: null,
					dependency: null,
					backend: "inline",
					cwd,
					runsDir: ".pi/agent/runs",
					startedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: new Date().toISOString(),
					completedAt: "2026-01-01T00:00:03.000Z",
					activeAttemptId: null,
					latestAttemptId: "attempt-2",
					attempts: [
						{
							attemptId: "attempt-1",
							status: "failed",
							backend: "inline",
							failureKind: "model",
							startedAt: "2026-01-01T00:00:00.000Z",
							updatedAt: "2026-01-01T00:00:01.000Z",
							completedAt: "2026-01-01T00:00:01.000Z",
							artifactCwd: cwd,
							resultPath: retryFailed.resultRel,
							outputPath: retryFailed.outputRel,
							workspace: retryFailed.result.workspace,
						},
						{
							attemptId: "attempt-2",
							status: "completed",
							backend: "inline",
							failureKind: null,
							startedAt: "2026-01-01T00:00:02.000Z",
							updatedAt: "2026-01-01T00:00:03.000Z",
							completedAt: "2026-01-01T00:00:03.000Z",
							artifactCwd: cwd,
							resultPath: retryCompleted.resultRel,
							outputPath: retryCompleted.outputRel,
							workspace: retryCompleted.result.workspace,
						},
					],
				},
				null,
				2,
			)}\n`,
		);
		const scrollBase = Date.now();
		for (let index = 0; index < 24; index += 1) {
			await writeRun(
				cwd,
				`run_scroll_${String(index).padStart(2, "0")}`,
				"attempt-1",
				{
					status: "completed",
					backend: "headless",
					log: `scroll run ${index}`,
					startedAt: new Date(scrollBase - 90_000 + index).toISOString(),
					completedAt: new Date(scrollBase + index).toISOString(),
				},
			);
		}

		const panel = await runCommand("panel");
		const component = panel.component;
		assert.ok(component, "panel should open with runs");
		await waitFor(
			() => renderText(component).includes("run_active"),
			"runs render",
		);
		let text = renderText(component);
		assert.match(text, /Subagents · this workspace/, "cwd is the default scope without a session id");
		assert.match(text, /2 running · \d+ done · \d+ failed/, "header counts runs by state");
		let rows = rowLines(text);
		assert.match(rows[0], /^▸ /, "first run should be selected by default");
		assert.ok(
			rows.slice(0, 2).every((row) => /^[▸ ] [●○] /.test(row)),
			`active runs come first: ${rows.slice(0, 3).join(" | ")}`,
		);
		assert.match(text, /run_active/, "a run without a recorded task shows its run id");
		assert.match(
			text,
			/↑↓ select · enter open · tab conversation \/ workspace \/ all/,
			"footer lists the keys and the scope tabs",
		);
		assert.doesNotMatch(
			text,
			/Run ID|LOG TAIL|WORKSPACE|scope:|status:|shown|updated/,
			"the list keeps diagnostics out",
		);
		assert.doesNotMatch(
			text,
			/\binline\b|\bheadless\b|\btmux\b/,
			"backend labels should stay hidden in the list",
		);
		assert.doesNotMatch(text, /follow/, "follow toggle should not appear");
		for (let index = 0; index < 5 && !selectedLine(text).includes("run_active"); index += 1) {
			component.handleInput("down");
			text = renderText(component);
		}
		assert.match(selectedLine(text), /run_active/);
		await waitFor(
			() => /model\s+gpt-5\.5-low/.test(renderText(component)),
			"preview shows the selected run's model",
		);
		await waitFor(
			() => /now\s+no tool calls yet/.test(renderText(component)),
			"preview says what a running run is doing",
		);
		assert.doesNotMatch(
			renderText(component),
			/dead-thinking-probe/,
			"panel should not read nonexistent root-level thinking metadata",
		);

		// Only Enter opens the detail view; i, o and esc move between views.
		component.handleInput("\u001b[C");
		assert.match(renderText(component), /Subagents · this workspace/, "→ does not open the detail");
		component.handleInput("\r");
		await waitFor(
			() => /Children/.test(renderText(component)),
			"detail view",
		);
		text = renderText(component);
		assert.match(text, /‹ subagent\s+● running/);
		assert.match(text, /Task\n\s+not recorded/);
		assert.match(text, /Now\n\s+no tool calls yet/);
		assert.match(text, /Children\n\s+1 total · 0 running · 1 failed/);
		assert.match(text, /o output · i info · esc back/);
		assert.doesNotMatch(text, /Run ID|attempt-1|\.pi\/agent\/runs/, "ids and paths wait behind i");
		component.handleInput("i");
		text = renderText(component);
		assert.match(text, /‹ subagent · info/);
		assert.match(text, /run\s+run_active/);
		assert.match(text, /attempt\s+2\/2 · attempt-2/);
		assert.match(text, /attempts\s+attempt-1 running, attempt-2 done/);
		assert.match(text, /child failed\s+run_child_panel\/task-4 · model/);
		assert.match(text, /result\s+\.pi\/agent\/runs\/run_active\/attempts\/attempt-2\/result\.json/);
		assert.match(text, /Events\n[\s\S]*child\.failed · child model failed/);
		component.handleInput("\u001b");
		assert.match(renderText(component), /‹ subagent\s+● running/, "esc returns from info to detail");
		component.handleInput("o");
		await waitFor(
			() => renderText(component).includes("active attempt two result"),
			"output view",
		);
		assert.match(renderText(component), /‹ subagent · output/);
		component.handleInput("\u001b");
		component.handleInput("\u001b[D");
		assert.match(renderText(component), /Subagents · this workspace/, "← returns to the list");

		// Regression: CJK / wide-character content must not overflow the terminal
		// width. Code-unit length under-counts wide chars, so a narrow terminal
		// would otherwise emit a line wider than `width` and crash the host TUI.
		// Tabs count as zero columns in the host but draw as up to 8.
		const cjkLog =
			"지금 터미널 current folder에는 기존 큰 세션 하나만 보이고, Telegram의 최근 세션들은 root-level에만 있어서 안 보이는 상황입니다. 复制不是硬链接 🚀🚀🚀\tTAB\tSEPARATED";
		await writeRun(cwd, "run_cjk", "attempt-1", {
			status: "running",
			backend: "headless",
			log: cjkLog,
			completedAt: null,
		});
		await writeFile(
			join(cwd, ".pi/agent/runs/run_cjk/attempts/attempt-1/task.md"),
			`${cjkLog}\n${cjkLog}\n`,
		);
		component.handleInput("r");
		await waitFor(
			() => renderText(component).includes("지금 터미널"),
			"cjk run appears with its task line",
		);
		const assertFits = (label) => {
			// Regression: even below the preferred layout width, custom panel lines
			// must respect the host-provided terminal width.
			for (const renderWidth of [30, 41, 48, 72, 120, 200, 272]) {
				for (const rawLine of component.render(renderWidth)) {
					assert.ok(
						displayWidth(rawLine) <= renderWidth,
						`${label}: line exceeds width ${renderWidth}: ${displayWidth(rawLine)} cols`,
					);
					assert.doesNotMatch(rawLine, /\t/, `${label}: tabs must not reach the terminal`);
				}
			}
		};
		assertFits("list");
		rows = rowLines(renderText(component));
		const cjkIndex = rows.findIndex((row) => row.includes("지금 터미널"));
		const selectedIndex = rows.findIndex((row) => row.startsWith("▸ "));
		for (let index = selectedIndex; index > cjkIndex; index -= 1)
			component.handleInput("up");
		for (let index = selectedIndex; index < cjkIndex; index += 1)
			component.handleInput("down");
		assert.match(selectedLine(renderText(component)), /지금 터미널/);
		component.handleInput("\r");
		await waitFor(() => /Task\n\s+지금/.test(renderText(component)), "cjk detail");
		assertFits("detail");
		component.handleInput("t");
		await waitFor(() => /· task/.test(renderText(component)), "cjk task view");
		assertFits("task view");
		component.handleInput("\u001b");
		component.handleInput("o");
		await waitFor(() => renderText(component).includes("TAB"), "cjk output view");
		assertFits("output view");
		component.handleInput("\u001b");
		component.handleInput("i");
		assertFits("info view");
		component.handleInput("\u001b");
		component.handleInput("\u001b");

		// Selection wraps at both ends and follows ↑↓ in any key encoding.
		const runKeys = () => component.snapshot.runs.map((run) => run.runId);
		const selectedRunId = () => component.snapshot.runs[component.selectedRun]?.runId;
		while (component.selectedRun !== 0) component.handleInput("up");
		component.handleInput("up");
		assert.equal(selectedRunId(), runKeys().at(-1), "up on the first run should wrap to the last shown run");
		component.handleInput("\u001b[B");
		assert.equal(selectedRunId(), runKeys()[0], "down on the last shown run should wrap to the first run");
		component.handleInput("\u001b[B");
		assert.equal(selectedRunId(), runKeys()[1], "down should move to the next run");
		component.handleInput("\u001b[1;2B");
		assert.equal(selectedRunId(), runKeys()[2], "modified down sequence should move run selection");
		component.handleInput("k");
		assert.equal(selectedRunId(), runKeys()[1], "k should move up");

		text = renderText(component);
		assert.equal(component.snapshot.runs.length, 23, "all active runs plus 20 recent finished runs");
		assert.equal(component.snapshot.totalRuns, 30);
		assert.doesNotMatch(
			text,
			/run_failed/,
			"older terminal runs should be hidden before show more even when failed",
		);
		assert.match(text, /m more · q close/, "hidden older runs expose show more");
		component.handleInput("m");
		await waitFor(
			() => component.snapshot.runs.length === 30,
			"show more reveals all matching rows",
		);
		assert.doesNotMatch(renderText(component), /m more/, "show more hint hides when nothing is hidden");
		while (component.selectedRun !== 0) component.handleInput("up");
		for (let index = 0; index < 29; index += 1) component.handleInput("down");
		assert.equal(selectedRunId(), runKeys().at(-1), "show more includes older runs in navigation");
		assert.ok(selectedLine(renderText(component)).length > 0, "run list should scroll with selection");

		// Manual refresh re-reads the open output view.
		while (component.snapshot.runs[component.selectedRun]?.status !== "completed")
			component.handleInput("up");
		const doneRun = component.snapshot.runs[component.selectedRun];
		component.handleInput("\r");
		component.handleInput("o");
		const doneOutput = (await readFile(doneRun.tasks.at(-1).outputFile, "utf8")).trim();
		await waitFor(
			() => renderText(component).includes(doneOutput),
			"output view of a finished run",
		);
		await writeFile(doneRun.tasks.at(-1).outputFile, `${doneRun.runId}\nnew live tail\n`);
		component.handleInput("r");
		await waitFor(
			() => renderText(component).includes("new live tail"),
			"manual refresh updates the output view",
		);
		component.handleInput("ctrl+[");
		component.handleInput("ctrl+[");
		assert.equal(panel.closeCount(), 0, "esc steps back before closing");
		component.handleInput("\t");
		assert.match(renderText(component), /Subagents · all workspaces/, "tab switches the scope");
		component.handleInput("\u001b[Z");
		assert.match(renderText(component), /Subagents · this workspace/, "shift+tab switches back");
		component.handleInput("ctrl+[");
		assert.equal(panel.closeCount(), 1, "escape/ctrl+[ on the list should close the panel");
		const sessionId = "session-current-123";
		const otherSessionId = "session-other-456";
		const otherCwd = join(tempRoot, "other-workspace");
		await mkdir(otherCwd, { recursive: true });
		await writeIndexedRun(indexDir, cwd, "run_session_current", "attempt-1", {
			status: "completed",
			backend: "headless",
			parentSessionId: sessionId,
			log: `current session log ${sessionId}`,
		});
		await writeIndexedRun(
			indexDir,
			otherCwd,
			"run_session_other_cwd",
			"attempt-1",
			{
				status: "completed",
				backend: "headless",
				parentSessionId: sessionId,
				log: "same session in another cwd",
			},
		);
		await writeIndexedRun(
			indexDir,
			otherCwd,
			"run_session_other_owner",
			"attempt-1",
			{
				status: "completed",
				backend: "headless",
				parentSessionId: otherSessionId,
				log: "different session should not be in session scope",
			},
		);
		await writeIndexedRun(indexDir, otherCwd, "run_all_visible", "attempt-1", {
			status: "completed",
			backend: "headless",
			log: "legacy indexed run without session metadata",
		});
		await writeIndexedRun(indexDir, otherCwd, "run_clock", "attempt-1", {
			status: "completed",
			backend: "headless",
			parentSessionId: sessionId,
			updatedAt: new Date(fixedPanelNow - 65_000).toISOString(),
			log: "deterministic panel clock",
		});
		const freshHeartbeat = new Date(Date.now() - 10_000).toISOString();
		await writeIndexedRun(
			indexDir,
			cwd,
			"run_registry_fresh_active",
			"attempt-1",
			{
				status: "running",
				backend: "headless",
				parentSessionId: sessionId,
				updatedAt: freshHeartbeat,
				heartbeatAt: freshHeartbeat,
				resultMtime: new Date(Date.now() - 120_000),
				log: "registry heartbeat still fresh",
			},
		);
		await writeFile(
			join(indexDir, "run_stale.json"),
			`${JSON.stringify({ schemaVersion: 1, runId: "run_stale", cwd: join(tempRoot, "missing-workspace"), updatedAt: new Date().toISOString() }, null, 2)}\n`,
		);
		await writeFile(join(indexDir, "bad.json"), "{not-json\n");
		await mkdir(join(indexDir, "nested"));

		const scoped = await runCommand("panel", {
			sessionManager: { getSessionId: () => sessionId },
		});
		assert.ok(scoped.component, "session-scoped panel should open");
		await waitFor(() => {
			const current = renderText(scoped.component);
			return (
				current.includes("this conversation") &&
				current.includes("run_session_current")
			);
		}, "session scope render");
		text = renderText(scoped.component);
		assert.match(
			text,
			/run_session_current/,
			"session scope should include current cwd run",
		);
		assert.match(
			text,
			/run_clock[^\n]*1m ago/,
			"panel clock injection should make age rendering deterministic",
		);
		assert.match(
			text,
			/run_session_other_cwd/,
			"session scope should include same-session other cwd run",
		);
		assert.match(
			text,
			/● subagent\s+run_registry_fresh_active/,
			"fresh registry heartbeat should keep old active result files running",
		);
		assert.doesNotMatch(
			text,
			/✗ subagent\s+run_registry_fresh_active/,
			"fresh registry heartbeat should not render as stale failed",
		);
		assert.match(
			text,
			/other-workspace/,
			"session/all scopes should show a cwd hint",
		);
		assert.doesNotMatch(
			text,
			/run_session_other_owner/,
			"session scope should hide other sessions",
		);
		assert.doesNotMatch(
			text,
			/run_all_visible/,
			"session scope should hide indexed legacy runs without parent session",
		);
		assert.doesNotMatch(
			text,
			new RegExp(sessionId),
			"raw parent session id should not render",
		);

		// Regression: a scope switch while the initial load is still in flight
		// used to be dropped, so the previous scope's rows stayed on screen under
		// the new tab until the next live tick.
		const racing = await runCommand("panel", {
			sessionManager: { getSessionId: () => sessionId },
		});
		racing.component.handleInput("\t");
		const switchedAt = Date.now();
		assert.match(
			renderText(racing.component),
			/this workspace[\s\S]*Loading this workspace/,
			"an unloaded scope should render a loading state, not stale rows",
		);
		let sawPreviousScopeRows = false;
		await waitFor(() => {
			const current = renderText(racing.component);
			if (current.includes("run_session_other_cwd"))
				sawPreviousScopeRows = true;
			return (
				current.includes("this workspace") && current.includes("run_active")
			);
		}, "cwd scope after a mid-load switch");
		assert.equal(
			sawPreviousScopeRows,
			false,
			"session-scope rows must not render under the cwd tab",
		);
		assert.ok(
			Date.now() - switchedAt < 1_500,
			"a queued scope switch should load before the next live tick",
		);
		// Returning to a scope loaded earlier shows its rows at once.
		racing.component.handleInput("\u001b[Z");
		text = renderText(racing.component);
		assert.match(
			text,
			/this conversation[\s\S]*run_session_current/,
			"a previously loaded scope should render cached rows immediately",
		);
		assert.doesNotMatch(text, /Loading/);
		racing.component.handleInput("q");

		scoped.component.handleInput("\t");
		await waitFor(() => {
			const current = renderText(scoped.component);
			return (
				current.includes("this workspace") && current.includes("run_active")
			);
		}, "cwd scope render");
		text = renderText(scoped.component);
		assert.match(
			text,
			/run_active/,
			"cwd scope should include legacy cwd-local runs",
		);
		assert.equal(
			scoped.component.selectedRun,
			0,
			"scope changes should select the first run instead of preserving a previous-scope run",
		);
		assert.doesNotMatch(
			text,
			/run_session_other_cwd/,
			"cwd scope should not scan other workspaces",
		);

		scoped.component.handleInput("\t");
		await waitFor(() => {
			const current = renderText(scoped.component);
			return (
				current.includes("all workspaces") &&
				current.includes("run_session_other_owner")
			);
		}, "all scope render");
		text = renderText(scoped.component);
		assert.match(
			text,
			/run_session_other_owner/,
			"all scope should include indexed other-session runs",
		);
		assert.match(
			text,
			/run_all_visible/,
			"all scope should include indexed legacy runs",
		);
		assert.match(
			text,
			/run_active/,
			"all scope should include current cwd legacy runs without backfilling locators",
		);
		assert.doesNotMatch(
			text,
			/run_stale|stale \d|skipped \d/,
			"missing and malformed locators are left out without diagnostics in the list",
		);
		process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS = "0";
		await writeFile(
			join(indexDir, "run_prune_old.json"),
			`${JSON.stringify({ schemaVersion: 1, runId: "run_prune_old", cwd: join(tempRoot, "missing-pruned"), updatedAt: new Date(fixedPanelNow - 60_000).toISOString() }, null, 2)}\n`,
		);
		scoped.component.handleInput("r");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const pruned = await listRunLocators();
		assert.ok(
			!pruned.locators.some((locator) => locator.runId === "run_prune_old"),
			"old missing locator should be pruned from the global index",
		);
		if (oldPruneAfter === undefined)
			delete process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS;
		else process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS = oldPruneAfter;
		for (let index = 0; index < 30; index += 1) {
			await writeIndexedRun(
				indexDir,
				otherCwd,
				`run_all_cap_${String(index).padStart(2, "0")}`,
				"attempt-1",
				{
					status: "completed",
					backend: "headless",
					log: `all scope cap ${index}`,
				},
			);
		}
		scoped.component.handleInput("r");
		await waitFor(
			() =>
				scoped.component.snapshot.runs.length <
				scoped.component.snapshot.totalRuns,
			"all scope should cap default terminal rows at 50",
		);
		text = renderText(scoped.component);
		assert.match(
			text,
			/m more/,
			"all scope cap should expose show more when older runs are hidden",
		);
		scoped.component.handleInput("m");
		await waitFor(
			() =>
				scoped.component.snapshot.runs.length ===
				scoped.component.snapshot.totalRuns,
			"all scope show more should reveal all hidden terminal rows",
		);
		scoped.component.handleInput("q");
		assert.equal(scoped.closeCount(), 1, "q should close session-scoped panel");

		// Regression: run.json can keep saying "running" after its worker died
		// without finalizing the run (seen in the wild when a launch crashed
		// before any process existed). Once every attempt recorded as active is
		// found dead, the run must stop counting as active forever.
		const deadSessionId = "session-dead-789";
		const deadCwd = join(tempRoot, "dead-workspace");
		await mkdir(deadCwd, { recursive: true });
		await writeIndexedRun(indexDir, deadCwd, "run_dead_active", "attempt-1", {
			status: "running",
			backend: "headless",
			parentSessionId: deadSessionId,
			updatedAt: new Date(fixedPanelNow - 3_600_000).toISOString(),
			resultMtime: new Date(fixedPanelNow - 3_600_000),
			log: "worker died without finalizing",
		});
		// Between retries a run stays running while its only recorded attempt
		// failed normally; nothing shows it died, so it must stay running.
		await writeIndexedRun(indexDir, deadCwd, "run_retry_pending", "attempt-1", {
			status: "failed",
			failureKind: "model",
			backend: "headless",
			parentSessionId: deadSessionId,
			log: "first attempt failed; retry pending",
		});
		const retryRunJson = join(
			deadCwd,
			".pi/agent/runs/run_retry_pending/run.json",
		);
		const retryRecord = JSON.parse(await readFile(retryRunJson, "utf8"));
		await writeFile(
			retryRunJson,
			`${JSON.stringify({ ...retryRecord, status: "running", completedAt: null }, null, 2)}\n`,
		);
		const dead = await runCommand("panel", {
			sessionManager: { getSessionId: () => deadSessionId },
		});
		await waitFor(
			() => /run_retry_pending/.test(renderText(dead.component)),
			"dead-run session render",
		);
		text = renderText(dead.component);
		assert.match(
			text,
			/✗ subagent\s+run_dead_active[^\n]*stopped responding/,
			"a run whose recorded-active attempts all died should render failed",
		);
		assert.match(
			text,
			/● subagent\s+run_retry_pending/,
			"a running run without dead attempts should stay running",
		);
		assert.match(
			text,
			/· this conversation\s+1 running · 1 failed\n/,
			"a dead run must not count as active",
		);
		dead.component.handleInput("q");

		// Regression: runs kept under a custom runsDir (e.g. a dispatch batch at
		// `.pi/agent/runs/<batch>/<task>/<runId>`) are invisible to the direct
		// cwd scan; the cwd scope must find them through the index.
		const nestedCwd = join(tempRoot, "nested-workspace");
		const nestedRunsDir = ".pi/agent/runs/dispatch-batch/task-a";
		const nestedRunDir = join(nestedCwd, nestedRunsDir, "run_nested_dispatch");
		await mkdir(nestedRunDir, { recursive: true });
		const nestedAt = new Date(fixedPanelNow - 60_000).toISOString();
		await writeFile(
			join(nestedRunDir, "run.json"),
			`${JSON.stringify({ schemaVersion: 2, runId: "run_nested_dispatch", mode: "single", status: "completed", backend: "headless", cwd: nestedCwd, runsDir: nestedRunsDir, startedAt: nestedAt, updatedAt: nestedAt, completedAt: nestedAt, attempts: [{ attemptId: "attempt-1", status: "completed", backend: "headless", startedAt: nestedAt, updatedAt: nestedAt, completedAt: nestedAt }] }, null, 2)}\n`,
		);
		await writeFile(
			join(indexDir, "run_nested_dispatch.json"),
			`${JSON.stringify({ schemaVersion: 1, runId: "run_nested_dispatch", cwd: nestedCwd, runsDir: nestedRunsDir, updatedAt: nestedAt }, null, 2)}\n`,
		);
		const nested = await runCommand("panel", { cwd: nestedCwd });
		await waitFor(
			() => /run_nested_dispatch/.test(renderText(nested.component)),
			"cwd scope should include indexed runs under a custom runsDir",
		);
		text = renderText(nested.component);
		assert.match(
			text,
			/this workspace/,
			"no session id defaults to the cwd scope",
		);
		assert.equal(
			rowLines(text).length,
			1,
			"other workspaces' indexed runs stay out",
		);
		nested.component.handleInput("q");

		const executeCwd = join(tempRoot, "execute-workspace");
		await mkdir(executeCwd, { recursive: true });
		await writeIndexedRun(
			indexDir,
			executeCwd,
			"run_execute_signature",
			"attempt-1",
			{
				status: "completed",
				backend: "headless",
				log: "execute signature status",
			},
		);
		const newOrderStatus = await registeredTool.execute(
			"tool-call-new-order",
			{ action: "status", runId: "run_execute_signature" },
			() => {},
			{ cwd: executeCwd, sessionManager: { getSessionId: () => sessionId } },
			new AbortController().signal,
		);
		const newOrderPayload = JSON.parse(newOrderStatus.content[0].text);
		assert.equal(
			newOrderPayload.snapshot?.runId,
			"run_execute_signature",
			"execute should read cwd/context from the current Pi tool-call order",
		);
		const oldOrderStatus = await registeredTool.execute(
			"tool-call-old-order",
			{ action: "status", runId: "run_execute_signature" },
			new AbortController().signal,
			undefined,
			{ cwd: executeCwd },
		);
		const oldOrderPayload = JSON.parse(oldOrderStatus.content[0].text);
		assert.equal(
			oldOrderPayload.snapshot?.runId,
			"run_execute_signature",
			"execute should also support the older Pi tool-call order",
		);

		console.log(
			JSON.stringify(
				{
					name: "check-panel",
					status: "completed",
					scenarios: [
						"command completion",
						"usage warning",
						"non-tui guard",
						"empty state",
						"list render",
						"enter detail, i info, o output, esc/← back",
						"wide-character and tab lines never exceed terminal width",
						"run selection",
						"run-list scrolling",
						"show more",
						"manual refresh reloads the open view",
						"tab scope switching",
						"q/escape close",
						"session/cwd/all scope switching",
						"registry-backed active result freshness",
						"deterministic panel clock and model metadata",
						"stale/malformed locators left out of the list",
						"old global locator pruning",
						"raw session id redaction",
						"tool execute argument order compatibility",
					],
				},
				null,
				2,
			),
		);
	} finally {
		if (oldIndexDir === undefined) delete process.env.PI_SUBAGENT_RUN_INDEX_DIR;
		else process.env.PI_SUBAGENT_RUN_INDEX_DIR = oldIndexDir;
		if (oldPanelNow === undefined) delete process.env.PI_SUBAGENT_PANEL_NOW_MS;
		else process.env.PI_SUBAGENT_PANEL_NOW_MS = oldPanelNow;
		if (oldPruneAfter === undefined)
			delete process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS;
		else process.env.PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS = oldPruneAfter;
		await rm(tempRoot, { recursive: true, force: true });
	}
}

await main();
