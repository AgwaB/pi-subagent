import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildPiArgv } from "../../src/runners/headless-model.ts";

// Parse only: never start Pi or contact a provider. Resolve the repository's dev dependency.
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { parseArgs } = await import(pathToFileURL(join(piDist, "cli/args.js")).href);
const directory = join(process.env.PI_SUBAGENT_SESSION_ROOT, "argv-parent", "run_argv");
const config = { cwd: process.cwd(), agent: "worker", profile: "fresh" };
const modes = [
	{ name: "fresh", sessionLaunch: { session: { mode: "fresh", keep: true, id: "run_argv", directory }, config } },
	{ name: "keep:false", session: { keep: false } },
	{ name: "resume", sessionLaunch: { session: { mode: "resume", keep: true, id: "run_argv", directory, file: join(directory, "session.jsonl") }, config } },
	{ name: "fork", sessionLaunch: { session: { mode: "fork", keep: true, id: "run_argv", directory, forkedFrom: "/parent.jsonl", forkSnapshot: join(directory, "fork-parent.jsonl") }, config: { ...config, profile: "fork", forkParentSessionId: "parent" } } },
	{ name: "legacy", sessionId: "legacy" },
];
let cases = 0;
for (const mode of modes) {
	for (const task of ["- handle empty input\n- add a test", "--also handle errors", "@src/parser.ts also inspect", "plain follow-up"]) {
		for (const systemPrompt of [undefined, "Explicit role"]) {
			const argv = buildPiArgv({ agent: "worker", ...mode, task, systemPrompt });
			assert.equal(/^[-@]/u.test(argv.at(-1)), false);
			const parsed = parseArgs(argv.slice(1));
			assert.equal(parsed.messages.length, 1, mode.name);
			assert.deepEqual(parsed.fileArgs, [], mode.name);
			assert.equal(parsed.unknownFlags.size, 0, mode.name);
			assert.deepEqual(parsed.diagnostics, [], mode.name);
			assert.ok(parsed.messages[0].endsWith(task));
			if (mode.name === "resume") assert.equal(parsed.messages[0], `Follow-up instruction:\n${task}`);
			cases += 1;
		}
	}
}
console.log(JSON.stringify({ name: "check-session-argv", status: "completed", cases, parser: "@earendil-works/pi-coding-agent/dist/cli/args.js" }));
