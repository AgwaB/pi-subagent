#!/usr/bin/env node
// Below-editor activity widget: summary line, ↓ selection from an empty
// editor, Enter opening the panel on the first shown run, and the
// run.json agent name the widget labels runs with.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	moduleCache: false,
});
const widgetModule = await jiti.import(resolve("src/activity-widget.ts"));
const panelModule = await jiti.import(resolve("src/panel.ts"));
const artifacts = await jiti.import(resolve("src/artifacts/index.ts"));
const runRef = await jiti.import(resolve("src/orchestrate/run-ref.ts"));
const extension = await jiti.import(resolve("src/index.ts"));
const focus = await jiti.import(resolve("src/below-editor-focus.ts"));

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";

function stripAnsi(text) {
	return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

const plainTheme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
};

function makeRun(overrides) {
	return {
		key: overrides.runId,
		agent: null,
		status: "running",
		failed: false,
		backend: "headless",
		model: "",
		startedAt: new Date(NOW - 65_000).toISOString(),
		completedAt: null,
		updatedMs: NOW - 1_000,
		attempts: 1,
		failureKind: null,
		...overrides,
	};
}

const NOW = Date.parse("2026-01-01T00:10:00.000Z");

async function widgetUnitChecks() {
	let runs = [
		makeRun({ runId: "run_active", agent: "reviewer", model: "opus" }),
		makeRun({
			runId: "run_done",
			agent: "scout",
			status: "completed",
			completedAt: new Date(NOW - 5_000).toISOString(),
			updatedMs: NOW - 5_000,
		}),
		makeRun({
			runId: "run_old",
			status: "completed",
			completedAt: new Date(NOW - 600_000).toISOString(),
			updatedMs: NOW - 600_000,
		}),
	];
	const widgetCalls = [];
	let inputHandler;
	let factory;
	const host = {
		ui: {
			setWidget(key, content, options) {
				widgetCalls.push({ key, content, options });
				factory = content;
			},
			onTerminalInput(handler) {
				inputHandler = handler;
				return () => {
					inputHandler = undefined;
				};
			},
		},
	};
	const opened = [];
	const openedViews = [];
	const widget = new widgetModule.ActivityWidget(host, {
		load: async () => runs,
		openRun: async (run, options) => {
			opened.push(run.runId);
			openedViews.push(options.detail ? "detail" : "list");
		},
		now: () => NOW,
		timers: false,
	});
	assert.equal(typeof inputHandler, "function", "widget listens to terminal input");

	await widget.refresh();
	assert.equal(widgetCalls.at(-1).key, widgetModule.ACTIVITY_WIDGET_KEY);
	assert.equal(widgetCalls.at(-1).options.placement, "belowEditor");
	const editor = { text: "", getText() { return this.text; }, isShowingAutocomplete: () => false };
	let overlay = false;
	const tui = {
		requestRender() {},
		getFocusedComponent: () => editor,
		hasOverlay: () => overlay,
	};
	const component = factory(tui, plainTheme);
	const view = (width = 100) => stripAnsi(component.render(width).join("\n"));

	const collapsed = view();
	assert.equal(component.render(100).length, 1, "collapsed widget is one line");
	assert.match(collapsed, /1 subagent running/);
	assert.match(collapsed, /1 done/);
	assert.match(collapsed, /^  \S 1 subagent running · 1 done {2}↓ to select$/);

	editor.text = "draft";
	assert.equal(inputHandler(DOWN), undefined, "↓ with editor text stays in the editor");
	editor.text = "";
	overlay = true;
	assert.equal(inputHandler(DOWN), undefined, "↓ under an overlay is not taken");
	overlay = false;
	assert.equal(inputHandler("\u001b[1;1:3B"), undefined, "key release is ignored");
	assert.equal(focus.focusedKey(), undefined);

	assert.deepEqual(inputHandler(DOWN), { consume: true }, "↓ from empty editor selects the line");
	assert.match(view(), /^▸ \S 1 subagent running · 1 done {2}enter to view$/);
	assert.equal(component.render(100).length, 1, "selecting keeps one line");
	assert.deepEqual(inputHandler(DOWN), { consume: true }, "↓ on the only line stays on it");
	assert.equal(focus.focusedKey(), widgetModule.ACTIVITY_WIDGET_KEY);
	assert.deepEqual(inputHandler(ENTER), { consume: true }, "Enter opens the panel");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(opened, ["run_active"], "on the first shown run");
	assert.deepEqual(openedViews, ["list"], "two shown runs open the list");
	assert.equal(focus.focusedKey(), undefined, "the editor has focus after the panel");
	assert.equal(component.render(100).length, 1, "no drawer below the editor");

	inputHandler(DOWN);
	assert.deepEqual(inputHandler(UP), { consume: true }, "↑ from the line returns to the editor");
	assert.equal(focus.focusedKey(), undefined);
	inputHandler(DOWN);
	assert.deepEqual(inputHandler(ESC), { consume: true }, "Esc returns to the editor");
	assert.equal(focus.focusedKey(), undefined);
	inputHandler(DOWN);
	assert.equal(inputHandler("a"), undefined, "typing goes to the editor");
	assert.equal(focus.focusedKey(), undefined);

	inputHandler(DOWN);
	const dialog = {};
	tui.getFocusedComponent = () => dialog;
	assert.equal(inputHandler(DOWN), undefined, "keys pass through once focus leaves the editor");
	assert.equal(focus.focusedKey(), undefined);
	tui.getFocusedComponent = () => editor;

	runs = [];
	await widget.refresh();
	assert.equal(widgetCalls.at(-1).content, undefined, "no runs clears the widget");
	assert.equal(inputHandler(DOWN), undefined, "↓ is untouched without a widget");

	widget.dispose();
	assert.equal(inputHandler, undefined, "dispose unsubscribes input");
}

