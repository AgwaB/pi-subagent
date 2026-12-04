// Preloaded by the check scripts (`node --import`): point the global run
// index at a per-process temp directory so checks never write run locators
// into the user's real index (~/.pi/agent/subagent-runs). Without this,
// every check run left locators pointing at deleted temp workspaces. A check
// or caller that already chose an index directory keeps it; child processes
// inherit the environment.
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// Individual checks are offline too. Only the explicit SDK-local/model suites opt out.
process.env.PI_SUBAGENT_OFFLINE_CHECK = process.env.PI_SUBAGENT_ALLOW_LOCAL_SDK_CHECK === "1" ? "0" : "1";

if (process.env.PI_SUBAGENT_OFFLINE_CHECK === "1" && !process.env.PI_SUBAGENT_OFFLINE_BIN) {
	const bin = mkdtempSync(join(tmpdir(), "pi-subagent-check-bin-"));
	const fixture = fileURLToPath(new URL("../fixtures/refuse-pi.mjs", import.meta.url));
	copyFileSync(fixture, join(bin, "pi"));
	chmodSync(join(bin, "pi"), 0o700);
	process.env.PI_SUBAGENT_OFFLINE_BIN = bin;
	process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
	process.on("exit", () => rmSync(bin, { recursive: true, force: true }));
}

if (!process.env.PI_SUBAGENT_RUN_INDEX_DIR) {
	const indexDir = mkdtempSync(join(tmpdir(), "pi-subagent-check-index-"));
	process.env.PI_SUBAGENT_RUN_INDEX_DIR = indexDir;
	process.on("exit", () => {
		rmSync(indexDir, { recursive: true, force: true });
	});
}

// Kept child sessions must never escape into the user's real session root.
if (!process.env.PI_SUBAGENT_SESSION_ROOT) {
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-subagent-check-sessions-"));
	process.env.PI_SUBAGENT_SESSION_ROOT = sessionDir;
	process.on("exit", () => rmSync(sessionDir, { recursive: true, force: true }));
}

// Likewise keep checks away from the user's extension preferences.
if (!process.env.PI_SUBAGENT_PREFERENCES_PATH) {
	const prefsDir = mkdtempSync(join(tmpdir(), "pi-subagent-check-prefs-"));
	process.env.PI_SUBAGENT_PREFERENCES_PATH = join(prefsDir, "pi-subagent.json");
	process.on("exit", () => {
		rmSync(prefsDir, { recursive: true, force: true });
	});
}
