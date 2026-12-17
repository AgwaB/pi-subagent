import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	appendRunEvent,
	beginRunRecord,
	createAttemptArtifactStore,
	createAttemptId,
	createRunId,
	upsertRunAttempt,
	updateAttemptWorkerProcess,
	type ResultEnvelope,
} from "../artifacts/index.ts";
import type {
	ExecutionMode,
	ResolveInput,
	ResolvedBackend,
} from "../core/constants.ts";
import {
	DEFAULT_PARALLEL_CONCURRENCY,
	MAX_PARALLEL_CONCURRENCY,
	MAX_PARALLEL_TASKS,
	SubagentToolAuthorityError,
	prepareSubagentSession,
	discardPreparedSession,
	prepareParallelTaskPlans,
	discardParallelTaskPlans,
	type ParallelRunResult,
} from "./run.ts";
import { writeRunLocator } from "./run-ref.ts";
import { readRunResult, waitForRun } from "./status.ts";
import { captureProcessIdentity } from "../process-identity.ts";
import { writeDurableWorkerPayload } from "../durable-worker-payload.ts";
import { hostPiPackageRoot, PI_PACKAGE_ROOT_ENV } from "../runners/inline.ts";
import { scriptRuntimeEnv } from "../shell-environment.ts";
import { handoffSessionLease } from "../sessions/lease.ts";
import { commitSessionReference } from "../sessions/continuity.ts";
import type { SessionLaunch } from "../sessions/types.ts";

export interface StartAsyncSubagentRunOptions {
	input: ResolveInput;
	cwd: string;
	backend: ResolvedBackend;
	sessionLaunch?: SessionLaunch;
	signal?: AbortSignal;
	runId?: string;
	attemptId?: string;
	onComplete?: (
		result: ResultEnvelope,
		mode: ExecutionMode,
	) => number | Promise<number>;
}

function executionMode(input: ResolveInput): ExecutionMode {
	if (input.mode !== undefined) return input.mode;
	if (input.tasks !== undefined) return "parallel";
	return "single";
}

function parallelConcurrency(input: ResolveInput): number {
	const requested = input.concurrency ?? DEFAULT_PARALLEL_CONCURRENCY;
	return Math.max(1, Math.min(MAX_PARALLEL_CONCURRENCY, requested));
}

function armCompletionMonitor(
	options: StartAsyncSubagentRunOptions & {
		runId: string;
		attemptId: string;
		mode: ExecutionMode;
		store: Awaited<ReturnType<typeof createAttemptArtifactStore>>;
	},
): void {
	if (options.onComplete === undefined || options.input.onComplete !== "notify")
		return;
	void (async () => {
		const waited = await waitForRun({
			cwd: options.cwd,
			runsDir: options.input.runsDir,
			runId: options.runId,
			attemptId: options.attemptId,
			// Observation includes worker startup and terminal artifact/cleanup writes.
			// Keep the existing one-day observer allowance separate from execution.
			timeoutMs: (options.input.timeoutMs ?? 0) + 86_400_000,
			pollIntervalMs: 500,
		});
		if (waited.status !== "completed") return;
		const result = await readRunResult({
			cwd: options.cwd,
			runsDir: options.input.runsDir,
			runId: options.runId,
			attemptId: options.attemptId,
		});
		if (result === null) return;
		const updatesSent = await options.onComplete!(result, options.mode);
		await options.store.writeResult({
			...result,
			completion: {
				onComplete: options.input.onComplete ?? null,
				notified: true,
				updatesSent,
			},
		});
	})().catch(() => undefined);
}

function workerPath(): string {
	return join(
		dirname(fileURLToPath(import.meta.url)),
		"../workers/durable-worker.mjs",
	);
}

