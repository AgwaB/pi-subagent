#!/usr/bin/env node
// persistence (boolean): validated top-level and per task, exposed in the tool schema, passed as the
// child's --persistence flag (headless/tmux argv); auto picks headless and an explicit inline backend
// is refused (inline children never start extensions). Kept in session config and run.json.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";
import { validateResolveInput } from "../../src/core/validation.ts";
import { buildPiArgv } from "../../src/runners/headless-model.ts";
import { resolveBackend } from "../../src/core/resolver.ts";
import { assertSessionLaunch } from "../../src/sessions/types.ts";
import { beginRunRecord, readRunRecord } from "../../src/artifacts/registry.ts";

// index.ts uses TypeScript syntax Node cannot strip; it is only needed for the tool schema.
const mod = await createJiti(import.meta.url, {
	interopDefault: true,
	moduleCache: false,
}).import(resolve("src/index.ts"));

// Validation: booleans only, top-level and per task; a task's false is kept to override the parent.
const accepted = validateResolveInput({
	task: "t",
	persistence: true,
	tasks: [{ task: "a", persistence: false }, { task: "b" }],
});
assert.equal(accepted.ok, true, JSON.stringify(accepted));
assert.equal(accepted.input.persistence, true);
assert.equal(accepted.input.tasks[0].persistence, false);
assert.equal(accepted.input.tasks[1].persistence, undefined);
for (const [input, pattern] of [
	[{ task: "t", persistence: "yes" }, /persistence must be a boolean/u],
	[{ tasks: [{ task: "t", persistence: 1 }] }, /tasks\[0\]\.persistence must be a boolean/u],
	[{ task: "t", session: { mode: "fork" }, persistence: true }, /does not allow overrides: persistence/u],
]) {
	const result = validateResolveInput(input);
	assert.equal(result.ok, false, JSON.stringify(input));
	assert.match(result.failure.error, pattern);
}

// Tool schema (top level and per task).
let tool;
(mod.default ?? mod)({
	registerCommand() {},
	registerTool(registered) {
		tool = registered;
	},
});
assert.equal(tool.parameters.properties.persistence?.type, "boolean", "tool schema exposes persistence");
assert.equal(tool.parameters.properties.tasks.items.properties.persistence?.type, "boolean");

// Headless and tmux argv: only true adds the flag; it combines with a speed tier.
const argv = (extra = {}) => buildPiArgv({ agent: "w", task: "t", cwd: "/tmp", ...extra });
assert.ok(argv({ persistence: true }).includes("--persistence"));
assert.ok(!argv({ persistence: false }).includes("--persistence"));
assert.ok(!argv().includes("--persistence"));
const both = argv({ persistence: true, speed: "fast" });
assert.ok(both.includes("--persistence") && both.includes("--fast"));
assert.equal(argv({ persistence: true }).at(-1).includes("Task"), true, "the prompt stays last");
// Pi takes the next non-dash argument as the value of a flag it does not know yet: the flag must
// be followed by another flag, or the prompt is swallowed and the child runs nothing.
for (const extra of [{ persistence: true }, { persistence: true, speed: "ultrafast" }, { persistence: true, model: "m", tools: [] }]) {
	const built = argv(extra);
	assert.match(built[built.indexOf("--persistence") + 1], /^-/u, JSON.stringify(extra));
}

// Backend: auto picks headless for persistence; false does not force a child process.
assert.deepEqual(resolveBackend({ task: "t", persistence: true }), { backend: "headless", status: "completed" });
assert.deepEqual(
	resolveBackend({ tasks: [{ task: "a" }, { task: "b", persistence: true }] }),
	{ backend: "headless", status: "completed" },
);
assert.deepEqual(resolveBackend({ task: "t", backend: "tmux", persistence: true }), { backend: "tmux", status: "completed" });
assert.equal(resolveBackend({ task: "t", backend: "inline", persistence: false }).status, "completed");
const refused = resolveBackend({ task: "t", backend: "inline", persistence: true });
assert.equal(refused.status, "failed");
assert.equal(refused.failureKind, "validation");
assert.match(refused.error, /persistence needs an out-of-process child/u);

// Session config: persisted so a resume reuses it; non-booleans are rejected.
const launch = (persistence) => ({
	session: { mode: "fresh", keep: false },
	config: { cwd: "/tmp", agent: "w", profile: "fresh", persistence },
});
assert.doesNotThrow(() => assertSessionLaunch(launch(true)));
assert.throws(() => assertSessionLaunch(launch("yes")), /session config persistence is invalid/u);

// run.json records persistence: true for display; false or omitted records nothing.
const cwd = await mkdtemp(join(tmpdir(), "pisub-persistence-"));
try {
	for (const [runId, persistence, expected] of [["run_p_on", true, true], ["run_p_off", false, undefined], ["run_p_none", undefined, undefined]]) {
		await beginRunRecord({ cwd, runsDir: ".runs", runId, mode: "single", backend: "headless", ...(persistence === undefined ? {} : { persistence }) });
		assert.equal((await readRunRecord({ cwd, runsDir: ".runs", runId }))?.persistence, expected, runId);
	}
} finally {
	await rm(cwd, { recursive: true, force: true });
}

console.log(JSON.stringify({ name: "check-persistence", status: "completed" }, null, 2));
