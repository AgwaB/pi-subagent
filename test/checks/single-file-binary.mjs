#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolveBackend } from "../../src/core/resolver.ts";
import { writePreferences } from "../../src/preferences.ts";
import {
	BUN_BE_BUN_ENV,
	isBunCompiledHost,
	piChildEnv,
	processGateEnvironment,
	scriptRuntimeEnv,
	setBunCompiledHostForTests,
} from "../../src/shell-environment.ts";
import {
	importPiSdk,
	importPiSdkFrom,
	setInlineSdkModuleImporterForTests,
} from "../../src/runners/inline.ts";
import { workerScript } from "../../src/runners/tmux.ts";

// --- Host detection ---------------------------------------------------------

setBunCompiledHostForTests(undefined);
assert.equal(
	isBunCompiledHost("/usr/local/bin/pi", "1.4.4"),
	true,
	"a Bun-embedded binary named pi is a compiled host",
);
assert.equal(
	isBunCompiledHost("/opt/tools/pi.exe", "1.4.4"),
	true,
	"a Bun-embedded pi.exe is a compiled host",
);
assert.equal(
	isBunCompiledHost("/usr/local/bin/bun", "1.4.4"),
	false,
	"a plain bun runner is not a compiled host",
);
assert.equal(
	isBunCompiledHost("/usr/local/bin/bun.exe", "1.4.4"),
	false,
	"a plain bun.exe runner is not a compiled host",
);
assert.equal(
	isBunCompiledHost("/usr/local/bin/pi", undefined),
	false,
	"Node (no Bun version) is never a compiled host",
);
assert.equal(
	isBunCompiledHost("/usr/bin/node", undefined),
	false,
	"node is never a compiled host",
);

// --- Environment ------------------------------------------------------------

setBunCompiledHostForTests(true);
assert.equal(
	processGateEnvironment({})[BUN_BE_BUN_ENV],
	"1",
	"the process gate runs scripts as Bun on a compiled host",
);
assert.equal(
	scriptRuntimeEnv({ [BUN_BE_BUN_ENV]: undefined })[BUN_BE_BUN_ENV],
	"1",
	"helper scripts get the Bun marker on a compiled host",
);
assert.deepEqual(
	piChildEnv({ [BUN_BE_BUN_ENV]: "1", KEEP: "yes" }),
	{ KEEP: "yes" },
	"a child Pi never inherits the Bun marker",
);
assert.equal(
	processGateEnvironment({ PATH: "/custom" }).PATH,
	"/usr/bin:/bin",
	"the gate still pins PATH",
);

setBunCompiledHostForTests(false);
assert.equal(
	processGateEnvironment({})[BUN_BE_BUN_ENV],
	undefined,
	"no Bun marker on a Node host",
);
assert.equal(
	scriptRuntimeEnv({ A: "1" })[BUN_BE_BUN_ENV],
	undefined,
	"no Bun marker for helper scripts on a Node host",
);
assert.equal(
	piChildEnv({ [BUN_BE_BUN_ENV]: "1" })[BUN_BE_BUN_ENV],
	undefined,
	"the marker is stripped even when the parent env carries it",
);

// --- Backend resolution -----------------------------------------------------

