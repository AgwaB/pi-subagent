import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSessionDirectory } from "./lease.ts";
import { assertSessionLaunch, type RunSessionMetadata, type SessionExecutionConfig } from "./types.ts";

/** Keep polling/heartbeat records small; only resumable runs need a config snapshot. */
export async function persistSessionConfig(session: RunSessionMetadata | undefined, config: SessionExecutionConfig | undefined): Promise<SessionExecutionConfig | undefined> {
	if (session?.keep !== true || config === undefined) return undefined;
	const { systemPrompt, agentDefinition, ...compact } = config;
	if (systemPrompt === undefined && agentDefinition === undefined) return compact;
	if (session.directory === undefined) throw new Error("kept session directory is missing");
	await assertSessionDirectory(session.directory);
	const content = JSON.stringify({ systemPrompt, agentDefinition });
	const contentFile = `config-${createHash("sha256").update(content).digest("hex")}.json`;
	await writeFile(join(session.directory, contentFile), content, { mode: 0o600, flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	return { ...compact, contentFile };
}

export async function restoreSessionConfig(session: RunSessionMetadata, config: SessionExecutionConfig): Promise<SessionExecutionConfig> {
	assertSessionLaunch({ session, config });
	if (config.contentFile === undefined) return config; // Earlier inline snapshots remain readable.
	await assertSessionDirectory(session.directory!);
	const content: unknown = JSON.parse(await readFile(join(session.directory!, config.contentFile), "utf8"));
	if (typeof content !== "object" || content === null || Array.isArray(content)) throw new Error("session config content is invalid");
	const restored = { ...config, systemPrompt: (content as Record<string, unknown>).systemPrompt, agentDefinition: (content as Record<string, unknown>).agentDefinition };
	assertSessionLaunch({ session, config: restored });
	return restored as SessionExecutionConfig;
}