async function manyRunsAndKeyVariantChecks() {
	const runs = [];
	const opened = [];
	const openedViews = [];
	for (let index = 0; index < 9; index += 1)
		runs.push(
			makeRun({
				runId: `run_many_${index}`,
				agent: `worker-${index}`,
				// Same start second: order must still be stable.
				startedAt: new Date(NOW - 10_000).toISOString(),
			}),
		);
	runs.push(
		makeRun({
			runId: "run_cancelled",
			status: "cancelled",
			failed: true,
			failureKind: "user_cancelled",
			completedAt: new Date(NOW - 2_000).toISOString(),
			updatedMs: NOW - 2_000,
		}),
		makeRun({
			runId: "run_failed",
			status: "failed",
			failed: true,
			completedAt: new Date(NOW - 3_000).toISOString(),
			updatedMs: NOW - 3_000,
		}),
	);
	let factory;
	let inputHandler;
	const widget = new widgetModule.ActivityWidget(
		{
			ui: {
				setWidget(_key, content) {
					factory = content;
				},
				onTerminalInput(handler) {
					inputHandler = handler;
					return () => {};
				},
			},
		},
		{
			load: async () => [...runs].reverse(),
			openRun: async (run, options) => {
				opened.push(run.runId);
				openedViews.push(options.detail ? "detail" : "list");
			},
			now: () => NOW,
			timers: false,
		},
	);
	await widget.refresh();
	const editor = { getText: () => "", isShowingAutocomplete: () => false };
	const component = factory(
		{ requestRender() {}, getFocusedComponent: () => editor, hasOverlay: () => false },
		plainTheme,
	);
	const view = () => stripAnsi(component.render(110).join("\n"));
	assert.match(view(), /9 subagents running · 1 failed · 1 cancelled/, "cancelled is counted apart from failed");

	// Kitty keyboard protocol forms of ↓ / Enter / Esc.
	assert.deepEqual(inputHandler("\u001b[1;1B"), { consume: true }, "kitty ↓ selects the line");
	assert.deepEqual(inputHandler("\u001b[27u"), { consume: true }, "kitty Esc returns to the editor");
	assert.equal(focus.focusedKey(), undefined);
	inputHandler("\u001b[B");
	assert.deepEqual(inputHandler("\u001b[13u"), { consume: true }, "kitty Enter opens the panel");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(opened, ["run_many_0"], "same-start runs keep a stable order; the first opens");
	assert.deepEqual(openedViews, ["list"], "many shown runs open the list");
	widget.dispose();
}

