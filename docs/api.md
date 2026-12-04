# Code API reference

`@agwab/pi-subagent/api` is the only public code entry point (ESM). Everything below is exported from it; `src/*` paths are internal. Narrative guidance and examples live in [`usage.md`](./usage.md#code-api).

Shared reference shape (`RunStatusRef`): `{ runId, cwd?, runsDir?, attemptId? }`. When `cwd` is omitted, helpers resolve the run through the global locator index first and fall back to the current cwd for legacy records. `runsDir` must stay inside `cwd`. `taskId` is a deprecated alias for `attemptId`.

## Runs

| Export | Signature | Returns / notes |
|---|---|---|
| `runSubagent` | `(options: RunSubagentOptions) => Promise<ResultEnvelope \| ParallelRunResult>` | Same options as the tool (`agent`/`task` or `tasks`, `backend`, `sandbox`, `worktree`, `model`, `async`, `onComplete`, `durableLaunchBarrier`, …) plus an optional `signal: AbortSignal` and an optional `parentSessionId` naming the Pi session the caller runs under (recorded in `run.json` and the run locator so the session-scoped panel can find the run; the tool path fills it from the session context instead). `noExtensions: true` disables ambient discovery but retains explicit `extensions`; omitted/`false` is additive and `extensions: []` still disables all child extensions. Sync runs resolve with the terminal `ResultEnvelope`; `async: true` resolves once the durable worker is launched. Invalid input rejects with `SubagentValidationError` (`failureKind: "validation"`). |
| `supportsExplicitExtensionIsolation` | `() => boolean` | Returns `true` in engines that honor explicit-only extension loading. Callers can fail closed before passing `noExtensions` to older engines that may ignore unknown fields. |
| `supportsSessionContinuity` | `() => boolean` | Returns `true` in engines that accept `session` (`fresh` + kept session, `resume` by `runId`, cache-sharing `fork`). Fork callers on the code API also pass `parentSessionFile` (the persisted parent Pi session) and may pass `parentSessionId`; the Pi tool injects both. See [Session continuity](usage.md#session-continuity). |
| `getSubagentStatus` | `(ref: RunStatusRef) => Promise<RunStatusSnapshot \| null>` | `null` when the run is unknown. Snapshot carries `status`, `failureKind`, `backend`, timings, `logs[]`, `resultPath`, `metadata` (usage, model, stream errors), `attempts[]`, `childSummary`, and `eventTail`. |
| `getSubagentLogs` | `(ref: RunStatusRef) => Promise<RunStatusSnapshot \| null>` | Same snapshot with log contents (stdout/stderr/output tails) attached. |
| `waitForSubagent` | `(options: RunStatusRef & { timeoutMs?, pollIntervalMs? }) => Promise<{ status: "completed" \| "timeout"; outcome: "terminal" \| "timeout"; snapshot }>` | `status: "completed"` means the wait reached *any* terminal run status; check `snapshot.status` for the run outcome. |
| `interruptSubagent` | `(options: RunStatusRef & { reason?, signal?: NodeJS.Signals, escalateAfterMs?, killAfterMs? }) => Promise<InterruptRunResult>` | Sends `SIGTERM` (default; graceful stop for a headless Pi child, which also terminates its tool subprocesses) to verified process targets, re-sends `SIGTERM` after `escalateAfterMs` (1 s) and `SIGKILL` after `killAfterMs` (3 s). `status` is `interrupt-requested`, `not-found`, `already-terminal`, or `unsupported` (no interruptable process metadata). Async runs record `failureKind: "user_cancelled"`. |
| `reconcileSubagentRun` | `(options: RunStatusRef & { staleAfterMs?, expectedAttemptId? }) => Promise<ReconcileSubagentRunResult>` | Re-reads durable artifacts and repairs local metadata without relaunching. `status`: `running`, `already-terminal`, `committed-result`, `marked-stale`, `marked-cancelled`, `superseded` (another attempt is active; nothing mutated), `cleanup-blocked` (with `cleanupBlocked.reason` and attempt ids), or `not-found`. |
| `recordSubagentChildEvent` | `(options: RunStatusRef & { event, childRunId, workflowRunId?, childTaskId?, status?, failureKind?, message?, usage? }) => Promise<RunEvent>` | Appends a `child.started/updated/completed/failed/cancelled` event to the parent run for orchestrators; feeds `childSummary` in status and the panel. |
| `pruneSubagentRuns` | `(options?: { cwd?, runsDir?, keep?, olderThanDays?, yes?, now? }) => Promise<PruneSubagentRunsSummary>` | Selects fully terminal runs beyond the newest `keep` (default 50) and, when set, older than `olderThanDays`. Dry run unless `yes: true`. Never deletes runs with a non-terminal run/attempt/task status or unreadable/malformed records; refuses a runs dir that resolves outside the physical cwd and never follows symlinked entries; re-validates each run under its run lock with an exact `updatedAt` generation check and renames it away before removal, holding the lock through locator cleanup, so concurrent mutations serialize with the deletion and are never partially deleted; removes the run's global locator only when it points at the same cwd/runs dir. Ordering and `olderThanDays` use the record's `updatedAt`. Summary: `status` (`dry-run`/`pruned`), `selected[]` with bytes, `deletedRunIds`, `deletedBytes`, `skippedActive`, `skippedUnreadable`, `deleteErrors`, `warnings` (for example, skipped session cleanup outside the current session root). |
| `formatPruneSubagentRunsSummary` | `(summary) => string` | Human-readable rendering used by `/subagent prune`. |
| `SubagentValidationError` | `class extends Error { failureKind: "validation"; backend?; startedRunIds?; startedResults? }` | Thrown by `runSubagent` for invalid input or fail-closed backend resolution. Async parallel refusals retain already-launched siblings in `startedRunIds`/`startedResults`, so callers can wait for or cancel them. |

`ResultEnvelope.metadata.outputPartial: true` marks retained assistant text from a failed/cancelled run. It is unverified recovery output, not proof of task completion; inspect `status` and `failureKind` before consuming `output.log`. Code API results and status/wait snapshots remain artifact-backed and do not include the model tool's bounded `answerPreview`. See [partial output and previews](./usage.md#partial-output-and-answer-previews).

Headless context-overflow recovery shares the original process execution deadline rather than receiving a fresh timeout; timed-out/cancelled execution is not retried. Run timeouts, caller wait deadlines, and best-effort parent completion monitoring have [separate scopes](./usage.md#model-controls).

## Session and backend policy

`auto` preserves the engine's inline default for ordinary input. Visibility selects tmux; sandbox, speed or isolation/cwd requirements select headless. Resume, fork and explicit `session.keep: true` also select headless (single or any parallel task), regardless of preferences. Explicit inline with resume/fork/keep:true is refused; omitted keep on inline is ephemeral. As a final auto-only fallback, set `defaultBackend: "inline" | "headless" | "tmux"` in `~/.pi/agent/pi-subagent.json` (`PI_SUBAGENT_PREFERENCES_PATH` overrides the path). This is a user preference, not a `runSubagent` option.

Pending async results include known session identity and provenance, but omit unconfirmed `metadata.session.disposition`. Terminal dispositions reflect transcript discovery: in particular, `resumed` is not proof that the follow-up reached Pi if execution failed before launch. A legacy `sessionId` request reports `requested: true` even while pending.

The internal legacy code-API `sessionId` remains compatible: `--session-id <id>` with no engine session directory, lease or reference, using Pi's cwd session folder and the historical pre-launch `created`/`resumed` lookup. It cannot be combined with `session`; the model tool refuses it both top-level and in `tasks[i]` with a validation error, while `runSubagent` keeps accepting it in both places.

Resume runs in the source run's recorded cwd when `cwd` is omitted; an explicit different `cwd` is refused with the expected cwd in the error. Resume inherits the source sandbox when omitted; explicit sandbox input may override it. The observed transcript provider/model is pinned for later resumes; an input may repeat either that identity or the original model selector, but not a different model. Unspecified tools are left to Pi's transcript restoration. Resume tasks use a fixed `Follow-up instruction:` lead-in to avoid CLI flag/file interpretation.

Forks snapshot complete parent JSONL lines at dispatch (`session.forkSnapshot`) and retain the original path as `session.forkedFrom`. Recursion is blocked by the child extension, not by removing the fork's subagent declaration. Cache sharing is best-effort and confirmed for Anthropic only: openai-codex's first fork request had no cache hit, and its client sends child-derived session-id headers despite the body-key rewrite; the server-side cause is unconfirmed.

Omitted fresh retention is best effort: a session reservation failure falls back to `--no-session` with disposition `unavailable` and reason `session_store_error`. Explicit `keep: true`, resume and fork still fail. Only kept runs persist a resume config; prompt and agent-definition content is stored in a sidecar in the session directory, not in `run.json`.

Known limitations: resume config is structurally validated but not tamper-protected; the child-writable session directory includes lease/reference files; forks use the ambient Pi profile rather than reproducing the parent's CLI flags or runtime-only restrictions. A launcher crash between fork snapshot creation and run commit can leave an orphaned snapshot. Every fork retains its own `fork-parent.jsonl` copy for the session's lifetime. An unrecognized `run.json` shape reports an error rather than “not found” (including status, wait and resume). See [Session continuity](usage.md#session-continuity).

## Durable launch barrier (v2)

Use v2 when a caller must decide, after the worker is ready, whether to release or revoke exactly once. All descriptors are plain JSON objects safe to persist. Directories must be absolute, owner-only, and private to one attempt.

| Export | Signature | Notes |
|---|---|---|
| `createDurableLaunchBarrierV2` | `({ directory, subjectSha256, authorityBindingSha256?, challenge?, decisionNonce?, timeoutMs?, pollIntervalMs? }) => Promise<DurableLaunchBarrierV2Descriptor>` | Pass the descriptor as `durableLaunchBarrier` to `runSubagent({ async: true, … })`. |
| `waitForDurableLaunchBarrierV2Ready` | `(descriptor) => Promise<DurableLaunchBarrierV2Ready>` | Resolves when the worker has bound its immutable execution plan. |
| `resolveDurableLaunchBarrierV2Release` | `(descriptor, ready, releasePayloadSha256) => Promise<DurableLaunchBarrierV2Resolution>` | Competes with revocation for the single decision file; `outcome` is `released` or `revoked`. |
| `revokeDurableLaunchBarrierV2` | `(descriptor, { cancellationId, reasonSha256 }) => Promise<DurableLaunchBarrierV2Resolution>` | If release already won, returns `outcome: "released"` instead of rewriting history. |
| `waitForDurableLaunchBarrierV2Ack` | `(descriptor, decision) => Promise<DurableLaunchBarrierV2Ack>` | Worker acknowledgement of a release decision. |
| `readDurableLaunchBarrierV2State` | `(descriptor) => Promise<DurableLaunchBarrierV2State>` | Read-only view of ready/decision/ack files for recovery. |
| `assertDurableLaunchBarrierV2ExecutionAuthorized` | `(descriptor, ack) => Promise<DurableLaunchBarrierV2ReleaseDecision>` | Fails closed unless the persisted decision authorizes exactly this ack. |
| `durableLaunchBarrierDigest` | `(value: unknown) => string` | Canonical SHA-256 over JSON for subject/authority/release payload digests. |
| `isDurableLaunchBarrierError`, `isDurableLaunchBarrierRevokedError` | `(error: unknown) => boolean` | Type guards for `DurableLaunchBarrierError` / `DurableLaunchBarrierRevokedError`. |
| `DurableLaunchBarrierError`, `DurableLaunchBarrierRevokedError` | classes | Thrown on timeout, identity drift, malformed records, or revocation. |

## Durable launch barrier (v1, compatibility)

`createDurableLaunchBarrier`, `waitForDurableLaunchBarrierReady`, `releaseDurableLaunchBarrier`, `waitForDurableLaunchBarrierAck`. v1 has no shared release-or-revoke decision object; do not use it to claim that a concurrent cancellation can prevent release.

## Types

Exported for TypeScript consumers: `RunSubagentOptions`, `SubagentTaskInput`, `RunSubagentResult`, `GetSubagentStatusOptions`, `GetSubagentLogsOptions`, `WaitForSubagentOptions`, `InterruptSubagentOptions`, `ReconcileSubagentOptions`, `RecordSubagentChildEventOptions`, `RunStatusSnapshot`, `WaitForRunResult`, `InterruptRunResult`, `ReconcileSubagentRunResult`, `ParallelRunResult`, `ResultEnvelope`, `PruneSubagentRunsOptions`, `PruneSubagentRunsSummary`, `PruneSubagentRunCandidate`, and the `DurableLaunchBarrier*` descriptor/decision/state types.
