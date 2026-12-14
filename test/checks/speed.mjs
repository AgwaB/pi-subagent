#!/usr/bin/env node
// speed ("fast" | "ultrafast"): validated top-level and per task, exposed in the tool schema,
// passed as the child's --fast / --ultrafast flag (headless/tmux argv); auto picks headless and an
// explicit inline backend is refused (inline children never start extensions, so it would not apply).
import assert from "node:assert/strict";
import { validateResolveInput } from "../../src/core/validation.ts";
import { buildPiArgv } from "../../src/runners/headless-model.ts";
import { resolveBackend } from "../../src/core/resolver.ts";
import { resolve } from "node:path";
import { createJiti } from "jiti";

// index.ts uses TypeScript syntax Node cannot strip; it is only needed for the tool schema.
const mod = await createJiti(import.meta.url, {
	interopDefault: true,
	moduleCache: false,
}).import(resolve("src/index.ts"));

// Validation.
const accepted = validateResolveInput({
	task: "t",
	speed: "fast",
	tasks: [
		{ task: "a", speed: "ultrafast" },
		{ task: "b" },
	],
});
assert.equal(accepted.ok, true, JSON.stringify(accepted));
assert.equal(accepted.input.speed, "fast");
assert.equal(accepted.input.tasks[0].speed, "ultrafast");
assert.equal(accepted.input.tasks[1].speed, undefined);
for (const [input, pattern] of [
	[{ task: "t", speed: "priority" }, /unsupported speed "priority"; supported speeds are/u],
	[{ tasks: [{ task: "t", speed: true }] }, /unsupported tasks\[0\]\.speed true/u],
]) {
	const result = validateResolveInput(input);
	assert.equal(result.ok, false);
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
const speedSchema = tool.parameters.properties.speed;
assert.ok(speedSchema, "tool schema exposes speed");
assert.deepEqual(
	speedSchema.anyOf.map((entry) => entry.const),
	["fast", "ultrafast"],
);
assert.ok(tool.parameters.properties.tasks.items.properties.speed);

// Headless and tmux argv.
const argv = (speed) =>
	buildPiArgv({ agent: "w", task: "t", cwd: "/tmp", ...(speed ? { speed } : {}) });
assert.ok(argv("ultrafast").includes("--ultrafast"));
assert.ok(argv("fast").includes("--fast"));
assert.ok(!argv().some((arg) => arg === "--fast" || arg === "--ultrafast"));
assert.equal(argv("fast").at(-1).includes("Task"), true, "the prompt stays last");
// Regression: Pi takes the next non-dash argument as the value of a flag it does not know yet,
// so the speed flag must be followed by another flag, never by the prompt (0.9.0 lost the task).
for (const speed of ["fast", "ultrafast"]) {
	const built = argv(speed);
	assert.match(built[built.indexOf(`--${speed}`) + 1], /^-/u, `--${speed} is followed by a flag`);
}

// Backend: inline children never get session_start, so extensions cannot act on the flag.
// auto picks headless when a speed is set; an explicit inline request is refused.
assert.deepEqual(resolveBackend({ task: "t" }), { backend: "inline", status: "completed" });
assert.deepEqual(resolveBackend({ task: "t", session: { keep: false } }), { backend: "inline", status: "completed" });
assert.deepEqual(resolveBackend({ task: "t", speed: "fast" }), {
	backend: "headless",
	status: "completed",
});
assert.deepEqual(
	resolveBackend({ tasks: [{ task: "a" }, { task: "b", speed: "ultrafast" }] }),
	{ backend: "headless", status: "completed" },
);
assert.deepEqual(resolveBackend({ task: "t", backend: "tmux", speed: "fast" }), {
	backend: "tmux",
	status: "completed",
});
const refused = resolveBackend({ task: "t", backend: "inline", speed: "ultrafast" });
assert.equal(refused.status, "failed");
assert.equal(refused.failureKind, "validation");
assert.match(refused.error, /speed "ultrafast" needs an out-of-process child/u);

console.log(JSON.stringify({ name: "check-speed", status: "completed" }, null, 2));