/**
 * A second cooperating widget below this one (agent-workflow's, rank 200) shares the selection
 * through below-editor-focus.ts: ↓ selects this line, ↓ moves to the other line, ↑ comes back,
 * and Enter opens only the selected widget.
 */
async function sharedFocusChecks() {
	const opened = [];
	const openedViews = [];
	let factory;
	let inputHandler;
	const widget = new widgetModule.ActivityWidget(
		{
			ui: {
				setWidget(_key, content) {
					factory = content;
				},
				onTerminalInput(handler) {
					inputHandler = handler;
					return () => {};
				},
			},
		},
		{
			load: async () => [makeRun({ runId: "run_shared", agent: "scout" })],
			openRun: async (run, options) => {
				opened.push(run.runId);
				openedViews.push(options.detail ? "detail" : "list");
			},
			now: () => NOW,
			timers: false,
		},
	);
	await widget.refresh();
	const editor = { getText: () => "", isShowingAutocomplete: () => false };
	const component = factory(
		{ requestRender() {}, getFocusedComponent: () => editor, hasOverlay: () => false },
		plainTheme,
	);
	const view = () => stripAnsi(component.render(100).join("\n"));
	// The other widget: joins with a higher rank; its listener runs after this one.
	let otherRenders = 0;
	focus.joinFocus("other-widget", { rank: 200, requestRender: () => (otherRenders += 1) });
	const press = (data) => {
		const result = inputHandler(data);
		if (result?.consume) return "subagent";
		if (focus.focusedKey() === "other-widget") {
			if (data === DOWN) return "other";
			if (data === UP) {
				focus.moveFocus("other-widget", "up");
				return "other";
			}
			if (data === ENTER) return "other-enter";
		}
		return "editor";
	};
	assert.match(view(), /↓ to select$/, "the top line carries the hint");
	assert.equal(press(DOWN), "subagent");
	assert.equal(focus.focusedKey(), widgetModule.ACTIVITY_WIDGET_KEY);
	assert.equal(press(DOWN), "subagent", "↓ moves the selection to the next widget");
	assert.equal(focus.focusedKey(), "other-widget");
	assert.ok(otherRenders > 0, "the other widget redraws its selection");
	assert.match(view(), /^  \S 1 subagent running$/, "no marker or hint while the other line is selected");
	assert.equal(press(ENTER), "other-enter", "Enter goes to the selected widget");
	assert.deepEqual(opened, []);
	assert.equal(press(UP), "other");
	assert.equal(focus.focusedKey(), widgetModule.ACTIVITY_WIDGET_KEY, "↑ comes back to this line");
	assert.equal(press(ENTER), "subagent");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(opened, ["run_shared"], "Enter on this line opens the panel");
	assert.deepEqual(openedViews, ["detail"], "a single shown run opens its detail");
	focus.leaveFocus("other-widget");
	widget.dispose();
	assert.equal(focus.focusedKey(), undefined);
}

