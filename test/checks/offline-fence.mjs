#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkOfflineSdkFence } from "../support/offline-sdk-fence.mjs";

assert.equal(process.env.PI_SUBAGENT_OFFLINE_CHECK, "1");
assert.equal(await checkOfflineSdkFence("check-offline-fence"), true);
const cli = spawnSync(join(process.env.PI_SUBAGENT_OFFLINE_BIN, "pi"), ["--version"], { encoding: "utf8" });
assert.notEqual(cli.status, 0);
assert.match(cli.stderr, /offline check refuses real pi execution/);
const env = { ...process.env, PI_SUBAGENT_OFFLINE_CHECK: "0" };
delete env.PI_SUBAGENT_ALLOW_LOCAL_SDK_CHECK;
const child = spawnSync(process.execPath, ["--import", "./test/support/isolate-run-index.mjs", "--input-type=module", "-e", "console.log(process.env.PI_SUBAGENT_OFFLINE_CHECK)"], { env, encoding: "utf8" });
assert.equal(child.status, 0, child.stderr);
assert.equal(child.stdout.trim(), "1", "the preload sets its fence even without the aggregate script");

const { scripts } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
for (const [name, script] of Object.entries(scripts)) {
	if (!name.startsWith("check:")) continue;
	if (name === "check:sdk-local" || name.startsWith("check:model:")) {
		assert.match(script, /PI_SUBAGENT_ALLOW_LOCAL_SDK_CHECK=1/);
		continue;
	}
	assert.doesNotMatch(script, /PI_SUBAGENT_ALLOW_LOCAL_SDK_CHECK=1/, name);
	if (/node .*\.\/(?:test\/checks|test\/integration)\//.test(script))
		assert.match(script, /--import \.\/test\/support\/isolate-run-index\.mjs/, name);
}
assert.match(scripts["check:all"], /check:static && npm run check:sdk-local && npm run check:integration/);
for (const check of ["session-final-round", "session-round-two", "session-input", "offline-fence", "inline-host-resolution"])
	assert.ok(scripts["check:static:offline"].includes(`npm run check:${check}`), check);
const release = await readFile(new URL("../../scripts/release-check.mjs", import.meta.url), "utf8");
assert.match(release, /run\("npm", \["run", "check:static"\]\);\s*run\("npm", \["run", "check:sdk-local"\]\);/);
console.log(JSON.stringify({ name: "check-offline-fence", status: "completed", cli: "refused", default: "fenced", sdkReleaseGate: "required" }));
