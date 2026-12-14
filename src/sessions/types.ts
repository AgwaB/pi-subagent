import type { AgentDefinition } from "../agents.ts";
import { isThinkingLevel, type ResolveInput, type ThinkingLevel } from "../core/constants.ts";
import { isAbsolute } from "node:path";

export const SESSION_MODES = ["fresh", "resume", "fork"] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

export interface SessionInput {
	mode?: SessionMode;
	runId?: string;
	keep?: boolean;
}

/** Engine-owned persisted session location. A missing file is not resumable. */
export interface RunSessionMetadata {
	mode: SessionMode;
	keep: boolean;
	/** Best-effort fresh retention failed before launch. */
	reason?: "session_store_error";
	id?: string;
	directory?: string;
	file?: string;
	resumedFrom?: string;
	forkedFrom?: string;
	/** Request-time copy used by --fork; forkedFrom remains the original path. */
	forkSnapshot?: string;
}

/** Snapshot, not a lookup of a potentially changed agent definition on resume. */
export interface SessionExecutionConfig {
	cwd: string;
	agent: string;
	agentDefinition?: AgentDefinition;
	model?: string;
	/** Original caller/agent selector, retained after the observed identity is pinned. */
	modelSelector?: string;
	/** Content-addressed prompt/agent snapshot in the engine session directory. */
	contentFile?: string;
	thinking?: ThinkingLevel;
	tools?: string[];
	systemPrompt?: string;
	skills?: string[];
	extensions?: string[];
	noExtensions?: boolean;
	speed?: ResolveInput["speed"];
	persistence?: boolean;
	sandbox?: ResolveInput["sandbox"];
	profile: "fresh" | "fork";
	forkParentSessionId?: string;
}

/** Internal, serialized only in the engine-owned durable worker payload. */
export interface SessionLaunch {
	session: RunSessionMetadata;
	config: SessionExecutionConfig;
	leaseToken?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runtime guard for local persisted launch/continuation records, not a TS assertion. */
export function assertSessionLaunch(value: unknown): asserts value is SessionLaunch {
	if (!isRecord(value) || !isRecord(value.session) || !isRecord(value.config)) throw new Error("session launch must contain session and config objects.");
	const { session, config } = value;
	if (!(SESSION_MODES as readonly unknown[]).includes(session.mode) || typeof session.keep !== "boolean") throw new Error("session launch mode/keep is invalid.");
	if (typeof config.cwd !== "string" || !isAbsolute(config.cwd) || typeof config.agent !== "string" || config.agent.length === 0 || !["fresh", "fork"].includes(String(config.profile))) throw new Error("session execution config is invalid.");
	for (const key of ["id", "directory", "file", "resumedFrom", "forkedFrom", "forkSnapshot"] as const)
		if (session[key] !== undefined && (typeof session[key] !== "string" || session[key].length === 0)) throw new Error(`session.${key} is invalid.`);
	if (!session.keep && ["id", "directory", "file", "resumedFrom", "forkedFrom", "forkSnapshot"].some((key) => session[key] !== undefined)) throw new Error("unkept session must not have a location or provenance.");
	if (session.keep && (typeof session.id !== "string" || typeof session.directory !== "string" || !isAbsolute(session.directory))) throw new Error("kept session location is missing.");
	if (session.mode === "resume" && (typeof session.file !== "string" || !isAbsolute(session.file))) throw new Error("resume session file is missing.");
	if (config.contentFile !== undefined && (typeof config.contentFile !== "string" || !/^config-[a-f0-9]{64}\.json$/u.test(config.contentFile))) throw new Error("session config contentFile is invalid.");
	for (const key of ["model", "modelSelector", "systemPrompt", "forkParentSessionId"] as const)
		if (config[key] !== undefined && (typeof config[key] !== "string" || config[key].length === 0)) throw new Error(`session config ${key} is invalid.`);
	if (config.thinking !== undefined && !isThinkingLevel(config.thinking)) throw new Error("session config thinking is invalid.");
	if (config.noExtensions !== undefined && typeof config.noExtensions !== "boolean") throw new Error("session config noExtensions is invalid.");
	if (config.speed !== undefined && config.speed !== "fast" && config.speed !== "ultrafast") throw new Error("session config speed is invalid.");
	if (config.persistence !== undefined && typeof config.persistence !== "boolean") throw new Error("session config persistence is invalid.");
	if (config.sandbox !== undefined && config.sandbox !== null && typeof config.sandbox !== "boolean" &&
		(!isRecord(config.sandbox) || Object.keys(config.sandbox).some((key) => key !== "allowedDomains") ||
		(config.sandbox.allowedDomains !== undefined && (!Array.isArray(config.sandbox.allowedDomains) || !config.sandbox.allowedDomains.every((domain) => typeof domain === "string" && domain.length > 0))))) throw new Error("session config sandbox is invalid.");
	for (const key of ["tools", "skills", "extensions"] as const)
		if (config[key] !== undefined && (!Array.isArray(config[key]) || !config[key].every((item) => typeof item === "string" && item.length > 0))) throw new Error(`session config ${key} is invalid.`);
	if (config.profile === "fork" && typeof config.forkParentSessionId !== "string") throw new Error("fork cache parent id is missing.");
	if (config.agentDefinition !== undefined && (!isRecord(config.agentDefinition) || typeof config.agentDefinition.body !== "string" || typeof config.agentDefinition.displayName !== "string")) throw new Error("session agent snapshot is invalid.");
	if (value.leaseToken !== undefined && (typeof value.leaseToken !== "string" || !/^[a-f0-9]{48}$/u.test(value.leaseToken))) throw new Error("session lease token is invalid.");
}
