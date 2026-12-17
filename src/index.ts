import { resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAgentByName, type AgentDefinition } from "./agents.ts";
import { readAnswerPreview } from "./artifacts/preview.ts";
import {
	appendRunEvent,
	createAttemptArtifactStore,
	setRunDependency,
	type ArtifactRef,
	type ResultEnvelope,
} from "./artifacts/index.ts";
import {
	AGENT_SCOPES,
	ASYNC_DEPENDENCIES,
	BACKENDS,
	EXECUTION_MODES,
	ON_COMPLETE_ACTIONS,
	SPEED_TIERS,
	THINKING_LEVELS,
	WORKSPACE_MODES,
	WORKTREE_POLICIES,
	type ExecutionMode,
	type ResolveInput,
	type ResolveValidationFailure,
	type ResolvedBackend,
} from "./core/constants.ts";
import { resolveBackend } from "./core/resolver.ts";
import { clip } from "./core/text-width.ts";
import { validateResolveInput } from "./core/validation.ts";
import {
	startAsyncParallelSubagentRuns,
	startAsyncSubagentRun,
} from "./orchestrate/async.ts";
import { interruptRun } from "./orchestrate/interrupt.ts";
import {
	formatPruneSubagentRunsSummary,
	pruneSubagentRuns,
} from "./orchestrate/prune.ts";
import { reconcileSubagentRun } from "./orchestrate/reconcile.ts";
import { resolveRunRef } from "./orchestrate/run-ref.ts";
import {
	DEFAULT_PARALLEL_CONCURRENCY,
	runParallelSubagentTasks,
	runSubagentTask,
} from "./orchestrate/run.ts";
import {
	getRunLogs,
	getRunStatus,
	readRunResult,
	waitForRun,
} from "./orchestrate/status.ts";
import { registerActivityWidget } from "./activity-widget.ts";
import { showSubagentPanel } from "./panel.ts";
import { WorkspacePolicyError } from "./workspace/worktree.ts";
import { SESSION_MODES } from "./sessions/types.ts";
import { applyResumeSourceCwd } from "./sessions/continuity.ts";
import { isThinkingLevel } from "./core/constants.ts";

const TOOL_NAME = "subagent";
const SUPPORTED_KEYS = new Set([
	"backend",
	"visible",
	"sandbox",
	"agent",
	"task",
	"roleContext",
	"agentScope",
	"confirmProjectAgents",
	"mode",
	"tasks",
	"concurrency",
	"failFast",
	"cancelSiblingsOnFailure",
	"asyncDependency",
	"workspace",
	"worktree",
	"worktreePolicy",
	"cwd",
	"async",
	"onComplete",
	"timeoutMs",
	"model",
	"session",
	"tools",
	"systemPrompt",
	"skills",
	"extensions",
	"noExtensions",
	"runsDir",
	"correlationId",
	"captureToolCalls",
	"thinking",
	"thinkingLevel",
	"reasoningLevel",
	"speed",
	"persistence",
	"action",
	"runId",
	"attemptId",
	"taskId",
	"pollIntervalMs",
	"reason",
	"signal",
	"escalateAfterMs",
	"killAfterMs",
]);
const AGENT_TASK_KEYS = [
	"agent",
	"task",
	"roleContext",
	"agentScope",
	"confirmProjectAgents",
];
const SANDBOX_SCHEMA = Type.Union(
	[
		Type.Boolean(),
		Type.Null(),
		Type.Object({
			allowedDomains: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						'Network domains the sandboxed child may reach, e.g. "api.anthropic.com" or "*.npmjs.org". Model-backed sandboxed runs must include their provider endpoint. Omitted means deny-all network.',
				}),
			),
		}),
	],
	{
		description:
			"true = offline OS sandbox; { allowedDomains: [...] } = sandbox with explicit network egress; false/null = no sandbox.",
	},
);
const SPEED_SCHEMA = Type.Union(
	SPEED_TIERS.map((value) => Type.Literal(value)),
	{
		description:
			'Provider speed tier for the child: "fast" or "ultrafast" passes the --fast / --ultrafast Pi flag, which an extension in the child must provide (e.g. OpenAI fast mode: service_tier priority / ultrafast on models that offer it; ultrafast only on gpt-6.2-sol). Runs out of process (auto picks headless; inline is refused). Costs more usage. Omit for the normal tier.',
	},
);
const PERSISTENCE_SCHEMA = Type.Boolean({
	description:
		"true starts the child with the --persistence Pi flag, which an extension in the child must provide (e.g. Codex persistent mode: openai-codex/gpt-6.3-astra keeps working toward the goal under a 24-hour task deadline; set that model explicitly). Runs out of process (auto picks headless; inline is refused). Long runs use much more provider usage. Omit unless the user asks for persistent mode.",
});
const SESSION_SCHEMA = Type.Object({
	mode: Type.Optional(Type.Union(SESSION_MODES.map((mode) => Type.Literal(mode)), { default: "fresh" })),
	runId: Type.Optional(Type.String({ minLength: 1, description: "Previously returned runId to resume (resume only)." })),
	keep: Type.Optional(Type.Boolean({ description: "Omitted = kept when the run is out-of-process; ordinary inline runs are not kept. true requires retention (auto selects headless). false is fresh-only and uses --no-session." })),
}, {
	additionalProperties: false,
	description:
		'Session continuity. fresh (default): new child; ordinary inline runs are not kept. Explicit keep:true requires retention (auto selects headless). resume: continue a finished run by runId with its original agent, model and tools; omit cwd to resume in the source run cwd (a different explicit cwd is refused); send only the new instruction as task. fork: branch this conversation up to its last completed turn; prompt-cache sharing is best effort (confirmed for Anthropic only); no agent/model/thinking/tools/systemPrompt/skills/extensions overrides; write a self-contained task (roleContext allowed). resume and fork need an out-of-process backend and no worktree.',
});
const SUBAGENT_TASK_SCHEMA = Type.Object({
	agent: Type.Optional(Type.String({ minLength: 1 })),
	task: Type.Optional(Type.String({ minLength: 1 })),
	roleContext: Type.Optional(Type.String({ minLength: 1 })),
	agentScope: Type.Optional(
		Type.Union(AGENT_SCOPES.map((value) => Type.Literal(value))),
	),
	confirmProjectAgents: Type.Optional(Type.Boolean()),
	sandbox: Type.Optional(SANDBOX_SCHEMA),
	visible: Type.Optional(Type.Boolean()),
	cwd: Type.Optional(Type.String({ minLength: 1 })),
	timeoutMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	model: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Optional Pi model pattern or provider/model id. Defaults to the agent frontmatter model, then the parent session's model.",
		}),
	),
	session: Type.Optional(SESSION_SCHEMA),
	thinking: Type.Optional(
		Type.Union(THINKING_LEVELS.map((value) => Type.Literal(value)), {
			description:
				"Optional Pi thinking/reasoning level. Defaults to the agent frontmatter, then the parent session's thinking level when the parent model is also inherited.",
		}),
	),
	speed: Type.Optional(SPEED_SCHEMA),
	persistence: Type.Optional(PERSISTENCE_SCHEMA),
	tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	systemPrompt: Type.Optional(Type.String({ minLength: 1 })),
	skills: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	extensions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	noExtensions: Type.Optional(
		Type.Boolean({
			description:
				"Disable ambient extension discovery while retaining paths listed in extensions.",
		}),
	),
	captureToolCalls: Type.Optional(
		Type.Boolean({
			description:
				"Capture redacted child tool-call telemetry as artifacts. Default false.",
		}),
	),
});