export async function startAsyncParallelSubagentRuns(
	input: ResolveInput,
	cwd: string,
	signal?: AbortSignal,
	onComplete?: StartAsyncSubagentRunOptions["onComplete"],
): Promise<ParallelRunResult> {
	if (!input.tasks || input.tasks.length === 0)
		throw new SubagentToolAuthorityError(
			"parallel mode requires a non-empty tasks array.",
		);
	if (input.tasks.length > MAX_PARALLEL_TASKS)
		throw new SubagentToolAuthorityError(
			`too many parallel tasks (${input.tasks.length}); max is ${MAX_PARALLEL_TASKS}.`,
		);
	for (const [index, task] of input.tasks.entries()) {
		if (task.task === undefined)
			throw new SubagentToolAuthorityError(
				`parallel tasks[${index}] requires a non-empty task.`,
			);
	}

	const taskPlans = await prepareParallelTaskPlans(input, cwd);
	const concurrency = Math.min(parallelConcurrency(input), taskPlans.length);
	const results: ResultEnvelope[] = new Array(taskPlans.length);
	let nextIndex = 0;

	async function worker(): Promise<void> {
		while (true) {
			if (signal?.aborted) return;
			const index = nextIndex;
			nextIndex += 1;
			const plan = taskPlans[index];
			if (plan === undefined) return;
			results[plan.index] = await startAsyncSubagentRun({
				input: plan.taskInput,
				cwd: plan.taskInput.cwd ?? cwd,
				backend: plan.backend,
				runId: plan.runId,
				sessionLaunch: plan.sessionLaunch,
				signal,
				onComplete,
			});
			plan.sessionLaunch = undefined;
		}
	}

	const workers = await Promise.allSettled(
		Array.from({ length: concurrency }, () => worker()),
	);
	await discardParallelTaskPlans(taskPlans);
	const rejected = workers.find(
		(workerResult): workerResult is PromiseRejectedResult =>
			workerResult.status === "rejected",
	);
	if (rejected !== undefined) {
		const startedResults = results.filter(
			(result): result is ResultEnvelope => result !== undefined,
		);
		if (
			startedResults.length > 0 &&
			rejected.reason &&
			typeof rejected.reason === "object"
		) {
			Object.assign(rejected.reason, {
				startedRunIds: startedResults.map((result) => result.runId),
				startedResults,
			});
		}
		throw rejected.reason;
	}
	const completedResults = results.filter(
		(result): result is ResultEnvelope => result !== undefined,
	);
	return {
		mode: "parallel",
		runIds: completedResults.map((result) => result.runId),
		results: completedResults,
		concurrency,
		totalTasks: input.tasks.length,
		startedCount: completedResults.length,
		skippedCount: taskPlans.length - completedResults.length,
		failFastTriggered: false,
	};
}

