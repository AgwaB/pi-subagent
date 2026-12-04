#!/usr/bin/env node
// Offline Pi stand-in: only local files and deterministic JSON events; no SDK/provider imports.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const task = args.at(-1);
const prior = flag("--session");
const fork = flag("--fork");
let file = prior;
let history = "";
if (prior || fork) history = await readFile(prior ?? fork, "utf8");
if (!prior && !args.includes("--no-session")) {
	// Legacy --session-id uses Pi's cwd folder; this fixture substitutes a cwd-local store.
	const directory = flag("--session-dir") ?? join(process.cwd(), ".fixture-sessions");
	await mkdir(directory, { recursive: true });
	file = join(directory, `fixture_${flag("--session-id")}.jsonl`);
	if (!fork) history = await readFile(file, "utf8").catch(() => "");
	if (fork || !history) {
		const inherited = fork ? history.trim().split("\n").slice(1).join("\n") : "";
		await writeFile(file, JSON.stringify({ type: "session", version: 3, id: flag("--session-id"), cwd: process.cwd(), ...(fork ? { parentSession: fork } : {}) }) + "\n" + (inherited ? inherited + "\n" : ""));
	}
}
const model = flag("--model") === "fake/selector*" ? "fake/observed" : flag("--model") ?? "fake/default";
const thinking = flag("--thinking") ?? "off";
const assistant = { role: "assistant", content: [{ type: "text", text: history.includes("PLUM-42") ? "PLUM-42 remembered" : task.includes("legacy") ? "fixture legacy completed" : "fixture completed" }], provider: model.split("/")[0], model: model.split("/").slice(1).join("/"), usage: { input: 1, output: 1, cacheRead: 0 }, stopReason: "stop" };
if (file) {
	const split = model.indexOf("/");
	const suffix = `${process.pid}-${Date.now()}`;
	let parentId = history.trim() ? JSON.parse(history.trim().split("\n").at(-1)).id ?? null : null;
	let sequence = 0;
	const append = async (entry) => {
		const id = `${suffix}-${sequence++}`;
		await appendFile(file, JSON.stringify({ ...entry, id, parentId }) + "\n");
		parentId = id;
	};
	await append({ type: "model_change", provider: model.slice(0, split), modelId: model.slice(split + 1) });
	await append({ type: "thinking_level_change", thinkingLevel: thinking });
	const tool = (name) => ({ name, description: `Fixture ${name}`, parameters: { type: "object", properties: {} } });
	// Pi 1.5.2 tool deltas use {name} references for removals, removed before added.
	await append({ type: "message", message: { role: "system", content: "Fixture system", toolsAdded: ["read", "bash", "edit"].map(tool), toolsRemoved: [] } });
	await append({ type: "message", message: { role: "system", content: "", toolsRemoved: [{ name: "bash" }, { name: "read" }], toolsAdded: [tool("read")] } });
	await append({ type: "message", message: { role: "user", content: task } });
	await append({ type: "message", message: assistant });
}
if (process.env.PI_SUBAGENT_SESSION_TEST_LOG) {
	await mkdir(dirname(process.env.PI_SUBAGENT_SESSION_TEST_LOG), { recursive: true });
	await appendFile(process.env.PI_SUBAGENT_SESSION_TEST_LOG, JSON.stringify({ backend: "headless-fixture", args, file, inherited: history.includes("PLUM-42"), cacheParent: process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID }) + "\n");
}
if (task.includes("WAIT-FIXTURE")) await new Promise((resolve) => setTimeout(resolve, 1200));
process.stdout.write(JSON.stringify({ type: "message_end", message: assistant }) + "\n");