async function registryAndPanelChecks() {
	const tempRoot = await mkdtemp(join(tmpdir(), "pi-subagent-activity-"));
	const oldIndexDir = process.env.PI_SUBAGENT_RUN_INDEX_DIR;
	try {
		const cwd = join(tempRoot, "workspace");
		await mkdir(cwd, { recursive: true });
		process.env.PI_SUBAGENT_RUN_INDEX_DIR = join(tempRoot, "index");
		const sessionId = "session_widget";
		const writeSessionRun = async (runId, agent, parentSessionId = sessionId) => {
			await artifacts.beginRunRecord({
				cwd,
				runId,
				mode: "single",
				backend: "headless",
				parentSessionId,
				...(agent === undefined ? {} : { agent }),
				activeAttemptId: "attempt-1",
				attempts: [
					{
						attemptId: "attempt-1",
						status: "running",
						backend: "headless",
						startedAt: new Date().toISOString(),
					},
				],
			});
			await runRef.writeRunLocator({ cwd, runId, parentSessionId });
		};
		const firstId = artifacts.createRunId(new Date(Date.now() - 2_000));
		const secondId = artifacts.createRunId(new Date(Date.now() - 1_000));
		await writeSessionRun(firstId, "reviewer");
		await writeSessionRun(secondId, "scout");
		await writeSessionRun(artifacts.createRunId(), undefined, "someone_else");
		await writeSessionRun(
			artifacts.createRunId(new Date(Date.now() - 3 * 86_400_000)),
			"ancient",
		);

		// A resumed session finds its recent runs in the index.
		const seeded = panelModule.createSessionActivityLoader(sessionId);
		await seeded.seed(Date.now() - 86_400_000);
		const loaded = await seeded.load();
		assert.deepEqual(
			loaded.map((run) => [run.runId, run.agent]).sort(),
			[
				[firstId, "reviewer"],
				[secondId, "scout"],
			].sort(),
			"seed finds this session's recent runs with their agent names",
		);

		// New runs are followed from the locator write, not an index scan.
		const live = panelModule.createSessionActivityLoader(sessionId);
		assert.deepEqual(await live.load(), [], "nothing tracked yet");
		const unsubscribe = runRef.onRunLocatorWritten((locator) => live.track(locator));
		await writeSessionRun("run_custom_id", "tracked");
		await writeSessionRun("run_foreign", "foreign", "someone_else");
		unsubscribe();
		assert.deepEqual(
			(await live.load()).map((run) => [run.runId, run.agent]),
			[["run_custom_id", "tracked"]],
			"locator writes for this session are tracked",
		);

		// Runs another process starts (no in-process locator event) are found by
		// throttled discovery and by run id from the index watcher.
		const external = panelModule.createSessionActivityLoader(sessionId);
		const startedAt = Date.now();
		await external.seed(startedAt - 1_000);
		const seededIds = (await external.load()).map((run) => run.runId);
		const lateId = artifacts.createRunId(new Date(startedAt + 1_000));
		await writeSessionRun(lateId, "dispatched");
		await external.discover(startedAt + 1_000);
		assert.ok(
			!(await external.load()).some((run) => run.runId === lateId),
			"discovery is throttled right after a seed",
		);
		await external.discover(startedAt + 10_000);
		assert.ok(
			(await external.load()).some((run) => run.runId === lateId && run.agent === "dispatched"),
			"discovery finds a run started outside this process",
		);
		assert.ok(seededIds.every((id) => id !== lateId));
		const watched = panelModule.createSessionActivityLoader(sessionId);
		const watchedId = artifacts.createRunId();
		await writeSessionRun(watchedId, "watched");
		assert.equal(await watched.trackRunId(watchedId), true, "a run id from the watcher is followed");
		assert.equal(await watched.trackRunId(watchedId), false, "an already followed run is not reported again");
		assert.equal(await watched.trackRunId("run_foreign"), false, "another session's run is ignored");
		assert.equal(await watched.trackRunId("run_missing"), false, "a missing locator is ignored");
		assert.ok((await watched.load()).some((run) => run.runId === watchedId));

		// The index watcher reports run ids written by any writer.
		const seen = [];
		const stop = runRef.watchRunLocators((runId) => seen.push(runId));
		const announcedId = artifacts.createRunId();
		await writeSessionRun(announcedId, "announced");
		const watchDeadline = Date.now() + 2_000;
		while (!seen.includes(announcedId) && Date.now() < watchDeadline)
			await new Promise((resolve) => setTimeout(resolve, 25));
		stop();
		assert.ok(seen.includes(announcedId), "the index watcher reports a new locator");

		const second = loaded.find((run) => run.runId === secondId);
		let component;
		await panelModule.showSubagentPanel(
			{
				cwd,
				mode: "tui",
				hasUI: true,
				sessionManager: { getSessionId: () => sessionId },
				ui: {
					notify() {},
					async custom(factory) {
						component = await factory({ requestRender() {} }, plainTheme, {}, () => {});
					},
				},
			},
			{ runKey: second.key },
		);
		const deadline = Date.now() + 2_000;
		const selectedRow = (value) =>
			value.split("\n").find((line) => line.startsWith("▸ ")) ?? "";
		let text = "";
		while (Date.now() < deadline) {
			text = stripAnsi(component.render(140).join("\n"));
			if (selectedRow(text).includes("scout")) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.match(selectedRow(text), /scout/, "panel opens the list with the chosen run selected");
		component.handleInput("\r");
		component.handleInput("i");
		assert.match(
			stripAnsi(component.render(140).join("\n")),
			/^‹ scout · info$/m,
			"enter on the chosen run reaches its detail",
		);
		component.dispose();

		// One shown run: the widget's Enter opens its detail directly.
		await panelModule.showSubagentPanel(
			{
				cwd,
				mode: "tui",
				hasUI: true,
				sessionManager: { getSessionId: () => sessionId },
				ui: {
					notify() {},
					async custom(factory) {
						component = await factory({ requestRender() {} }, plainTheme, {}, () => {});
					},
				},
			},
			{ runKey: second.key, view: "detail" },
		);
		const detailDeadline = Date.now() + 2_000;
		while (Date.now() < detailDeadline) {
			text = stripAnsi(component.render(140).join("\n"));
			if (/^‹ scout\s+● running/m.test(text)) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		component.dispose();
		assert.match(text, /^‹ scout\s+● running/m, "the panel opens on the run's detail");
	} finally {
		if (oldIndexDir === undefined) delete process.env.PI_SUBAGENT_RUN_INDEX_DIR;
		else process.env.PI_SUBAGENT_RUN_INDEX_DIR = oldIndexDir;
		await rm(tempRoot, { recursive: true, force: true });
	}
}

async function toggleChecks() {
	const tempRoot = await mkdtemp(join(tmpdir(), "pi-subagent-toggle-"));
	const oldPrefs = process.env.PI_SUBAGENT_PREFERENCES_PATH;
	const prefsPath = join(tempRoot, "prefs", "pi-subagent.json");
	process.env.PI_SUBAGENT_PREFERENCES_PATH = prefsPath;
	try {
		const cwd = join(tempRoot, "workspace");
		await mkdir(cwd, { recursive: true });
		const sessionId = "session_toggle";
		const runId = artifacts.createRunId();
		await artifacts.beginRunRecord({
			cwd,
			runId,
			mode: "single",
			backend: "headless",
			parentSessionId: sessionId,
			agent: "toggled",
			activeAttemptId: "attempt-1",
			attempts: [
				{
					attemptId: "attempt-1",
					status: "running",
					backend: "headless",
					startedAt: new Date().toISOString(),
				},
			],
		});
		await runRef.writeRunLocator({ cwd, runId, parentSessionId: sessionId });

		const boot = () => {
			const events = new Map();
			let command;
			const register = extension.default ?? extension;
			register({
				registerTool() {},
				registerCommand(_name, definition) {
					command = definition;
				},
				on(name, handler) {
					events.set(name, handler);
				},
			});
			const widgetCalls = [];
			const notes = [];
			let listening = 0;
			const ctx = {
				cwd,
				mode: "tui",
				hasUI: true,
				sessionManager: { getSessionId: () => sessionId },
				ui: {
					setWidget(key, content) {
						widgetCalls.push(content === undefined ? "clear" : "set");
					},
					onTerminalInput() {
						listening += 1;
						return () => {
							listening -= 1;
						};
					},
					notify(message, level) {
						notes.push({ message, level });
					},
				},
			};
			events.get("session_start")({}, ctx);
			return { command, ctx, widgetCalls, notes, listening: () => listening, events };
		};
		const waitFor = async (predicate, label) => {
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				if (predicate()) return;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			throw new Error(`Timed out waiting for ${label}`);
		};

		const first = boot();
		await waitFor(() => first.widgetCalls.includes("set"), "widget shown by default");
		assert.equal(first.listening(), 1);
		assert.ok(
			first.command.getArgumentCompletions("wi")?.some((item) => item.value === "widget"),
			"widget subcommand completes",
		);

		await first.command.handler("widget off", first.ctx);
		assert.equal(first.widgetCalls.at(-1), "clear", "off clears the widget now");
		assert.equal(first.listening(), 0, "off stops listening to keys");
		assert.deepEqual(JSON.parse(await readFile(prefsPath, "utf8")), { widget: false });
		assert.match(first.notes.at(-1).message, /widget off/);

		await first.command.handler("widget on", first.ctx);
		await waitFor(() => first.widgetCalls.at(-1) === "set", "on shows the widget again");
		assert.equal(first.listening(), 1);

		await first.command.handler("widget", first.ctx);
		assert.equal(first.widgetCalls.at(-1), "clear", "bare widget toggles");
		await first.command.handler("widget maybe", first.ctx);
		assert.match(first.notes.at(-1).message, /Usage: \/subagent widget/);
		first.events.get("session_shutdown")();

		// The choice survives a restart.
		const second = boot();
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(second.widgetCalls, [], "a remembered off shows nothing");
		assert.equal(second.listening(), 0);
		await second.command.handler("widget on", second.ctx);
		await waitFor(() => second.widgetCalls.includes("set"), "on after restart");
		second.events.get("session_shutdown")();
	} finally {
		if (oldPrefs === undefined) delete process.env.PI_SUBAGENT_PREFERENCES_PATH;
		else process.env.PI_SUBAGENT_PREFERENCES_PATH = oldPrefs;
		await rm(tempRoot, { recursive: true, force: true });
	}
}

function registrationChecks() {
	const register = extension.default ?? extension;
	const events = new Map();
	register({
		registerTool() {},
		registerCommand() {},
		on(name, handler) {
			events.set(name, handler);
		},
	});
	for (const name of [
		"session_start",
		"session_shutdown",
		"tool_execution_start",
		"tool_execution_end",
	])
		assert.equal(typeof events.get(name), "function", `${name} handler registered`);
	// Non-interactive sessions never install a widget or input listener.
	let touched = false;
	events.get("session_start")(
		{},
		{
			mode: "json",
			hasUI: false,
			cwd: process.cwd(),
			ui: {
				setWidget() {
					touched = true;
				},
				onTerminalInput() {
					touched = true;
					return () => {};
				},
			},
		},
	);
	assert.equal(touched, false, "no widget outside the TUI");
	events.get("session_shutdown")();
}

await widgetUnitChecks();
await manyRunsAndKeyVariantChecks();
await sharedFocusChecks();
await registryAndPanelChecks();
registrationChecks();
await toggleChecks();
console.log(
	JSON.stringify(
		{
			name: "check-activity-widget",
			status: "passed",
			covered: [
				"collapsed summary line",
				"↓ only from an empty focused editor; ↓ selects, Enter opens the panel",
				"Esc / ↑ / type-through return to the editor",
				"many runs: stable order",
				"cancelled counted apart from failed",
				"kitty keyboard ↓ / Enter / Esc",
				"↓/↑ between cooperating widget lines, Enter only on the selected one",
				"Enter opens the list, or the detail when one run is shown",
				"run.json agent name in the session loader",
				"non-TUI sessions install nothing",
				"/subagent widget on/off/toggle, remembered across restarts",
			],
		},
		null,
		2,
	),
);
