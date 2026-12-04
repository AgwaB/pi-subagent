import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInlineModel } from "../../src/runners/inline.ts";

/** Individual SDK checks prove refusal; only check:sdk-local enables SDK execution. */
export async function checkOfflineSdkFence(name) {
	if (process.env.PI_SUBAGENT_OFFLINE_CHECK !== "1") return false;
	const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-sdk-fence-"));
	try {
		const result = await runInlineModel({ cwd, agent: "worker", task: "must not reach a provider" });
		assert.equal(result.status, "failed");
		const stderr = result.artifacts.find((artifact) => artifact.type === "stderr");
		assert.ok(stderr);
		assert.match(await readFile(resolve(cwd, stderr.path), "utf8"), /offline check refuses the real inline Pi SDK/);
		console.log(JSON.stringify({ name, status: "completed", coverage: "offline-fence; installed SDK coverage requires check:sdk-local" }));
	} finally { await rm(cwd, { recursive: true, force: true }); }
	return true;
}