const SUPPORTED_TASK_KEYS = new Set([
	...Object.keys(SUBAGENT_TASK_SCHEMA.properties),
	"thinkingLevel",
	"reasoningLevel",
]);

interface ToolTextContent {
	type: "text";
	text: string;
}

interface ToolResult {
	content: ToolTextContent[];
	details: unknown;
	isError: boolean;
}

class SingleLineComponent {
	constructor(private readonly text: string) {}

	invalidate(): void {
		// Static one-line component.
	}

	render(width: number): string[] {
		return [clip(this.text, width)];
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasAnyKey(
	input: Record<string, unknown>,
	keys: readonly string[],
): boolean {
	return keys.some((key) => Object.hasOwn(input, key));
}

function formatKeyList(keys: readonly string[]): string {
	return keys.map((key) => `"${key}"`).join(", ");
}

function getExecuteParams(first: unknown, second: unknown): unknown {
	return second === undefined ? first : second;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
	return isRecord(value) && typeof value.aborted === "boolean";
}

function normalizeExecuteArgs(args: unknown[]): {
	params: unknown;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateCallback;
	ctx?: unknown;
} {
	const [first, second, third, fourth, fifth] = args;
	const params = getExecuteParams(first, second);

	// Pi has shipped both execute(toolCallId, params, signal, onUpdate, ctx)
	// and execute(toolCallId, params, onUpdate, ctx, signal) call orders. Support
	// both so context-scoped metadata (cwd/session) and cancellation survive either
	// host version.
	if (typeof third === "function") {
		return {
			params,
			onUpdate: third as ToolUpdateCallback,
			ctx: fourth,
			...(isAbortSignalLike(fifth) ? { signal: fifth } : {}),
		};
	}

	if (isAbortSignalLike(fifth) && !isAbortSignalLike(third)) {
		return {
			params,
			signal: fifth,
			...(typeof fourth === "function"
				? { onUpdate: fourth as ToolUpdateCallback }
				: { ctx: fourth }),
		};
	}

	return {
		params,
		...(isAbortSignalLike(third) ? { signal: third } : {}),
		...(typeof fourth === "function"
			? { onUpdate: fourth as ToolUpdateCallback }
			: {}),
		ctx: fifth,
	};
}

function getCwd(ctx: unknown): string {
	if (isRecord(ctx) && typeof ctx.cwd === "string" && ctx.cwd.length > 0)
		return ctx.cwd;
	return process.cwd();
}

function parentSessionIdFromCtx(ctx: unknown): string | undefined {
	if (!isRecord(ctx)) return undefined;
	const sessionManager = ctx.sessionManager;
	if (
		!isRecord(sessionManager) ||
		typeof sessionManager.getSessionId !== "function"
	)
		return undefined;
	try {
		const id = (sessionManager.getSessionId as () => unknown)();
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

function injectParentSessionContext(input: ResolveInput, ctx: unknown, pi: ExtensionAPI): void {
	const id = parentSessionIdFromCtx(ctx);
	if (id !== undefined) input.parentSessionId = id;
	if (!isRecord(ctx)) return;
	const manager = ctx.sessionManager;
	if (isRecord(manager) && typeof manager.getSessionFile === "function") {
		try {
			const file = (manager.getSessionFile as () => unknown)();
			if (typeof file === "string" && file.length > 0) input.parentSessionFile = file;
		} catch { /* In-memory/older hosts cannot fork. */ }
	}
	if (isRecord(ctx.model) && typeof ctx.model.provider === "string" && typeof ctx.model.id === "string")
		input.parentModel = `${ctx.model.provider}/${ctx.model.id}`;
	try {
		const level: unknown = ctx.thinkingLevel ?? (typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined);
		if (isThinkingLevel(level)) input.parentThinking = level;
	} catch { /* Omit when the host does not expose thinking. */ }
}

function textResult(
	payload: unknown,
	isError: boolean,
	details?: unknown,
): ToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		details,
		isError,
	};
}

function artifactSummary(artifacts: readonly ArtifactRef[]) {
	return artifacts.map((artifact) => ({
		type: artifact.type,
		path: artifact.path,
		...(artifact.bytes === undefined ? {} : { bytes: artifact.bytes }),
	}));
}

async function compactResult(
	result: ResultEnvelope,
	error?: string,
	previewBytes?: number,
) {
	const answerPreview = await readAnswerPreview(result, previewBytes);
	return {
		...(answerPreview === undefined ? {} : { answerPreview }),
		tool: TOOL_NAME,
		backend: result.backend,
		status: result.status,
		failureKind: result.failureKind,
		...(error === undefined ? {} : { error }),
		runId: result.runId,
		...(result.metadata.sessionId === undefined ? {} : { sessionId: result.metadata.sessionId }),
		attemptId: result.attemptId,
		...(result.taskId === undefined ? {} : { taskId: result.taskId }),
		...(result.correlationId === undefined
			? {}
			: { correlationId: result.correlationId }),
		durationMs: result.durationMs,
		exitCode: result.exitCode,
		signal: result.signal,
		sandbox: result.sandbox,
		workspace: result.workspace,
		...(result.tmux === undefined ? {} : { tmux: result.tmux }),
		...(result.completion === undefined ? {} : { completion: result.completion }),
		metadata: result.metadata,
		artifacts: artifactSummary(result.artifacts),
	};
}

function displayText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	return normalized.length <= maxLength
		? normalized
		: `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

function subagentCallSummary(input: unknown): string {
	const args = isRecord(input) ? input : {};
	const action = displayText(args.action, 16) ?? "run";
	const mode =
		displayText(args.mode, 16) ??
		(Array.isArray(args.tasks) ? "parallel" : "single");
	const pieces = [`subagent ${action}`];

	if (action === "run") {
		pieces.push(mode);
		if (Array.isArray(args.tasks))
			pieces.push(`${args.tasks.length} run${args.tasks.length === 1 ? "" : "s"}`);
		const agent = displayText(args.agent, 24);
		if (agent) pieces.push(agent);
		const task = displayText(args.task, 48);
		if (task) pieces.push(task);
		const asyncMode =
			args.async === true ? "async" : displayText(args.onComplete, 16);
		if (args.failFast === true || args.cancelSiblingsOnFailure === true)
			pieces.push("fail-fast");
		if (asyncMode) pieces.push(asyncMode);
	} else {
		const runId = displayText(args.runId, 28);
		if (runId) pieces.push(runId);
		const attemptId =
			displayText(args.attemptId, 16) ?? displayText(args.taskId, 16);
		if (attemptId) pieces.push(attemptId);
	}

	return pieces.filter(Boolean).join(" · ");
}

function validationFailure(failure: ResolveValidationFailure): ToolResult {
	return textResult(
		{
			tool: TOOL_NAME,
			backend: failure.backend,
			status: failure.status,
			failureKind: failure.failureKind,
			error: failure.error,
		},
		true,
		{ resolved: failure },
	);
}

class InputValidationError extends Error {
	readonly failureKind = "validation" as const;
}

function optionalString(value: unknown, fieldName: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length === 0)
		throw new InputValidationError(
			`${fieldName} must be a non-empty string when provided.`,
		);
	return value;
}

function optionalPositiveNumber(
	value: unknown,
	fieldName: string,
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
		throw new InputValidationError(
			`${fieldName} must be a positive finite number when provided.`,
		);
	return value;
}

function optionalBoolean(
	value: unknown,
	fieldName: string,
): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean")
		throw new InputValidationError(
			`${fieldName} must be a boolean when provided.`,
		);
	return value;
}

function optionalNonNegativeInteger(
	value: unknown,
	fieldName: string,
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
		throw new InputValidationError(
			`${fieldName} must be a non-negative integer when provided.`,
		);
	return value;
}

function optionalNonNegativeNumber(
	value: unknown,
	fieldName: string,
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
		throw new InputValidationError(
			`${fieldName} must be a non-negative finite number when provided.`,
		);
	return value;
}

async function lifecycleAction(
	raw: Record<string, unknown>,
	cwd: string,
): Promise<ToolResult | null> {
	const action = raw.action ?? "run";
	if (action === "run") return null;
	if (
		action !== "status" &&
		action !== "logs" &&
		action !== "wait" &&
		action !== "interrupt" &&
		action !== "mark-background" &&
		action !== "reconcile" &&
		action !== "prune"
	) {
		throw new InputValidationError(
			'action must be one of "run", "status", "logs", "wait", "interrupt", "mark-background", "reconcile", or "prune" when provided.',
		);
	}

	if (action === "prune") {
		const requestedCwd = optionalString(raw.cwd, "cwd");
		const summary = await pruneSubagentRuns({
			cwd: requestedCwd === undefined ? cwd : resolve(cwd, requestedCwd),
			runsDir: optionalString(raw.runsDir, "runsDir"),
			keep: optionalNonNegativeInteger(raw.keep, "keep"),
			olderThanDays: optionalNonNegativeNumber(raw.olderThanDays, "olderThanDays"),
			yes: optionalBoolean(raw.yes, "yes"),
		});
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: summary.status,
				summary,
				text: formatPruneSubagentRunsSummary(summary),
			},
			summary.deleteErrors.length > 0,
			{ summary },
		);
	}

	const runId = optionalString(raw.runId, "runId");
	if (runId === undefined)
		throw new InputValidationError(
			`${String(action)} action requires a non-empty runId.`,
		);
	const ref = await resolveRunRef(
		{
			cwd: optionalString(raw.cwd, "cwd"),
			runId,
			attemptId:
				optionalString(raw.attemptId, "attemptId") ??
				optionalString(raw.taskId, "taskId"),
			runsDir: optionalString(raw.runsDir, "runsDir"),
		},
		cwd,
	);

	if (action === "status") {
		const snapshot = await getRunStatus(ref);
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: snapshot === null ? "failed" : snapshot.status,
				snapshot,
			},
			snapshot === null,
			{ snapshot },
		);
	}

	if (action === "logs") {
		const snapshot = await getRunLogs(ref);
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: snapshot === null ? "failed" : snapshot.status,
				snapshot,
			},
			snapshot === null,
			{ snapshot },
		);
	}

	if (action === "mark-background") {
		const record = await setRunDependency(ref, "background");
		await appendRunEvent(ref, {
			type: "run.mark_background",
			status: record.status,
			message: "run marked background",
		});
		const snapshot = await getRunStatus(ref);
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: snapshot?.status ?? record.status,
				snapshot,
			},
			false,
			{ snapshot, record },
		);
	}

	if (action === "interrupt") {
		const signal = optionalString(raw.signal, "signal") as
			| NodeJS.Signals
			| undefined;
		if (
			signal !== undefined &&
			signal !== "SIGINT" &&
			signal !== "SIGTERM" &&
			signal !== "SIGKILL"
		) {
			throw new InputValidationError(
				'signal must be one of "SIGINT", "SIGTERM", or "SIGKILL" when provided.',
			);
		}
		const interrupted = await interruptRun({
			cwd: ref.cwd,
			runId,
			runsDir: ref.runsDir,
			attemptId: ref.attemptId,
			reason: optionalString(raw.reason, "reason"),
			signal,
			escalateAfterMs: optionalPositiveNumber(
				raw.escalateAfterMs,
				"escalateAfterMs",
			),
			killAfterMs: optionalPositiveNumber(raw.killAfterMs, "killAfterMs"),
		});
		const snapshot = await getRunStatus(ref);
		const isError =
			interrupted.status === "not-found" || interrupted.status === "unsupported";
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: interrupted.status,
				interrupted,
				snapshot,
			},
			isError,
			{ interrupted, snapshot },
		);
	}

	if (action === "reconcile") {
		const reconciled = await reconcileSubagentRun(ref);
		const snapshot = await getRunStatus(ref);
		return textResult(
			{
				tool: TOOL_NAME,
				action,
				status: reconciled.status,
				reconciled,
				snapshot,
			},
			reconciled.status === "not-found" || reconciled.status === "cleanup-blocked",
			{ reconciled, snapshot },
		);
	}

	const waited = await waitForRun({
		...ref,
		timeoutMs: optionalPositiveNumber(raw.timeoutMs, "timeoutMs"),
		pollIntervalMs: optionalPositiveNumber(raw.pollIntervalMs, "pollIntervalMs"),
	});
	const isError =
		waited.status !== "completed" || waited.snapshot?.status !== "completed";
	const completed =
		waited.status === "completed" && waited.snapshot !== null
			? await readRunResult({ ...ref, attemptId: waited.snapshot.attemptId }).catch(() => null)
			: null;
	const answerPreview =
		completed === null ? undefined : await readAnswerPreview(completed);
	return textResult(
		{
			tool: TOOL_NAME,
			action,
			status: waited.status,
			outcome: waited.outcome,
			snapshot: waited.snapshot,
			...(answerPreview === undefined ? {} : { answerPreview }),
		},
		isError,
		{ waited },
	);
}

function executionMode(input: ResolveInput): ExecutionMode {
	if (input.mode !== undefined) return input.mode;
	if (input.tasks !== undefined) return "parallel";
	return "single";
}

function unsupportedPathError(
	raw: Record<string, unknown>,
	input: ResolveInput,
	backend: ResolvedBackend,
): string | undefined {
	const mode = executionMode(input);
	const unknownKeys = Object.keys(raw).filter((key) => !SUPPORTED_KEYS.has(key));
	if (unknownKeys.length > 0) {
		return `unsupported subagent option(s): ${formatKeyList(unknownKeys)}.`;
	}
	// Per-task keys follow the tool schema; legacy sessionId is code-API only.
	if (Array.isArray(raw.tasks)) {
		for (const [index, task] of raw.tasks.entries()) {
			if (!isRecord(task)) continue;
			const unknownTaskKeys = Object.keys(task).filter((key) => !SUPPORTED_TASK_KEYS.has(key));
			if (unknownTaskKeys.length > 0)
				return `unsupported subagent option(s) in tasks[${index}]: ${formatKeyList(unknownTaskKeys)}.`;
		}
	}

	if (mode === "parallel") {
		return input.tasks === undefined
			? "parallel mode requires a non-empty tasks array."
			: undefined;
	}

	if (backend !== "inline" && backend !== "headless" && backend !== "tmux") {
		return `backend "${backend}" is not implemented in this MVP; only inline, headless, and tmux execution are supported.`;
	}

	if (hasAnyKey(raw, AGENT_TASK_KEYS) && input.task === undefined) {
		return `${backend} agent/task execution requires a non-empty "task".`;
	}

	if (!hasAnyKey(raw, AGENT_TASK_KEYS)) {
		return `${backend} execution requires agent/task input.`;
	}

	return undefined;
}

async function writeUnsupportedResult(
	cwd: string,
	backend: ResolvedBackend,
	input: ResolveInput,
): Promise<ResultEnvelope> {
	const startedAt = new Date();
	const store = await createAttemptArtifactStore({
		cwd,
		runsDir: input.runsDir,
	});
	const sandboxed = Boolean(input.sandbox);
	return await store.writeResult({
		backend,
		status: "failed",
		failureKind: "validation",
		cwd,
		startedAt,
		completedAt: new Date(),
		workspace: { mode: "shared", cwd },
		sandbox: { enabled: sandboxed },
		exitCode: null,
		signal: null,
		artifacts: [],
		correlationId: input.correlationId,
		metadata: { contextLengthExceeded: false },
	});
}

type ToolUpdateCallback = (update: {
	content: ToolTextContent[];
	details: unknown;
}) => void;

interface NotificationContext {
	ui?: {
		notify?: (message: string, level?: "info" | "warning" | "error") => void;
	};
}

interface ProjectAgentApprovalContext extends NotificationContext {
	hasUI?: boolean;
	ui?: NotificationContext["ui"] & {
		confirm?: (title: string, message?: string) => Promise<boolean> | boolean;
	};
}

interface AgentRequest {
	agent: string;
	cwd?: string;
	agentScope?: ResolveInput["agentScope"];
	confirmProjectAgents?: boolean;
}

function agentRequests(input: ResolveInput): AgentRequest[] {
	if (input.tasks !== undefined) {
		return input.tasks
			.map((task) => ({
				agent: task.agent ?? input.agent,
				cwd: task.cwd,
				agentScope: task.agentScope ?? input.agentScope,
				confirmProjectAgents:
					task.confirmProjectAgents ?? input.confirmProjectAgents ?? false,
			}))
			.filter(
				(request): request is typeof request & { agent: string } =>
					typeof request.agent === "string" && request.agent.length > 0,
			);
	}
	return typeof input.agent === "string" && input.agent.length > 0
		? [
				{
					agent: input.agent,
					cwd: input.cwd,
					agentScope: input.agentScope,
					confirmProjectAgents: input.confirmProjectAgents ?? false,
				},
			]
		: [];
}

async function maybeConfirmProjectAgents(
	input: ResolveInput,
	cwd: string,
	ctx?: ProjectAgentApprovalContext,
): Promise<void> {
	const projectAgents: AgentDefinition[] = [];
	for (const request of agentRequests(input)) {
		if (request.confirmProjectAgents === false || request.agentScope === "global")
			continue;
		const requestCwd = resolve(cwd, request.cwd ?? ".");
		const agent = await loadAgentByName(
			request.agent,
			requestCwd,
			request.agentScope,
		);
		if (
			agent?.source === "project" &&
			!projectAgents.some((candidate) => candidate.sourcePath === agent.sourcePath)
		) {
			projectAgents.push(agent);
		}
	}
	if (projectAgents.length === 0) return;

	const names = projectAgents.map((agent) => agent.displayName).join(", ");
	const sources = projectAgents.map((agent) => agent.sourcePath).join("\n");
	if (ctx?.hasUI && ctx.ui?.confirm) {
		const approved = await ctx.ui.confirm(
			"Run project-local subagent definitions?",
			`Agents: ${names}\nSources:\n${sources}\n\nProject agents are repository-controlled. Continue only for trusted repositories.`,
		);
		if (!approved)
			throw new Error(
				"Canceled: project-local subagent definitions were not approved.",
			);
		return;
	}

	throw new Error(
		"Project-local subagent definitions require interactive approval or confirmProjectAgents:false.",
	);
}

async function completionPayload(result: ResultEnvelope, mode: ExecutionMode) {
	const answerPreview = await readAnswerPreview(result);
	return {
		...(answerPreview === undefined ? {} : { answerPreview }),
		tool: TOOL_NAME,
		event: "complete",
		mode,
		runId: result.runId,
		attemptId: result.attemptId,
		backend: result.backend,
		status: result.status,
		failureKind: result.failureKind,
		artifacts: artifactSummary(result.artifacts),
	};
}

async function notifyCompletion(
	input: ResolveInput,
	result: ResultEnvelope,
	mode: ExecutionMode,
	onUpdate?: ToolUpdateCallback,
	ctx?: NotificationContext,
): Promise<number> {
	if (input.onComplete !== "notify") return 0;
	const payload = await completionPayload(result, mode);
	let updatesSent = 0;
	try {
		onUpdate?.({
			content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
			details: payload,
		});
		if (onUpdate) updatesSent += 1;
	} catch {
		// Completion notifications must not change the task result.
	}
	try {
		ctx?.ui?.notify?.(
			`subagent ${result.runId}/${result.attemptId} ${result.status}`,
			result.status === "completed" ? "info" : "warning",
		);
		if (ctx?.ui?.notify) updatesSent += 1;
	} catch {
		// Completion notifications must not change the task result.
	}
	return updatesSent;
}

export function parsePruneCommandArgs(argText: string): {
	keep?: number;
	olderThanDays?: number;
	yes?: boolean;
} {
	const tokens = argText.trim().length === 0 ? [] : argText.trim().split(/\s+/u);
	const options: { keep?: number; olderThanDays?: number; yes?: boolean } = {};
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === "--yes" || token === "-y") {
			options.yes = true;
			continue;
		}
		const [flag, inlineValue] = token.split("=", 2);
		if (flag === "--keep" || flag === "--older-than") {
			const rawValue = inlineValue ?? tokens[++index];
			const value = Number(rawValue);
			if (rawValue === undefined || !Number.isFinite(value) || value < 0)
				throw new Error(`${flag} requires a non-negative number`);
			if (flag === "--keep") {
				if (!Number.isInteger(value))
					throw new Error("--keep requires a non-negative integer");
				options.keep = value;
			} else options.olderThanDays = value;
			continue;
		}
		throw new Error(
			`unknown prune option ${token}; usage: /subagent prune [--yes] [--keep N] [--older-than DAYS]`,
		);
	}
	return options;
}

export default function registerSubagentEngine(pi: ExtensionAPI) {
	const activityWidget = registerActivityWidget(pi, TOOL_NAME);
	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("subagent", {
			description:
				"Subagent utilities. `/subagent panel` opens the live status panel; `/subagent widget [on|off]` toggles the below-editor activity widget; `/subagent prune [--yes] [--keep N] [--older-than DAYS]` deletes old terminal runs (dry run without --yes).",
			getArgumentCompletions(prefix) {
				const items = [
					{
						value: "panel",
						label: "panel",
						description: "Open the live Subagents status panel",
					},
					{
						value: "widget",
						label: "widget",
						description:
							"Turn the below-editor activity widget on or off (remembered)",
					},
					{
						value: "prune",
						label: "prune",
						description:
							"Delete old terminal runs under the current cwd (dry run without --yes)",
					},
				];
				const filtered = items.filter((item) =>
					item.value.startsWith(prefix.trim()),
				);
				return filtered.length > 0 ? filtered : null;
			},
			async handler(args, ctx) {
				const commandArgs = args.trim();
				const normalizedArgs = commandArgs.replace(/^\/?subagent\b\s*/, "").trim();
				if (normalizedArgs === "panel") {
					await showSubagentPanel(ctx);
					return;
				}
				const widgetMatch = /^widget(?:\s+(\S+))?$/u.exec(normalizedArgs);
				if (widgetMatch !== null) {
					const choice = widgetMatch[1]?.toLowerCase();
					if (choice !== undefined && choice !== "on" && choice !== "off") {
						ctx.ui.notify?.("Usage: /subagent widget [on|off]", "warning");
						return;
					}
					const next =
						choice === undefined ? !activityWidget.isEnabled() : choice === "on";
					try {
						activityWidget.setEnabled(next);
						ctx.ui.notify?.(
							`Subagent activity widget ${next ? "on" : "off"}`,
							"info",
						);
					} catch (error) {
						ctx.ui.notify?.(
							error instanceof Error ? error.message : String(error),
							"error",
						);
					}
					return;
				}
				if (/^prune(\s|$)/u.test(normalizedArgs)) {
					try {
						const options = parsePruneCommandArgs(
							normalizedArgs.slice("prune".length),
						);
						const summary = await pruneSubagentRuns({ ...options, cwd: getCwd(ctx) });
						ctx.ui.notify?.(
							formatPruneSubagentRunsSummary(summary),
							summary.deleteErrors.length > 0 ? "warning" : "info",
						);
					} catch (error) {
						ctx.ui.notify?.(
							error instanceof Error ? error.message : String(error),
							"error",
						);
					}
					return;
				}
				ctx.ui.notify?.(
					"Usage: /subagent panel | /subagent prune [--yes] [--keep N] [--older-than DAYS] | /subagent widget [on|off]",
					"warning",
				);
			},
		});
	}

	pi.registerTool({
		name: TOOL_NAME,
		label: "Subagent",
		description:
			"Subagent engine. Executes headless/tmux/inline workers; supports workspace:auto/worktree isolation, bounded parallel fanout, async lifecycle lookup, mark-background, reconcile, and conservative interrupt. Workspaces default to shared; set worktree:true for parallel tasks that mutate files.",
		parameters: Type.Object({
			backend: Type.Optional(
				Type.Union(BACKENDS.map((value) => Type.Literal(value))),
			),
			visible: Type.Optional(Type.Boolean()),
			sandbox: Type.Optional(SANDBOX_SCHEMA),
			agent: Type.Optional(Type.String({ minLength: 1 })),
			task: Type.Optional(Type.String({ minLength: 1 })),
			roleContext: Type.Optional(Type.String({ minLength: 1 })),
			agentScope: Type.Optional(
				Type.Union(AGENT_SCOPES.map((value) => Type.Literal(value))),
			),
			confirmProjectAgents: Type.Optional(Type.Boolean()),
			mode: Type.Optional(
				Type.Union(EXECUTION_MODES.map((value) => Type.Literal(value))),
			),
			tasks: Type.Optional(Type.Array(SUBAGENT_TASK_SCHEMA, { minItems: 1 })),
			concurrency: Type.Optional(
				Type.Number({
					minimum: 1,
					description: `Maximum parallel runs to launch at once. Default ${DEFAULT_PARALLEL_CONCURRENCY}.`,
				}),
			),
			failFast: Type.Optional(
				Type.Boolean({
					description:
						"For synchronous parallel runs, stop scheduling additional siblings after the first failed result.",
				}),
			),
			cancelSiblingsOnFailure: Type.Optional(
				Type.Boolean({
					description:
						"For synchronous parallel runs, abort already-running siblings after the first failed result. Implies fail-fast scheduling.",
				}),
			),
			asyncDependency: Type.Optional(
				Type.Union(
					ASYNC_DEPENDENCIES.map((value) => Type.Literal(value)),
					{
						description:
							"Whether an async run is needed before final, background, or unclassified.",
					},
				),
			),
			workspace: Type.Optional(
				Type.Union([
					Type.Union(WORKSPACE_MODES.map((value) => Type.Literal(value))),
					Type.Object({
						mode: Type.Optional(
							Type.Union(WORKSPACE_MODES.map((value) => Type.Literal(value))),
						),
						path: Type.Optional(Type.String({ minLength: 1 })),
					}),
				]),
			),
			worktree: Type.Optional(
				Type.Union([Type.Boolean(), Type.String({ minLength: 1 })]),
			),
			worktreePolicy: Type.Optional(
				Type.Union(WORKTREE_POLICIES.map((value) => Type.Literal(value))),
			),
			cwd: Type.Optional(Type.String({ minLength: 1 })),
			async: Type.Optional(Type.Boolean()),
			onComplete: Type.Optional(
				Type.Union(ON_COMPLETE_ACTIONS.map((value) => Type.Literal(value))),
			),
			timeoutMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
			model: Type.Optional(
				Type.String({
					minLength: 1,
					description:
						"Optional Pi model pattern or provider/model id for model-backed subagents. Defaults to the agent frontmatter model, then the parent session's model.",
				}),
			),
			session: Type.Optional(SESSION_SCHEMA),
			tools: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Optional tool allowlist. With a named agent this may only narrow the agent-declared tools. Use [] to disable tools.",
				}),
			),
			systemPrompt: Type.Optional(
				Type.String({
					minLength: 1,
					description:
						"Optional compiled system prompt. When provided, it replaces the named agent prompt body but not agent frontmatter policy.",
				}),
			),
			skills: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Additional Pi skill paths to load. Omit to use ambient discovery; pass [] to disable child skills.",
				}),
			),
			extensions: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Additional Pi extension paths to load. Omit to use ambient discovery; pass [] to disable child extensions.",
				}),
			),
			noExtensions: Type.Optional(
				Type.Boolean({
					description:
						"Disable ambient extension discovery while retaining paths listed in extensions.",
				}),
			),
			runsDir: Type.Optional(
				Type.String({
					minLength: 1,
					description: "Safe relative run/artifact root under cwd.",
				}),
			),
			correlationId: Type.Optional(
				Type.String({
					minLength: 1,
					description: "External correlation label; no aggregation semantics.",
				}),
			),
			captureToolCalls: Type.Optional(
				Type.Boolean({
					description:
						"Capture redacted child tool-call telemetry (tool names, durations, statuses; no args/results) as run artifacts. Default false.",
				}),
			),
			thinking: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{
						description:
							"Optional Pi thinking/reasoning level. Defaults to the agent frontmatter, then the parent session's thinking level when the parent model is also inherited.",
					},
				),
			),
			thinkingLevel: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{ description: "Alias for thinking." },
				),
			),
			reasoningLevel: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{ description: "Alias for thinking." },
				),
			),
			speed: Type.Optional(SPEED_SCHEMA),
			persistence: Type.Optional(PERSISTENCE_SCHEMA),
			action: Type.Optional(
				Type.Union(
					[
						Type.Literal("run"),
						Type.Literal("status"),
						Type.Literal("logs"),
						Type.Literal("wait"),
						Type.Literal("interrupt"),
						Type.Literal("mark-background"),
						Type.Literal("reconcile"),
						Type.Literal("prune"),
					],
					{
						default: "run",
						description:
							'What to do. Default "run" starts a new subagent. status/logs/wait/interrupt/mark-background/reconcile operate on an existing runId. prune deletes old terminal runs under cwd (dry run unless yes is true).',
					},
				),
			),
			keep: Type.Optional(
				Type.Integer({
					minimum: 0,
					description:
						"prune: newest terminal runs to keep regardless of age (default 50).",
				}),
			),
			olderThanDays: Type.Optional(
				Type.Number({
					minimum: 0,
					description:
						"prune: only delete terminal runs whose last update is older than this many days.",
				}),
			),
			yes: Type.Optional(
				Type.Boolean({
					description:
						"prune: actually delete. Without it the action only reports what would be deleted.",
				}),
			),
			runId: Type.Optional(Type.String({ minLength: 1 })),
			attemptId: Type.Optional(Type.String({ minLength: 1 })),
			taskId: Type.Optional(
				Type.String({
					minLength: 1,
					description: "Deprecated alias for attemptId when reading old runs.",
				}),
			),
			pollIntervalMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
			reason: Type.Optional(Type.String({ minLength: 1 })),
			signal: Type.Optional(
				Type.Union([
					Type.Literal("SIGINT"),
					Type.Literal("SIGTERM"),
					Type.Literal("SIGKILL"),
				]),
			),
			escalateAfterMs: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					description:
						"interrupt: re-send SIGTERM after this many ms if the run is still active (default 1000).",
				}),
			),
			killAfterMs: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					description:
						"interrupt: send SIGKILL after this many ms if the run is still active (default 3000).",
				}),
			),
		}),
		renderCall(args, theme) {
			const title = theme.fg("toolTitle", theme.bold("subagent"));
			const summary = subagentCallSummary(args);
			const rest = summary.startsWith("subagent ")
				? summary.slice("subagent ".length)
				: summary;
			return new SingleLineComponent(`${title} ${theme.fg("muted", rest)}`);
		},
		async execute(...executeArgs: unknown[]) {
			const { params, signal, onUpdate, ctx } = normalizeExecuteArgs(executeArgs);
			const cwd = getCwd(ctx);

			try {
				const raw = isRecord(params) ? params : {};
				const lifecycle = await lifecycleAction(raw, cwd);
				if (lifecycle !== null) return lifecycle;

				const validation = validateResolveInput(params);
				if (!validation.ok) return validationFailure(validation.failure);

				injectParentSessionContext(validation.input, ctx, pi);

				// An omitted cwd on resume continues in the source run's recorded
				// cwd, not the host context cwd; an explicit cwd is still checked.
				await applyResumeSourceCwd(validation.input, cwd);

				// The effective cwd is the extension context's cwd, not the host
				// process cwd. Pin it on the input before backend resolution so a
				// foreign context cwd routes away from inline here, in prepared
				// execution, and in the durable payload alike.
				if (
					validation.input.cwd === undefined &&
					resolve(cwd) !== resolve(process.cwd())
				)
					validation.input.cwd = cwd;

				const resolved = resolveBackend(validation.input);
				if (resolved.status === "failed") return validationFailure(resolved);

				const unsupportedError = unsupportedPathError(
					raw,
					validation.input,
					resolved.backend,
				);
				if (unsupportedError) {
					const result = await writeUnsupportedResult(
						cwd,
						resolved.backend,
						validation.input,
					);
					return textResult(await compactResult(result, unsupportedError), true, {
						result,
						resolved,
					});
				}

				const runCwd = validation.input.cwd ?? cwd;
				await maybeConfirmProjectAgents(
					validation.input,
					runCwd,
					ctx as ProjectAgentApprovalContext,
				);
				const mode = executionMode(validation.input);
				const asyncRequested =
					validation.input.async === true ||
					validation.input.onComplete === "detach" ||
					validation.input.onComplete === "notify";
				if (mode === "parallel") {
					const parallel = asyncRequested
						? await startAsyncParallelSubagentRuns(
								validation.input,
								runCwd,
								signal,
								(completed, completedMode) =>
									notifyCompletion(
										validation.input,
										completed,
										completedMode,
										onUpdate,
										ctx as NotificationContext,
									),
							)
						: await runParallelSubagentTasks(validation.input, runCwd, signal);
					const previewBytes = Math.floor(
						8192 / Math.max(1, parallel.results.length),
					);
					const runs = await Promise.all(
						parallel.results.map((result) => compactResult(result, undefined, previewBytes)),
					);
					const failed =
						!asyncRequested &&
						(parallel.failFastTriggered ||
							parallel.results.some((result) => result.status !== "completed"));
					return textResult(
						{
							tool: TOOL_NAME,
							mode: "parallel",
							status: failed ? "failed" : asyncRequested ? "running" : "completed",
							runIds: parallel.runIds,
							concurrencyLimit: parallel.concurrency,
							totalTasks: parallel.totalTasks,
							startedCount: parallel.startedCount,
							skippedCount: parallel.skippedCount,
							failFastTriggered: parallel.failFastTriggered,
							runs,
						},
						failed,
						{ results: parallel.results, resolved },
					);
				}

				if (asyncRequested) {
					const result = await startAsyncSubagentRun({
						input: validation.input,
						cwd: runCwd,
						backend: resolved.backend,
						signal,
						onComplete: (completed, completedMode) =>
							notifyCompletion(
								validation.input,
								completed,
								completedMode,
								onUpdate,
								ctx as NotificationContext,
							),
					});
					return textResult(await compactResult(result), false, { result, resolved });
				}

				const result = await runSubagentTask({
					input: validation.input,
					cwd: runCwd,
					signal,
				});
				return textResult(await compactResult(result), result.status !== "completed", {
					result,
					resolved,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const failureKind =
					error instanceof WorkspacePolicyError ||
					error instanceof InputValidationError
						? error.failureKind
						: typeof error === "object" &&
								error !== null &&
								(error as { failureKind?: unknown }).failureKind === "validation"
							? "validation"
							: "internal";
				const started = error as { startedRunIds?: string[]; startedResults?: ResultEnvelope[] } | null;
				const results = started?.startedResults ?? [];
				return textResult(
					{
						tool: TOOL_NAME,
						status: "failed",
						failureKind,
						error: message,
						...(results.length === 0 && !started?.startedRunIds?.length ? {} : {
							runIds: started?.startedRunIds ?? results.map((result) => result.runId),
							runs: await Promise.all(results.map((result) => compactResult(result, undefined, Math.floor(8192 / Math.max(1, results.length))))),
						}),
					},
					true,
					results.length === 0 ? undefined : { results },
				);
			}
		},
	});
}