export async function startAsyncSubagentRun(
	options: StartAsyncSubagentRunOptions,
): Promise<ResultEnvelope> {
	const input = options.input;
	const startedAt = new Date();
	const runId = options.runId ?? createRunId(startedAt);
	const attemptId = options.attemptId ?? createAttemptId(startedAt);
	const mode = executionMode(input);
	if (mode === "parallel") {
		throw new SubagentToolAuthorityError(
			"startAsyncSubagentRun handles one run; use startAsyncParallelSubagentRuns for parallel inputs.",
		);
	}
	const { sessionLaunch } = await prepareSubagentSession({ input, cwd: options.cwd, backend: options.backend, runId, sessionLaunch: options.sessionLaunch });
	try {
	const dependency = input.asyncDependency ?? "unclassified";
	const store = await createAttemptArtifactStore({
		cwd: options.cwd,
		runId,
		attemptId,
		runsDir: input.runsDir,
	});
	const payloadPath = store.pathFor("worker");
	const payload = await writeDurableWorkerPayload({
		payloadPath,
		input,
		sessionLaunch,
		cwd: options.cwd,
		backend: options.backend,
		runId,
		attemptId,
		startedAt: startedAt.toISOString(),
	});
	const workerRef = store.refFor("worker", payload.bytes);

	const running = await store.writeResult({
		backend: options.backend,
		status: "running",
		failureKind: null,
		cwd: options.cwd,
		startedAt,
		completedAt: null,
		workspace: { mode: "shared", cwd: options.cwd },
		sandbox: { enabled: Boolean(sessionLaunch.config.sandbox) },
		exitCode: null,
		signal: null,
		artifacts: [workerRef],
		correlationId: input.correlationId,
		metadata: {
			contextLengthExceeded: false,
			...((sessionLaunch.session.id ?? input.sessionId) === undefined ? {} : { sessionId: sessionLaunch.session.id ?? input.sessionId }),
			session: { ...sessionLaunch.session, requested: sessionLaunch.session.keep || input.sessionId !== undefined,
				...(!sessionLaunch.session.keep && input.sessionId === undefined ? { disposition: sessionLaunch.session.reason === undefined ? "ephemeral" as const : "unavailable" as const } : {}),
			},
		},
	});

	await upsertRunAttempt({
		cwd: options.cwd,
		runsDir: input.runsDir,
		runId,
		attemptId,
		status: "running",
		backend: options.backend,
		startedAt,
		artifactCwd: options.cwd,
		resultPath: running.artifacts.find(
			(artifact) => artifact.type === "result",
		)?.path,
		createOnly: true,
		requireNoActive: true,
		activate: true,
	});
	await beginRunRecord({
		cwd: options.cwd,
		runsDir: input.runsDir,
		runId,
		mode,
		backend: options.backend,
		startedAt,
		dependency,
		correlationId: input.correlationId,
		parentSessionId: input.parentSessionId,
		session: sessionLaunch.session,
		sessionConfig: sessionLaunch.config,
		agent: sessionLaunch.config.agent,
		model: sessionLaunch.config.model,
		thinking: sessionLaunch.config.thinking,
		speed: input.speed,
		// From the session config, so a resume shows the persistence it inherits.
		persistence: sessionLaunch.config.persistence,
		activeAttemptId: attemptId,
		attempts: [],
	});
	await writeRunLocator({
		session: sessionLaunch.session,
		cwd: options.cwd,
		runsDir: input.runsDir,
		runId,
		parentSessionId: input.parentSessionId,
		correlationId: input.correlationId,
	}).catch(() => undefined);
	await commitSessionReference(sessionLaunch.session, { cwd: options.cwd, runsDir: input.runsDir, runId });
	await appendRunEvent(
		{ cwd: options.cwd, runsDir: input.runsDir, runId },
		{
			type: "run.started",
			status: "running",
			message: `${mode} durable async run started`,
			data: { dependency, attemptId },
		},
	);

	const workerLogFd = openSync(join(store.attemptDir, "worker.log"), "a");
	// The worker is a plain script launched with process.execPath, so a
	// compiled host needs BUN_BE_BUN; the worker strips it before launching Pi.
	const workerEnv = scriptRuntimeEnv({ ...process.env });
	delete workerEnv.PI_SUBAGENT_DURABLE_WORKER_BINDING_JSON;
	const piPackageRoot = hostPiPackageRoot();
	if (piPackageRoot !== undefined) workerEnv[PI_PACKAGE_ROOT_ENV] = piPackageRoot;
	let child;
	try {
		child = spawn(
			process.execPath,
			[
				workerPath(),
				payloadPath,
				`ownership-${randomBytes(16).toString("hex")}`,
			],
			{
			cwd: options.cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", workerLogFd, workerLogFd],
			env: workerEnv,
			},
		);
	} finally {
		closeSync(workerLogFd);
	}
	if (child.pid !== undefined) {
		try {
			const identity = await captureProcessIdentity(child.pid);
			const processMetadata = {
				command: process.execPath,
				workerPid: identity.pid,
				workerProcessGroupId: identity.processGroupId,
				workerProcessBirthIdentity: identity.birthIdentity,
			};
			const updated = await updateAttemptWorkerProcess({
				cwd: options.cwd,
				runsDir: input.runsDir,
				runId,
				attemptId,
				process: processMetadata,
			});
			const persisted = updated.attempts.find(
				(attempt) => attempt.attemptId === attemptId,
			);
			if (
				updated.activeAttemptId !== attemptId ||
				persisted?.process?.workerPid !== identity.pid ||
				persisted.process.workerProcessGroupId !== identity.processGroupId ||
				persisted.process.workerProcessBirthIdentity !== identity.birthIdentity
			)
				throw new Error(
					"durable worker ownership metadata was not committed to the active attempt",
				);
			if (sessionLaunch.session.directory !== undefined && sessionLaunch.leaseToken !== undefined)
				await handoffSessionLease(sessionLaunch.session.directory, sessionLaunch.leaseToken, identity);
		} catch (error) {
			try {
				if (process.platform === "win32") child.kill("SIGKILL");
				else process.kill(-child.pid, "SIGKILL");
			} catch {
				/* already exited */
			}
			await new Promise<void>((resolveClose) => {
				if (child.exitCode !== null || child.signalCode !== null) {
					resolveClose();
					return;
				}
				child.once("close", () => resolveClose());
			});
			throw error;
		}
	}
	child.unref();

	armCompletionMonitor({ ...options, runId, attemptId, mode, store });
	return running;
	} catch (error) {
		await discardPreparedSession(sessionLaunch, runId);
		throw error;
	}
}