const preferencesPath = process.env.PI_SUBAGENT_PREFERENCES_PATH;
const preferencesBefore = await readFile(preferencesPath).catch(() => undefined);
try {
	for (const defaultBackend of ["tmux", "headless", "inline"]) {
		writePreferences({ widget: false, defaultBackend });

		setBunCompiledHostForTests(false);
		assert.equal(
			resolveBackend({ task: "inspect" }).backend,
			defaultBackend,
			`Node async auto keeps the ${defaultBackend} preference`,
		);
		assert.equal(
			resolveBackend({ async: true, task: "inspect" }).backend,
			defaultBackend,
			`Node async auto keeps the ${defaultBackend} preference`,
		);
		assert.equal(
			resolveBackend({ backend: "inline", async: true, task: "inspect" }).status,
			"completed",
			"Node still allows explicit inline async",
		);

		setBunCompiledHostForTests(true);
		// Sync auto behaviour is unchanged on the single-file binary.
		assert.equal(
			resolveBackend({ task: "inspect" }).backend,
			defaultBackend,
			`compiled-host sync auto keeps the ${defaultBackend} preference`,
		);
		// Only an inline fallback is replaced; an out-of-process preference is kept.
		const compiledAsyncBackend = defaultBackend === "inline" ? "headless" : defaultBackend;
		for (const asyncInput of [
			{ async: true },
			{ onComplete: "notify" },
			{ onComplete: "detach" },
		]) {
			assert.equal(
				resolveBackend({ task: "inspect", ...asyncInput }).backend,
				compiledAsyncBackend,
				`compiled-host async ${JSON.stringify(asyncInput)} with defaultBackend ${defaultBackend} routes to ${compiledAsyncBackend}`,
			);
		}
		assert.equal(
			resolveBackend({ async: true, tasks: [{ task: "one" }, { task: "two" }] }).backend,
			compiledAsyncBackend,
			`compiled-host parallel async with defaultBackend ${defaultBackend} routes to ${compiledAsyncBackend}`,
		);
		assert.equal(
			resolveBackend({ backend: "headless", async: true, task: "inspect" }).backend,
			"headless",
			"explicit headless async is kept",
		);
		assert.equal(
			resolveBackend({ backend: "tmux", async: true, task: "inspect" }).backend,
			"tmux",
			"explicit tmux async is kept",
		);

		const inlineAsync = resolveBackend({
			backend: "inline",
			async: true,
			task: "inspect",
		});
		assert.equal(inlineAsync.status, "failed");
		assert.equal(inlineAsync.failureKind, "validation");
		assert.match(inlineAsync.error ?? "", /single-file pi binary/u);
		const inlineNotify = resolveBackend({
			backend: "inline",
			onComplete: "notify",
			task: "inspect",
		});
		assert.equal(inlineNotify.status, "failed");
		assert.match(inlineNotify.error ?? "", /single-file pi binary/u);
	}
} finally {
	if (preferencesBefore === undefined) await rm(preferencesPath, { force: true });
	else await writeFile(preferencesPath, preferencesBefore);
	setBunCompiledHostForTests(undefined);
}

// --- Tmux worker ------------------------------------------------------------

const generatedWorker = workerScript(
	["pi", "--print", "task"],
	"/tmp",
	"/tmp/events.jsonl",
	"/tmp/stderr.log",
	"/tmp/meta.json",
);
assert.match(
	generatedWorker,
	/delete env\.BUN_BE_BUN;/u,
	"the tmux worker strips the Bun marker before launching Pi",
);
assert.match(
	generatedWorker,
	/delete env\.TMUX;/u,
	"the tmux worker still strips TMUX",
);

// --- Inline SDK import ------------------------------------------------------

function fakeSdkModule() {
	class ModelRegistry {}
	ModelRegistry.create = () => ({});
	function SessionManager() {}
	SessionManager.inMemory = () => ({});
	return {
		ModelRegistry,
		SessionManager,
		DefaultResourceLoader: class {},
		getAgentDir: () => "/tmp",
		createAgentSession: async () => ({}),
		AuthStorage: { create: () => ({}) },
	};
}

{
	const sdk = fakeSdkModule();
	const imported = await importPiSdkFrom(
		async () => sdk,
		() => {
			throw new Error("package.json is not exported");
		},
	);
	assert.equal(imported.module, sdk, "the imported module is used directly");
	assert.equal(
		imported.source,
		"embedded",
		"a missing package.json falls back to the embedded source",
	);
}

{
	const sdk = fakeSdkModule();
	const imported = await importPiSdkFrom(async () => sdk, () => "/sdk/root");
	assert.equal(imported.source, "/sdk/root");
}

setBunCompiledHostForTests(true);
setInlineSdkModuleImporterForTests(async () => {
	throw new Error("Cannot find module '@earendil-works/pi-coding-agent'");
});
try {
	await assert.rejects(
		importPiSdk(),
		/single-file pi binary: the inline Pi SDK is unavailable/u,
		"a compiled host without an importable SDK explains the headless alternative",
	);
} finally {
	setInlineSdkModuleImporterForTests(undefined);
	setBunCompiledHostForTests(undefined);
}

console.log(
	JSON.stringify(
		{ name: "check-single-file-binary", status: "completed" },
		null,
		2,
	),
);
