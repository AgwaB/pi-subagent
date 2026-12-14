import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { validateResolveInput } from "../../src/core/validation.ts";
import { resolveBackend } from "../../src/core/resolver.ts";
import { assertSessionLaunch } from "../../src/sessions/types.ts";
import { assertDurableWorkerPayloadShape, resolveDurableWorkerPayload } from "../../src/durable-worker-payload.ts";
import { runSubagent, SubagentValidationError } from "../../src/api.ts";

const invalid = [
	[{ session: null }, /must be an object/],
	[{ session: [] }, /must be an object/],
	[{ session: { mode: "other" } }, /mode/],
	[{ session: { keep: 1 } }, /boolean/],
	[{ session: { mode: "resume" } }, /runId is required/],
	[{ session: { mode: "resume", runId: "../escape" } }, /letters/],
	[{ session: { mode: "resume", runId: ".." } }, /safe run id/],
	[{ session: { runId: "run_known" } }, /only supported for resume/],
	[{ session: { mode: "fork", keep: false } }, /fresh sessions/],
	[{ session: { mode: "resume", runId: "run_known", keep: false } }, /fresh sessions/],
	[{ session: { from: "batch/task" } }, /unsupported/],
	[{ session: {}, tasks: [{ task: "inspect" }] }, /tasks\[i\].session/],
	[{ backend: "inline", session: { mode: "fork" } }, /inline/],
	[{ backend: "inline", session: { keep: true } }, /inline/],
	[{ backend: "inline", tasks: [{ task: "inspect", session: { keep: true } }] }, /inline/],
	[{ backend: "inline", tasks: [{ task: "inspect", session: { mode: "resume", runId: "run_known" } }] }, /inline/],
	[{ backend: "inline", session: { mode: "resume", runId: "run_known" } }, /inline/],
	[{ worktree: true, session: { mode: "fork" } }, /worktree/],
	[{ workspace: "worktree", session: { mode: "resume", runId: "run_known" } }, /worktree/],
	[{ session: {}, sessionId: "legacy" }, /cannot be combined/],
	[{ tasks: [{ task: "inspect", session: { mode: "fork" }, thinkingLevel: "high" }] }, /thinking/],
	[{ model: "fake/model", tasks: [{ task: "inspect", session: { mode: "fork" } }] }, /model/],
];
for (const key of ["agent", "model", "thinking", "tools", "systemPrompt", "skills", "extensions", "noExtensions", "speed", "persistence", "toolResultBudget"]) {
	const values = { agent: "worker", model: "fake/model", thinking: "low", tools: [], systemPrompt: "role", skills: [], extensions: [], noExtensions: false, speed: "fast", persistence: true, toolResultBudget: { maxTotalChars: 1 } };
	invalid.push([{ session: { mode: "fork" }, [key]: values[key] }, new RegExp(key)]);
}
for (const [input, pattern] of invalid) {
	const result = validateResolveInput(input);
	assert.equal(result.ok, false, JSON.stringify(input));
	assert.match(result.failure.error, pattern);
}
for (const session of [{}, { mode: "fresh" }, { keep: false }, { mode: "resume", runId: "run_known" }, { mode: "fork" }]) {
	assert.equal(validateResolveInput({ session }).ok, true);
	assert.equal(validateResolveInput({ tasks: [{ task: "inspect", session }] }).ok, true);
}
assert.equal(resolveBackend({ task: "inspect" }).backend, "inline");
assert.equal(resolveBackend({ task: "inspect", session: { keep: false } }).backend, "inline");
assert.equal(resolveBackend({ backend: "inline", task: "inspect" }).backend, "inline");
await assert.rejects(() => runSubagent({ task: "inspect", session: { mode: "resume" } }), (error) => error instanceof SubagentValidationError && /runId/.test(error.message));

// Serialized launches are guarded both at payload shape validation and at resolution.
const config = { cwd: process.cwd(), agent: "worker", profile: "fresh" };
const payload = { cwd: process.cwd(), backend: "headless", runId: "run_guard", attemptId: "a", startedAt: new Date().toISOString(), input: { task: "inspect" } };
for (const sessionLaunch of [
	{ session: { mode: "fresh", keep: false, directory: "/unexpected-write-grant" }, config },
	{ session: { mode: "fresh", keep: true }, config },
	{ session: { mode: "fresh", keep: false }, config: { ...config, tools: [5] } },
	{ session: { mode: "fresh", keep: false }, config: { ...config, sandbox: "yes" } },
]) {
	assert.throws(() => assertSessionLaunch(sessionLaunch));
	assert.throws(() => assertDurableWorkerPayloadShape({ ...payload, sessionLaunch }));
	await assert.rejects(() => resolveDurableWorkerPayload({ ...payload, sessionLaunch }, "/unused/worker.json"));
}
assert.doesNotThrow(() => assertSessionLaunch({ session: { mode: "fresh", keep: false }, config }));
assert.doesNotThrow(() => assertDurableWorkerPayloadShape({ ...payload, sessionLaunch: { session: { mode: "fresh", keep: false }, config } }));

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const mod = await jiti.import("../../src/index.ts");
let tool;
(mod.default ?? mod)({ registerCommand() {}, registerTool(value) { tool = value; } });
assert.ok(tool.parameters.properties.session);
assert.ok(tool.parameters.properties.tasks.items.properties.session);
assert.equal(tool.parameters.properties.session.additionalProperties, false);
for (const schema of [tool.parameters.properties.session, tool.parameters.properties.tasks.items.properties.session]) {
	assert.equal(Object.hasOwn(schema.properties.keep, "default"), false);
	assert.match(schema.properties.keep.description, /Omitted = kept when the run is out-of-process/);
}
assert.match(tool.parameters.properties.session.description, /ordinary inline runs are not kept/);
assert.match(tool.parameters.properties.session.description, /keep:true requires retention \(auto selects headless\)/);
assert.match(tool.parameters.properties.session.description, /prompt-cache sharing is best effort \(confirmed for Anthropic only\)/);
assert.match(tool.parameters.properties.session.description, /omit cwd to resume in the source run cwd \(a different explicit cwd is refused\)/);
for (const session of [{ mode: "resume" }, { mode: "fork", keep: false }]) {
	const result = await tool.execute("session-invalid", { task: "inspect", session }, undefined, undefined, { cwd: process.cwd() });
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /validation/);
}
const hidden = await tool.execute("hidden-session-id", { task: "inspect", sessionId: "invented" }, undefined, undefined, { cwd: process.cwd() });
assert.equal(hidden.isError, true);
assert.match(hidden.content[0].text, /unsupported subagent option/);
console.log(JSON.stringify({ name: "check-session-input", status: "completed", invalidCases: invalid.length }));
