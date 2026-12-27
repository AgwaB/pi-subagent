# pi-subagent Usage

Detailed usage reference for the public Pi tool **`subagent`**.

## Install

```bash
pi install npm:@agwab/pi-subagent
```

Reload Pi after installation.

Requires Node.js `>=22.19.0`.

## Tool surface

Tool name:

```text
subagent
```

TUI command:

```text
/subagent panel
```

## Actions

Every call has an `action`. The default is `run`, so omitting `action` starts a new subagent.

| `action` | Purpose | Key parameters |
|---|---|---|
| `run` (default) | Start a new subagent run, or launch independent runs in parallel. | `agent`/`task` or `tasks`; plus `sandbox`, `worktree`, `model`, `async`, etc. |
| `status` | Read a run's current state. | `runId`, optional `cwd`, `attemptId` |
| `logs` | Read a run's captured logs. | `runId`, optional `cwd`, `attemptId` |
| `wait` | Block until a run finishes. | `runId`, optional `cwd`, `timeoutMs`, `pollIntervalMs` |
| `interrupt` | Signal a process-backed run. | `runId`, optional `cwd`, `attemptId`, `signal`, `escalateAfterMs`, `killAfterMs`, `reason` |
| `mark-background` | Mark a run as not needed before the final answer. | `runId`, optional `cwd` |
| `reconcile` | Re-read durable artifacts and repair stale/orphaned state when possible. | `runId`, optional `cwd` |
| `prune` | Delete old terminal runs under `<cwd>/<runsDir>`. Dry run unless `yes` is true. | optional `cwd`, `runsDir`, `keep` (default 50), `olderThanDays`, `yes` |

State is file-based under `.pi/agent/runs/<run-id>/`. `status`/`logs`/`wait` read those files; `interrupt` sends a real OS signal; `mark-background` updates run metadata; `reconcile` repairs local metadata from durable attempt artifacts without relaunching work. Nothing deletes run directories automatically: `prune` (also `/subagent prune [--yes] [--keep N] [--older-than DAYS]` from the prompt, or `pruneSubagentRuns` from the code API) keeps the newest `keep` fully terminal runs, optionally restricted to runs older than `olderThanDays`, reports the selection with byte counts, and deletes only when `yes` is true. Runs with a non-terminal run, attempt, or task status are skipped even when stale (`reconcile` them first), unreadable or malformed run records are skipped, ordering and `olderThanDays` use the record's `updatedAt`, and a deleted run's global locator is removed only when it points at the same cwd and runs dir. Deletion is fenced: the runs directory must resolve (after symlinks) inside the cwd, symlinked entries are never followed, and each run is re-validated under its run lock (with an exact `updatedAt` generation check) and renamed away before removal, with the lock held through locator cleanup, so a concurrent mutation is never partially deleted: it waits and then either fails or, via `beginRunRecord`, starts a fresh record strictly after the deletion completed. Recent runs also write a global locator pointer, so existing-run actions can often resolve a `runId` even when `cwd` is omitted or the run was launched from another cwd.

Cancellation kinds: `interrupt` on an async (durable-worker) run records `failureKind: "user_cancelled"` whether the interrupt lands before or during model execution. `abort` means the caller dropped its own tool call (the parent `AbortSignal` fired), and `cancelled` means the child process died from an external signal that no interrupt or abort requested.

`reconcileSubagentRun()` returns `status:"running"` only when current liveness evidence says the run may still be executing. If verified cleanup cannot complete safely, it returns `status:"cleanup-blocked"` with a stable `cleanupBlocked.reason` and the affected attempt IDs; callers should surface that state rather than treating it as ordinary execution. Process ownership uses Linux boot ID plus kernel start ticks, or a bundled macOS `proc_pidinfo` helper with microsecond process start time. Missing or unverifiable platform identity fails closed and is never signal authority.

Attempt-scoped supervisors should pass `expectedAttemptId` to `reconcileSubagentRun()`. If another attempt has become active/latest, reconciliation returns `status:"superseded"` before cleanup or registry mutation. This prevents a delayed finalizer from stale-terminalizing its successor.

Parent orchestrators may record descendant state with `recordSubagentChildEvent`, which appends `child.*` events to the parent run's `events.jsonl` (`child.started`, `child.failed`, `child.completed`, or `child.cancelled`). Event data may include `childRunId` (or legacy aliases `childId` / `descendantRunId`), `workflowRunId`, `taskId`, and `failureKind`. `status` and `/subagent panel` aggregate those into `childSummary`, including failure counts, active child run IDs, and the latest currently failed/cancelled child. This keeps parent status distinct from descendant failures and makes retry attempts distinguishable from newly-started child work.

Model:

```text
run = one subagent execution
attempt = one launch attempt
child = descendant work reported by an orchestrator through child.* events
correlationId = optional external trace label
```

`taskId` remains accepted as a deprecated read alias for older artifacts.

## Calling the tool

The examples below show `subagent` argument objects. Pi usually builds these from natural-language requests; extensions or tests can pass the same object as `params` to the registered tool's `execute` function.

## Code API

Orchestrators can import the runtime directly from the `./api` subpath:

```ts
import {
  runSubagent,
  getSubagentStatus,
  getSubagentLogs,
  waitForSubagent,
  interruptSubagent,
  reconcileSubagentRun,
  recordSubagentChildEvent,
  pruneSubagentRuns,
  formatPruneSubagentRunsSummary,
} from "@agwab/pi-subagent/api";

const run = await runSubagent({
  cwd: process.cwd(),
  agent: "reviewer",
  task: "Review the current diff.",
  async: true,
  onComplete: "detach",
});

const status = await getSubagentStatus({ cwd: process.cwd(), runId: run.runId });
const logs = await getSubagentLogs({ cwd: process.cwd(), runId: run.runId });
await waitForSubagent({ cwd: process.cwd(), runId: run.runId, timeoutMs: 300000 });
await interruptSubagent({ cwd: process.cwd(), runId: run.runId, reason: "caller cancelled" });
await reconcileSubagentRun({ cwd: process.cwd(), runId: run.runId });
const prune = await pruneSubagentRuns({ cwd: process.cwd(), keep: 50, olderThanDays: 30 }); // dry run
console.log(formatPruneSubagentRunsSummary(prune));
await pruneSubagentRuns({ cwd: process.cwd(), keep: 50, olderThanDays: 30, yes: true });
await recordSubagentChildEvent({
  cwd: process.cwd(),
  runId: run.runId,
  event: "failed",
  childRunId: "run_child_123",
  childTaskId: "task-4",
  failureKind: "model",
});
```

`runSubagent` accepts the same run options as the tool, plus an optional `signal`. Existing-run helpers accept `runId`, optional `cwd`, optional `attemptId`, and optional `runsDir`; when `cwd` is omitted they use the global locator index first and fall back to the current cwd for legacy records. The API is intentionally object-only and does not expose the lower-level runner internals.

The code API is ESM-only. Import `@agwab/pi-subagent/api`; do not deep-import internal files such as `src/orchestrate/*` because only documented package subpaths are public. Every export is listed with its signature in [`api.md`](./api.md).

### General durable launch barrier

Code API orchestrators that need release-versus-cancellation ordering should use
the v2 barrier. Release and revocation compete for one immutable, owner-only,
fsynced decision file, so exactly one outcome can authorize the worker:

```ts
import {
  createDurableLaunchBarrierV2,
  durableLaunchBarrierDigest,
  resolveDurableLaunchBarrierV2Release,
  revokeDurableLaunchBarrierV2,
  runSubagent,
  waitForDurableLaunchBarrierV2Ack,
  waitForDurableLaunchBarrierV2Ready,
} from "@agwab/pi-subagent/api";

const barrier = await createDurableLaunchBarrierV2({
  directory: "/absolute/private/path/attempt-barrier",
  subjectSha256: durableLaunchBarrierDigest({ operation: "my-operation" }),
  // Optional caller-verified authority binding. pi-subagent binds this digest
  // but does not interpret or grant the underlying authority.
  authorityBindingSha256: durableLaunchBarrierDigest({ grantId: "grant-123" }),
});
const run = await runSubagent({
  cwd: process.cwd(),
  backend: "headless",
  task: "Perform the bounded operation.",
  async: true,
  onComplete: "detach",
  durableLaunchBarrier: barrier,
});
const ready = await waitForDurableLaunchBarrierV2Ready(barrier);

// Persist and crash-durably sync caller authorization/accounting first.
const decision = await resolveDurableLaunchBarrierV2Release(
  barrier,
  ready,
  durableLaunchBarrierDigest({ authorityState: "consumed" }),
);
if (decision.outcome === "released") {
  await waitForDurableLaunchBarrierV2Ack(barrier, decision.decision);
}

// A cancellation path instead calls revokeDurableLaunchBarrierV2(). If release
// already won, it returns outcome "released" rather than rewriting history.
await revokeDurableLaunchBarrierV2(barrier, {
  cancellationId: "stable-attempt-cancellation-id",
  reasonSha256: durableLaunchBarrierDigest({ reason: "caller stopped" }),
});
```

Before READY, the worker resolves backend, agent/tool authority, workspace, and
effective execution cwd into an immutable execution plan. READY binds that plan.
A v2 worker waits for `decision-v2.json`: `revoked` terminates as
`user_cancelled` without entering prepared model/provider execution; `released`
binds the exact run, attempt, READY, authority, and release payload. The worker
writes an ACK, revalidates the immutable decision, and checks its abort signal
again immediately before executing the prepared plan. Matching writes and reads
are idempotently recoverable after partial filesystem commits. Timeout,
path/identity drift, conflicting replay, or malformed records fail closed.

The original v1 exports remain available for compatibility, but v1 has no shared
release-or-revoke linearization object and must not be used to claim that a
concurrent cancellation can prevent release. The barrier is a code-API primitive;
the public `subagent` model tool does not expose it. `correlationId` and `runsDir`
remain optional, parallel children require distinct barriers, and durable binding
requires process-isolated `headless` or `tmux` execution. Barrier path protection
assumes same-UID local processes are trusted; pathname checks do not defend against
a malicious same-UID process that swaps a directory away and restores it between
checks.

Project-local agents are repository-controlled. Project-local agent confirmation is disabled by default; use trusted repositories or constrain lookup with `agentScope:"global"`. The code API has no interactive prompt, so setting `confirmProjectAgents:true` rejects project-local agents instead of prompting.

## Single run

```json
{
  "agent": "reviewer",
  "task": "Review the current diff and summarize the highest-risk issues."
}
```

## Parallel fan-out

```json
{
  "tasks": [
    { "agent": "reviewer-security", "task": "Security review." },
    { "agent": "reviewer-performance", "task": "Performance review." },
    { "agent": "reviewer-test-coverage", "task": "Test coverage review." }
  ]
}
```

Parallel launches are independent runs started concurrently. The response contains `runIds` and per-run results; there is no aggregate run, aggregate task, dependency scheduling, or fan-in status.

Parallel runs use the shared checkout by default, matching single runs and allowing fan-out in non-git workspaces. Parallel fan-out is therefore safest for read-only review/analysis tasks. If parallel tasks will mutate files, request isolation explicitly with `worktree:true`, `workspace:"worktree"`, or `worktreePolicy:"required"`; shared-checkout mutation is not rejected automatically.

Use `concurrency` to cap parallel fan-out:

```json
{
  "concurrency": 2,
  "tasks": [
    { "agent": "reviewer-security", "task": "Security review." },
    { "agent": "reviewer-performance", "task": "Performance review." }
  ]
}
```

For synchronous parallel fan-out, `failFast:true` stops scheduling additional siblings after the first failed result. Add `cancelSiblingsOnFailure:true` to also abort siblings that are already running:

```json
{
  "failFast": true,
  "cancelSiblingsOnFailure": true,
  "tasks": [
    { "task": "Run check A." },
    { "task": "Run check B." }
  ]
}
```

The parallel response includes `totalTasks`, `startedCount`, `skippedCount`, and `failFastTriggered` so callers can distinguish skipped siblings from completed/failed runs. Async parallel launches return once children are started, so fail-fast decisions for later runtime failures must be handled by the parent/workflow layer.

Chain/sequential execution is intentionally not supported by this engine. If step B needs output from step A, keep that sequencing in the parent agent or a workflow layer.

## Async and existing runs

Start a detached run by calling `subagent` with `async: true`, `onComplete: "detach"`, or `onComplete: "notify"`:

```json
{
  "agent": "reviewer",
  "task": "Audit the repository and write a concise risk report.",
  "async": true,
  "asyncDependency": "needed-before-final"
}
```

`asyncDependency` can be `needed-before-final`, `background`, or `unclassified`. `onComplete` can be `return`, `detach`, or `notify`. `notify` sends an internal Pi notification/update when the run completes; it does not call external webhooks.

Check status with another `subagent` tool call:

```json
{ "action": "status", "runId": "run_..." }
```

Read logs:

```json
{ "action": "logs", "runId": "run_..." }
```

Wait for completion:

```json
{ "action": "wait", "runId": "run_...", "timeoutMs": 300000 }
```

`wait` reports the wait operation status, not run success. `status:"completed"` with `outcome:"terminal"` means the target run reached any terminal state; inspect `snapshot.status` to distinguish `completed`, `failed`, and `cancelled` runs.

Mark a run as background metadata:

```json
{ "action": "mark-background", "runId": "run_..." }
```

Interrupt a process-backed run:

```json
{ "action": "interrupt", "runId": "run_..." }
```

`interrupt` is conservative. It can signal runs with registered process metadata. Unsupported or already-terminal runs return explicit status rather than pretending cancellation succeeded. The default signal is `SIGTERM`, which a headless Pi child treats as a graceful stop (it aborts the running tool, terminates the tool's subprocesses, and exits); `SIGINT` makes Pi exit immediately and can leave tool subprocesses such as a running shell command behind, so pass it only when you want that. If the run is still active after `escalateAfterMs` (1 s) the signal is re-sent as `SIGTERM`, and after `killAfterMs` (3 s) as `SIGKILL`.

### Existing-run resolution

For `status`, `logs`, `wait`, `interrupt`, `mark-background`, and `reconcile`, the lookup order is:

1. Use the explicit `cwd`/`runsDir` when provided.
2. Otherwise, check the current cwd's `.pi/agent/runs` for legacy/local records.
3. Otherwise, resolve `runId` through the global locator index and read the pointed-to run directory.

The locator index is only a pointer for finding runs across cwd boundaries. `run.json`, `events.jsonl`, and attempt `result.json` files remain the source of truth. Malformed or oversized locator files older than the locator-prune threshold are removed during index reads; the default threshold is 30 days and can be tuned with `PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS` (`-1` disables pruning). The panel also prunes old missing-directory locators after session/cwd pre-filtering so global scans do not touch every run directory unnecessarily.

## Common run options

| Option | Use |
|---|---|
| `cwd` | Run from a specific project directory. Existing-run actions accept `cwd` to force a registry location; if omitted, recent runs can be found by global locator and older runs fall back to the current cwd. |
| `timeoutMs` | Limit worker execution time for `run`; limit polling duration for `action: "wait"`. Omit it for no runtime kill deadline; `wait` alone defaults to 60s polling. |
| `visible` | Use a visible tmux-backed worker (`visible: true`). |
| `concurrency` | Cap parallel run fan-out. |
| `failFast` | For synchronous parallel runs, stop scheduling new siblings after the first failed result. |
| `cancelSiblingsOnFailure` | For synchronous parallel runs, abort already-running siblings after the first failed result; implies fail-fast scheduling. |
| `model` | Select a Pi model/provider for model-backed workers. Defaults to the agent frontmatter model, then the parent session's model. |
| `thinking` / `thinkingLevel` / `reasoningLevel` | Set the reasoning level. Defaults to the agent frontmatter, then the parent session's thinking level when the parent model is also inherited. |
| `speed` | `"fast"` or `"ultrafast"`: start the child with the `--fast` / `--ultrafast` Pi flag. An extension in the child must register that flag (an OpenAI fast-mode extension maps it to `service_tier` priority / ultrafast on models that offer it, e.g. ultrafast only on `openai-codex/gpt-6.2-sol`); without one the run fails (`Unknown option`) rather than running at the normal tier. Needs an out-of-process child: `auto` then picks `headless`, and `backend: "inline"` is refused (inline children never start extensions). Faster tiers use more of the provider's usage. May be set top-level or per task; omit for the normal tier. |
| `persistence` | `true`: start the child with the `--persistence` Pi flag. An extension in the child must register that flag (a Codex persistent-mode extension keeps a supported model, e.g. `openai-codex/gpt-6.3-astra`, working toward the goal under a long task deadline, and is inactive on other models, so set that model explicitly); without one the run fails (`Unknown option`) rather than running in the normal mode. Needs an out-of-process child: `auto` then picks `headless`, and `backend: "inline"` is refused (inline children never start extensions). Persistent children can run for hours and use much more of the provider's usage. May be set top-level or per task (a task's `false` overrides a top-level `true`); combines with `speed`. |
| `tools` | Tool allowlist. With a named agent this may only narrow agent-declared tools; it cannot expand authority. For agentless runs it sets the full tool allowlist. |
| `roleContext` | Add one-off role instructions without creating an agent file. |
| `agentScope` | Restrict agent lookup to `auto`, `global`, or `project`. |
| `confirmProjectAgents` | Defaults to `false`. Set `true` to require project-agent confirmation in interactive tool calls; code API calls with `true` reject project-local agents because they cannot prompt. |
| `systemPrompt` | Full system prompt override. When provided, it wins over any agent file prompt; named-agent frontmatter such as `tools`, `model`, and `thinking` may still apply. |
| `skills` | Additional Pi skill paths to load in the child. Omit to use normal ambient discovery; pass `[]` to disable child skills. |
| `extensions` | Additional Pi extension paths to load in the child. Omit to use normal ambient discovery; pass `[]` to disable child extensions. |
| `noExtensions` | Set `true` to disable ambient extension discovery while still loading every path in `extensions`. Omitted/`false` keeps additive discovery; `extensions: []` still disables child extensions. May be set top-level or per task. |
| `runsDir` | Safe relative artifact root under `cwd`; default `.pi/agent/runs`. |
| `correlationId` | Optional external trace label, e.g. a workflow run id. It has no scheduling or aggregation semantics. |
| `captureToolCalls` | Optional redacted debug telemetry for child tool calls. Defaults to `false`; when `true`, supported live event backends write completed tool call summaries as artifacts without full args/results or update streams. |
| `session` | Session continuity: `{ mode?: "fresh" \| "resume" \| "fork", runId?, keep? }`. See [Session continuity](#session-continuity). Top-level for single runs, `tasks[i].session` for parallel tasks. |
| `toolResultBudget` | Opt-in transcript hygiene for headless children (code API): `{ maxTotalChars }` caps cumulative retained tool-result characters. When a new tool result would exceed the budget, the oldest retained results are replaced with `[evicted tool result: <tool>, <n> chars]` placeholders (the newest result is never evicted); eviction counts land in `metadata.toolResultBudget`. On a context-length failure with at least one evictable result, the run evicts the oldest ~25% of retained tool-result chars and retries once (`metadata.contextRecovered`). Invalid values are ignored with a recorded warning. Default off; behavior without the option is unchanged. |

## Session continuity

Out-of-process child Pi sessions are kept by default on a best-effort basis, so a later run can continue them. If reserving the session store fails with `keep` omitted, the child runs with `--no-session` and reports disposition `unavailable` with reason `session_store_error`. Explicit `keep: true`, resume and fork still fail rather than silently losing continuity. Ordinary `auto` runs still default to inline and are ephemeral when `keep` is omitted. Request `session: { keep: true }` to require retention (`auto` selects headless, unless a higher-priority rule such as visibility selects tmux). Engine-kept sessions live outside Pi's own session folders, so they never appear in `/resume` or hijack `pi -c`:

```text
~/.pi/agent/subagent-sessions/<parent session id | safe hashed bucket | no-parent>/<runId>/
```

| Mode | Input | Behavior |
|---|---|---|
| fresh (default) | `session` omitted or `{ keep: false }` | New child. Out-of-process runs are kept with `--session-dir`/`--session-id`; `keep: false` uses `--no-session`. Inline is ephemeral. |
| resume | `{ mode: "resume", runId }` | Continues a finished run's kept session with `--session <file>`, reusing its agent, observed model, thinking, tools, prompt profile, sandbox and cwd. Explicit `sandbox` may override the inherited policy. Unspecified tools stay unspecified so Pi restores its transcript loadout. The `task` is sent as the next user turn with a fixed `Follow-up instruction:` lead-in, without the agent preamble. The result records `resumedFrom`; the session file and folder are shared along the resume chain. |
| fork | `{ mode: "fork" }` | Branches a request-time copy of the calling Pi session with `--fork <snapshot file>` (only complete JSONL lines are copied). Later parent turns cannot change a queued fork. The child sees inherited context up to its last completed turn (the in-flight tool call is not replayed). Cache sharing is best-effort (confirmed for Anthropic only): no `--no-context-files`, `--exclude-tools`, role system prompt, `--tools`, `--skills` or `--extensions`; the parent's model and thinking level are used. Role and boundary text go into a `<subagent_instructions>` block at the start of the task. An engine-owned child extension refuses `subagent` calls (the tool stays declared so the cache matches) and sets `prompt_cache_key` to the parent session id when the provider sends one. The result records the original parent path as `forkedFrom` and the copy as `forkSnapshot`. |

Rules:

- `runId` is only for resume; `keep: false` is only for fresh. A resume refuses overrides of the original agent, model, thinking, tools, system prompt, skills, extensions, speed or persistence; repeating either the original model selector or its observed provider/model identity is accepted. A fork refuses `agent`, `model`, `thinking`, `tools`, `systemPrompt`, `skills`, `extensions`, `noExtensions`, `speed`, `persistence` and `toolResultBudget`; use `roleContext` for task-local instructions.
- resume and fork need an out-of-process backend (headless or tmux) and no worktree. `auto` picks headless for resume, fork or explicit `keep: true` (including any parallel task). Explicit inline with any of those is a validation error. Omitted `keep` does not change backend selection; an inline run is simply ephemeral, as its metadata reports.
- resume requires a terminal source run whose kept session file still exists. Omit `cwd` to resume in the source run's recorded cwd (on the Pi tool path this ignores the host context cwd); an explicit `cwd` must match it, and a mismatch names the expected cwd. Fork requires a persisted parent session (`--no-session` parents cannot fork) in the same cwd. The Pi tool injects the parent session file, model and thinking level automatically; code API callers pass `parentSessionFile`.
- One run at a time per session: an exclusive lease (`.lease.json`) refuses a concurrent resume. A stale lease is reclaimed only when its owner and tracked children are proven dead; after the owner relinquishes cleanup, only the children need to be proven dead. The short mutation mutex has a finite, heartbeating stale timeout for crash recovery.
- Retention follows run pruning and locator expiry: a kept session lives until the last referencing run is pruned or its locator passes the prune threshold (default 30 days), never while the run is active or the session is leased. Locator expiry can delete the session while run records remain; a later resume then reports an expired/unavailable kept session.
- Results expose `sessionId` and `metadata.session` (`mode`, `keep`, `file`, `resumedFrom`/`forkedFrom`, `disposition`). Pending async results report known provenance but omit unconfirmed creation/attachment disposition.
- Fork siblings in one parallel call share a parent snapshot captured before scheduling starts. Unused snapshots are removed on cancellation or preparation failure.
- Session references remain provisional until run bookkeeping commits. Prune, locator cleanup and lease acquisition reconcile abandoned provisional reservations under the session lock.

```json
{ "agent": "worker", "task": "Fix the failing parser test.", "session": { "keep": true } }
{ "task": "Also handle the empty-input case.", "session": { "mode": "resume", "runId": "run_..." } }
{ "task": "Draft unit tests for the parser change we just discussed.", "session": { "mode": "fork" } }
```

Legacy code-API `sessionId` is independent of `session`: it still passes only `--session-id <id>`, using Pi's cwd session folder and the historical `created`/`resumed` disposition lookup. It does not create an engine session directory, lease or reference, and cannot be combined with `session`. It is not a model-tool argument: the Pi tool refuses `sessionId` both top-level and in `tasks[i]` (as it refuses any per-task key outside the tool schema) with a validation error.

Known continuity limitations:

- Fork cache sharing is confirmed for Anthropic only. In the openai-codex smoke test the first fork request had no cache hit; the client sends child-derived `session-id`/`x-client-request-id` headers even when the body cache key is rewritten. The server-side cause is unconfirmed.
- Resume configuration comes from `run.json` plus a content sidecar in the engine session directory (system prompt and agent definition), and is structurally validated, not tamper-protected. A workspace writer can alter that snapshot.
- A launcher crash between fork snapshot creation and run commit can leave an orphaned snapshot; there is no orphan-snapshot sweep. Each fork retains its own parent transcript copy (`fork-parent.jsonl`) for the session's lifetime.
- An unrecognized `run.json` shape reports an error rather than “not found” (including status, wait and resume).
- The child-writable session directory also contains lease/reference files; these are not an authority boundary against a malicious child.
- Forks use the ambient Pi profile, not a reproduction of the parent's CLI flags, runtime-only extensions or tool restrictions. Profile differences can change behavior and cache hits.

## Sandbox

```json
{
  "sandbox": true,
  "agent": "checker",
  "task": "Run a local check and report the artifact paths."
}
```

Rules:

- `sandbox: true` enables sandboxing with **no network access** (deny-all). `false` or `null` disables sandboxing. Omission disables it for fresh runs, but inherits the source policy on resume.
- `sandbox: { allowedDomains: [...] }` enables sandboxing with explicit network egress.
- Process-backed workers (`headless`, `tmux`) can be sandboxed.
- `inline + sandbox` fails validation because an in-process SDK worker cannot provide per-worker OS sandboxing.
- The public API intentionally does not expose sandbox engine selection yet.

### Sandbox network policy

The whole child Pi process runs inside the sandbox boundary, so the model API call itself needs network access. A sandboxed model-backed run must therefore allow its provider endpoint explicitly:

```json
{
  "sandbox": { "allowedDomains": ["api.anthropic.com"] },
  "agent": "implementer",
  "task": "Make the requested local change and run the checks."
}
```

Rules:

- Domains are bare hostnames (`api.anthropic.com`) or `*.example.com`-style wildcards. Protocols, paths, ports, and broad wildcards such as `*.com` are rejected.
- `deniedDomains` is not exposed; the policy is allow-only.
- `sandbox: true` keeps deny-all network. Use it for offline work: running local checks, formatting, builds against vendored dependencies.
- The effective `allowedDomains` are recorded in the result envelope (`result.sandbox.allowedDomains`) for audit.

Guidance:

- The caller decides per run, following least privilege: list the model provider endpoint the child will use, plus any extra domains the task itself needs (for example `github.com` or `*.npmjs.org` for installs).
- Do not sandbox open-ended research tasks; the domains they need cannot be enumerated in advance, and headless workers cannot prompt for approval. Use an unsandboxed worker with worktree isolation instead (filesystem safety without network limits).

## Workspaces and worktrees

There are three inputs for worktree isolation, in order of preference:

| Input | When to use |
|---|---|
| `worktree` | Primary switch. `true` to isolate; or a string path for an explicit worktree location. |
| `workspace` | Advanced. `"shared" \| "worktree" \| "auto"`, or `{ mode, path }` for an explicit path. |
| `worktreePolicy` | Advanced. `"auto" \| "required" \| "never"` to force or forbid isolation. |

Most calls only need `worktree`:

```json
{
  "worktree": true,
  "agent": "implementer",
  "task": "Make the requested local change in an isolated worktree."
}
```

Advanced forms:

```json
{ "workspace": "worktree" }
{ "workspace": { "mode": "worktree", "path": ".pi-subagent-worktrees/task-a" } }
{ "worktreePolicy": "required" }
```

The default workspace is `shared` for both single and parallel runs, so fanout works in any directory, including non-git workspaces. Parallel fanout is usually read-only (reviews, analysis); when parallel tasks mutate files, request worktree isolation explicitly so tasks do not write into the same checkout concurrently.

Explicit isolation requests (`worktree: true`, `workspace: "worktree"`, `worktreePolicy: "required"`) are never silently downgraded: in a non-git cwd they fail with a validation error instead of falling back to shared. Note that shared-workspace runs do not produce `worktree-status`/`worktree-diff` artifacts, so mutating tasks lose change-evidence capture without worktree isolation.

Worktree cleanup is managed:

```text
completed -> capture status/diff artifacts, then remove the worktree
failed/cancelled -> capture status/diff artifacts, keep the worktree for debugging
```

Worktree evidence is recorded in `result.json` under `workspace.worktreeCleanupStatus`, `workspace.worktreeStatusPath`, and `workspace.worktreeDiffPath`. The status/diff artifacts cover tracked and untracked changes but exclude Pi runtime state the child session writes inside the worktree (`.pi/agent/runs/**`, `.pi/workflows/index.json`, `.pi/workflows/index.lock`); other files under `.pi/` are reported like any other change.

Kept worktrees (from failed or cancelled runs) live in `.pi-subagent-worktrees/` **next to** the repository root, not inside it, and are never pruned automatically. To clean up after debugging:

```bash
git worktree list                      # inspect registered worktrees
rm -rf ../.pi-subagent-worktrees/<dir> # remove the kept checkout
git worktree prune                     # clear stale registrations
```

## Backend selection

Backend is optional. When omitted, the engine uses auto-selection:

| Input condition | Resolved backend |
|---|---|
| `visible: true` | `tmux` |
| sandbox enabled | `headless`, unless tmux/visible is explicit |
| `speed: "fast"` or `"ultrafast"` (single or any parallel task) | `headless` |
| `persistence: true` (single or any parallel task) | `headless` |
| worktree isolation requested (`worktree`, `workspace: "worktree"`, `worktreePolicy: "required"`, or `workspace: "auto"` with a sandbox) | `headless` |
| effective cwd (the `cwd` argument, or the extension context's cwd when the argument is omitted) is a directory other than the parent process cwd | `headless` |
| resume, fork or explicit `session.keep: true` (single or any parallel task) | `headless` |
| async (`async: true`, or `onComplete: "notify"`/`"detach"`) on the single-file (Bun-compiled) Pi binary, when the fallback below would be `inline` | `headless` |
| no rule above applies | user `defaultBackend` preference, otherwise `inline` |

Rules above apply to `auto`, in table order. Supported explicit backend values are `auto`, `inline`, `headless`, and `tmux`. Most users should omit `backend`. A user-only fallback preference can be set in `~/.pi/agent/pi-subagent.json` (override its path with `PI_SUBAGENT_PREFERENCES_PATH`):

```json
{ "defaultBackend": "headless" }
```

`defaultBackend` accepts `"inline"`, `"headless"` or `"tmux"`. It applies only when backend is auto and no visibility, sandbox, speed, persistence, isolation/cwd or explicit session need decides. It never overrides an explicit backend. Without the preference, normal single and parallel runs retain the engine's inline default. Use `visible: true` only when you want a tmux-backed visible worker.

The same file accepts `inheritParentModel` (default `true`). When `true`, a fresh run whose call and agent frontmatter select no `model` uses the parent session's model, and its thinking level unless the call or agent sets `thinking`. Set it to `false` to use Pi's configured defaults instead. See [Model controls](#model-controls).

`inline` runs the child session inside the parent Pi process and inherits the parent's ambient extensions. An extension that re-registers a built-in tool (for example a `bash` wrapper) binds that tool to the parent's process cwd, so inline cannot guarantee that tools operate inside a managed worktree or in another `cwd`. Auto-selection therefore uses `headless` for those requests, and an explicit `backend: "inline"` combined with a worktree request is rejected as a validation error instead of silently running against the shared checkout.

The single-file (Bun-compiled) `pi` binary embeds Pi's SDK in its own module graph. The engine imports it in-process (so inline runs still work), but a detached async worker is a plain script and cannot see that embedded SDK. On that binary, async runs that would fall back to `inline` therefore resolve to `headless` (a `defaultBackend` of `headless` or `tmux` is kept), and an explicit `backend: "inline"` with `async: true`, `onComplete: "notify"`, or `onComplete: "detach"` is rejected as a validation error. Helper scripts are launched with `BUN_BE_BUN=1` so the binary runs them as Bun, and the marker is stripped again before every child Pi starts. None of this changes behaviour on a Node install.

Child sessions load Pi's normal ambient extensions and skills by default, so package tools such as web access are available when enabled in Pi settings. Pass `noExtensions: true` with a non-empty `extensions` list for explicit-only extension loading, or pass `extensions: []` to disable all child extensions. Pass `skills: []` to disable child skills. Recursive subagent spawning is blocked by excluding the `subagent` tool in ordinary children; forks keep the declaration for cache compatibility but block calls through the fork-child extension.

## Agent definitions

When `agent` names a Pi agent markdown file, the engine injects that agent's body as system prompt context and inherits supported frontmatter such as `model`, `thinking`, and `tools`.

`tools` declared in the agent file are that agent's authority ceiling. Call-level `tools` may narrow the set, including `tools: []`, but cannot add tools the agent did not declare. If an agent file omits `tools`, call-level `tools` is rejected for that named agent; omit `tools` to use Pi's default surface.

For agentless model-backed runs, call-level `tools` can set the full tool allowlist. Use `tools: []` to run an agentless task with no tools.

`systemPrompt` is a full override for orchestrators that compile prompts themselves. When provided, it is passed as the final system prompt and no agent prompt is appended. If `agent` is also provided, the agent file is still loaded for approval and frontmatter policy (`tools`, `model`, `thinking`), but its body is not appended to the prompt.

Use `roleContext` for extra worker role instructions without creating a reusable agent file:

```json
{
  "roleContext": "Act as a strict release-readiness reviewer.",
  "task": "Review the current package metadata."
}
```

Agent lookup supports:

```text
~/.pi/agent/agents/*.md   # global agents
.pi/agents/*.md          # project-local agents
```

Use `agentScope` to constrain lookup:

```text
auto | global | project
```

Project-local agents are repository-controlled. The engine uses them without prompting by default; set `confirmProjectAgents:true` in interactive Pi sessions to require confirmation, or use `agentScope:"global"` to avoid project-local agents entirely.

## Model controls

Model-backed runs accept optional model controls:

```json
{
  "agent": "scout",
  "task": "Audit this repo.",
  "model": "kimi-coding/kimi-for-coding",
  "thinking": "xhigh"
}
```

Aliases:

```text
thinking | thinkingLevel | reasoningLevel
```

Supported thinking levels:

```text
off | minimal | low | medium | high | xhigh | max
```

`max` requires Pi 0.80.6 or newer. Pi clamps a level the selected model does not offer to the nearest supported one; for `max` that is the model's highest level.

These options may also be set per task in `tasks[]`.

Precedence for a fresh run is: the call argument, then the named agent's frontmatter, then the parent session's current model and thinking level. The parent thinking level is inherited only together with the parent model: when the call or agent selects a model, the thinking level comes from the call, the agent, or the model's `:<level>` suffix, otherwise Pi's default. The parent values are what the launching Pi session is already using; resume re-pins the model recorded in the resumed session, and fork always uses the parent model. Set `inheritParentModel: false` in `~/.pi/agent/pi-subagent.json` to ignore the parent values and fall back to Pi's configured model and thinking level.

Timeout notes:

- `timeoutMs` on a run is the worker execution deadline, not an end-to-end launch/cleanup SLA. If omitted, pi-subagent does not impose a run timeout. Headless execution starts its clock at the first process launch (including the ownership gate) and shares that deadline with its optional context-overflow recovery; a timeout or cancellation is not retried. Workspace/initial sandbox preparation and terminal cleanup/persistence can take additional time.
- `action:"wait"` uses `timeoutMs` as a polling deadline and defaults to 60 seconds. Its `status:"completed"` means polling reached a terminal run; check `snapshot.status` for run success/failure/cancellation.
- `onComplete:"notify"` observes terminal persistence using the requested execution timeout **plus a separate 24h observation allowance** (24h total when no runtime timeout is set). It must not stop at the worker's own timeout before startup/cleanup finishes. This parent-process monitor is best-effort: it does not kill the worker, survive parent exit, or offer a cancellation handle. Long-lived SDK embeddings should prefer `onComplete:"detach"` plus explicit status/wait polling.

## Artifacts

Runs write durable evidence under:

```text
.pi/agent/runs/
├── .locks/<run-id>.lock      # per-run mutation lock (directory), beside the run
└── <run-id>/
    ├── run.json
    ├── events.jsonl
    └── attempts/
        └── <attempt-id>/
            ├── result.json
            ├── worker.json
            ├── task.md
            ├── activity.json
            ├── system-prompt.md
            ├── stdout.log
            ├── stderr.log
            └── output.log
```

Run locks live in the hidden `.locks/` directory beside the run directories (earlier versions kept `run.lock` inside each run directory), so a lock stays a stable fence while its run directory is renamed or removed by `prune`. Two engine versions mutating the same run concurrently do not exclude each other; in practice a run is only ever mutated by the engine that launched it.

`worker.json` is the launch payload a detached worker reads once at startup. Long prompt strings are not inlined: the task text is stored in `task.md` and the compiled system prompt (when present) in `system-prompt.md`, and `worker.json` references them as `input.taskRef` / `input.systemPromptRef` with `{ path, bytes, sha256 }`. The worker resolves each reference from the payload's own directory and refuses a sidecar whose size or digest does not match, so the payload digest recorded by the durable launch barrier still binds the prompt bytes. Payloads written by earlier versions with inline `input.task` / `input.systemPrompt` remain valid and are accepted unchanged; a payload may not carry both forms of the same field. Callers that already persist the identical prompt bytes elsewhere may hard-link to these sidecars.

Every run keeps its task text in `task.md` (foreground runs write it when the attempt starts; detached workers write it with `worker.json`). While the child runs, the headless and inline backends keep `activity.json` current, at most once a second: the number of started, completed, and in-flight tool calls (`toolCalls`, `completedToolCalls`, `inFlightTools`), the latest tool's name (plus the `path` argument of the file tools `read`, `edit`, `write`, `ls`, `find`, `grep`), and the latest tool completion outcome (`lastOutcome: "ok" | "error"` plus `consecutiveErrors`, `lastErrorTool`, and a one-way normalized hash `lastErrorFingerprint` while consecutive tool errors are active, reset on success). Shell commands, search patterns, file content, raw error text, and other arguments are never recorded. Both files are for display and health monitoring (e.g. `/subagent panel`); tmux runs do not write `activity.json`.

`result.json` carries `metadata.provider`, `metadata.model`, `metadata.usage` (token/cost totals summed across the run's assistant messages), and `metadata.stopReason` on every backend; headless and tmux derive them from Pi's JSON event stream, inline from the SDK session's messages.

`run.json` also records the requested `agent` name, `model`, `thinking` level, `speed` tier and `persistence: true` when given (the model and thinking level may come from the agent definition); they are for display only (the activity widget and panel).

`run.json` records a `parentSessionId` field: the Pi session id of the session that launched the run, injected from the tool context (not a model-settable argument); programmatic `runSubagent()` callers may pass it explicitly. Consumers (e.g. status panels) can use it to scope a shared per-`cwd` runs directory to the session that owns each run. The field is omitted when no session id is available, and older records simply lack it.

Recent runs also write a small locator file under Pi's global subagent-run index. Locators older than `PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS` (default 30 days; a negative value disables pruning) are swept in the background the first time a process writes a locator, at most 500 per sweep, and again whenever the run panel lists the index. A locator contains `schemaVersion`, `runId`, absolute `cwd`, optional `runsDir`, optional `parentSessionId`, optional `correlationId`, optional `session` metadata (kept location and provenance), and `updatedAt`. It is an index rather than authoritative execution evidence and can become stale if the pointed-to run directory is moved or deleted; use `run.json`, `events.jsonl`, and attempt `result.json` for execution state. When the run record is missing, locator `session` metadata is also used for session cleanup, subject to root and lease checks. Malformed or non-terminal run records expire only the locator, leaving their sessions untouched.

Older `schemaVersion: 1` artifacts under `<run-id>/<task-id>/` are still readable for compatibility.

### Partial output and answer previews

Failed/cancelled runs keep already received assistant text in `output.log` when available and mark it with `metadata.outputPartial: true`. A headless/tmux tool-only message cannot erase the last nonblank assistant message used for failure recovery. Inline prompt rejection also preserves received text. This is **unverified partial output**, not a successful answer: `status` and `failureKind` stay failed/cancelled. Nothing is synthesized, no checkpoint/resume mechanism is introduced, and a run that emitted no assistant text may still have empty output. Text that never reached the engine is not recoverable.

Tool responses retain compact status and artifact references rather than raw logs. Terminal `run` results, terminal `wait` responses, and completion notification payloads can additionally contain:

```json
{ "answerPreview": { "text": "First part of the child answer…", "partial": false, "truncated": true } }
```

The preview is an on-demand UTF-8 prefix of that attempt's `output.log`, not a model-generated summary or a separately stored result. Reads are capped at 2 KiB of source text per preview, with an 8 KiB total source-text budget for synchronous parallel responses (JSON encoding adds overhead). `partial: true` identifies failed/cancelled or explicitly partial output; `truncated: true` means the artifact has more text. Read the referenced artifact for the full result. Missing/empty/unreadable, symlinked, or out-of-scope output is omitted without changing the outcome. Running responses, polling timeouts, and `status` polling do not include previews. The code API and persisted envelopes remain artifact-first; they do not add `answerPreview`.

## TUI monitor

```text
/subagent panel
```

The list shows one line per run: its state, agent, the first line of its task, and how long it ran (or how long ago it finished, and why it failed). Running runs come first, newest first, then finished runs, most recently updated first. Below the list, two lines preview the selected run: what it is doing now (the latest tool and the tool-call count from `activity.json`), its result's first line, or its error; and its model, thinking level and speed, plus tokens and cost once it finished.

`Enter` opens the selected run's detail: the task (first lines; `t` shows all of it), what it is doing now, the start of its result (`o` shows the whole `output.log`) or its error with the last `stderr.log` lines (`l` shows them all), the model line, and child-run counts when the run records any. `i` shows the run and attempt ids, backend, times, workspace, runs directory, worktree, artifact paths, dependency and the last events. `↑`/`↓` scroll a long view, `Space`/`b` (or `Ctrl+D`/`Ctrl+U`) page it and `g`/`G` (or `Home`/`End`) jump to its start or end (Pi keeps `PageUp`/`PageDown` for itself), `Esc` or `←` goes back, and `q` closes the panel. Views read at most 2 MB of a file. Shown text has terminal escapes and controls removed, a line rewritten with `\r` (a progress bar) shows its last state, and a binary file is named with its size instead of shown.

`Tab` (`Shift+Tab` backwards) switches between three scopes:

- this conversation (`session`): runs whose `run.json.parentSessionId` matches the current Pi session. This is the default when a session id is available.
- this workspace (`cwd`): runs under the current workspace's `.pi/agent/runs`, including legacy records that lack `parentSessionId`, plus runs the global index records for this workspace under a custom `runsDir` (for example `.pi/agent/runs/<batch>/<task>/`).
- all: the global locator index plus current-cwd legacy records.

The list shows all active runs plus recent finished runs only: 20 for this conversation or workspace, 50 for all. When older runs are hidden, the footer offers `m` to show more. The panel never renders raw `parentSessionId` values. List rows read the first 4 KB of each run's `task.md`; the other files are read for the selected run only.

The panel refreshes live every 1.5s, including the open detail or file view of a running run. Switching scope shows that scope's last load at once (or `Loading …` the first time) and never the previous scope's rows; `m` re-projects the loaded data without reading the disk. Between refreshes the panel reuses parsed index locators and finished indexed runs while every file a row is built from (`run.json`, `events.jsonl`, attempt `result.json`) is unchanged by its stat fingerprint, and active runs are always re-read. Press `r` to re-read everything; the live refresh also bypasses the cache at least every 30s per scope and backs off while loads are slow.

In the interactive TUI, a below-editor activity widget shows the current session's running runs and runs that finished in the last 30s as one summary line. It also picks up runs that another process started for this session (for example a detached `subagent-dispatch` coordinator): it watches the run index and, as a fallback, checks recently created run ids every few seconds. With the editor empty and focused, `↓` selects its line and `Enter` opens `/subagent panel`: the run's detail when the line shows one run, otherwise the list with the first shown run (oldest running first, then the most recently finished) selected; closing the panel returns to the editor. `Esc` on the selected line returns to the editor, and any other key reaches the editor. The selected line is shared with other extensions' below-editor widgets that use the same process-wide record (`Symbol.for("pi.belowEditorFocus.v1")`, see `src/below-editor-focus.ts`; agent-workflow's runs widget, rank 200, sits under this one, rank 100): `↓`/`↑` on a selected line move to the next or previous line, `↑` past the first returns to the editor, and `Enter` opens only the selected widget. The widget follows runs this Pi process starts for the session (from their run locator writes) plus, once at session start, this session's runs created in the last 24h; it never scans the whole run index on a timer. It re-reads only those runs every 1.5s while a `subagent` tool call is in flight or it has runs to show, and installs nothing outside the TUI. `/subagent widget off` turns it off, `/subagent widget on` turns it back on, and `/subagent widget` toggles; the choice applies at once and is saved as `widget` in `~/.pi/agent/pi-subagent.json` (override the path with `PI_SUBAGENT_PREFERENCES_PATH`).

Stale or malformed locators are skipped. Active runs whose process metadata is dead and whose heartbeat/update timestamp is stale are rendered read-only as failed ("stopped responding"; failure `stale` under `i`), and so is a run whose `run.json` still says it is active after every attempt it recorded as active was found dead; the panel does not mutate run records. It may prune old stale locator pointers only, never session files; use `action:"reconcile"` to repair local registry state from durable artifacts when possible.

The panel is for human inspection; existing-run tool actions remain the programmatic interface.

## Environment variables

Operator-facing:

| Variable | Default | Effect |
|---|---|---|
| `PI_SUBAGENT_RUN_INDEX_DIR` | `~/.pi/agent/subagent-runs` | Directory for the global run-locator index used to resolve a `runId` without `cwd`. |
| `PI_SUBAGENT_RUN_LOCATOR_PRUNE_AFTER_MS` | 30 days | Age after which locators are swept (background sweep on locator writes and when the panel lists runs). Negative disables pruning. |
| `PI_SUBAGENT_SESSION_ROOT` | `~/.pi/agent/subagent-sessions` | Root for kept child sessions (see [Session continuity](#session-continuity)). |
| `PI_SUBAGENT_HEARTBEAT_MS` | `5000` | Durable-worker heartbeat interval written to the attempt record; reconciliation treats missing heartbeats as liveness evidence. |
| `PI_SUBAGENT_EVENT_READ_CACHE_MAX` | `64` | Maximum `events.jsonl` files kept in the in-process read cache used by status/wait/panel. `0` disables the cache. |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi's agent directory; the sandbox grants write access to exactly its `settings.json.lock`, `auth.json.lock`, and `trust.json.lock`. |

Internal (set by the engine for its own child processes; do not set by hand):

| Variable | Set by | Purpose |
|---|---|---|
| `PI_SUBAGENT_DURABLE_WORKER_BINDING_JSON` | async launcher | Binds a durable worker to its run/attempt; stripped from tmux child environments. |
| `PI_SUBAGENT_PI_PACKAGE_ROOT` | async launcher | Pi package root of the launching host, so an inline run in the durable worker loads the host's Pi SDK even when `pi` on `PATH` is a wrapper script. |
| `PI_SUBAGENT_TMUX_OWNERSHIP_TOKEN` | tmux runner | Ownership token verified before a tmux session is signalled. |
| `PI_SUBAGENT_TOOL_RESULT_BUDGET_MAX_CHARS`, `…_STATE_PATH`, `…_FORCE_EVICT_FRACTION` | headless runner | Carries the `toolResultBudget` option and context-recovery state into the headless child. |

Test-only seams (used by `npm run validate`; no effect in normal operation unless set):

| Variable | Purpose |
|---|---|
| `PI_SUBAGENT_DURABLE_WORKER_START_DELAY_MS` | Delays worker execution start so interrupt checks can race it. |
| `PI_SUBAGENT_DURABLE_WORKER_TERMINAL_WRITE_DELAY_MS` | Delays the worker's terminal write to exercise late-commit paths. |
| `PI_SUBAGENT_PANEL_NOW_MS` | Fixes the panel's notion of "now" for deterministic rendering. |
| `PI_SUBAGENT_CHECK_MODEL`, `PI_SUBAGENT_CHECK_THINKING` | Pins model-backed integration scenarios to a provider/model and thinking level; static payload checks always use an offline fixture. |
| `PI_SUBAGENT_OFFLINE_CHECK` | Set to `1` by the check preload by default, including individual checks: refuses real inline SDK imports (test fakes still work); the preload also installs a refusing `pi` fallback on PATH. |
| `PI_SUBAGENT_OFFLINE_BIN` | Internal preload marker inherited by check subprocesses so they retain the same refusing PATH fallback. |

## Development validation

In this source checkout:

```bash
npm install --legacy-peer-deps   # peer deps (pi-coding-agent) are required for typecheck
npm run check                    # typecheck + static checks
npm run check:all                # plus SDK-local and model integration checks (needs model auth)
npm run validate
npm pack --dry-run --json
```

`check:static` is fully offline: session/payload executions use a fake `pi`, and unexpected real inline SDK or CLI execution fails closed. Pure host-package resolution stays in the static suite. The installed-SDK compatibility, host/worker execution and loopback-provider checks are separate in `npm run check:sdk-local`, required by `release:check` and `check:all`. Individual SDK checks prove offline refusal; only the SDK-local aggregate and model/integration suites explicitly opt out (`PI_SUBAGENT_ALLOW_LOCAL_SDK_CHECK=1`). No model credentials are needed for static checks.

Runtime `check:*` scripts preload `test/support/isolate-run-index.mjs`, which points `PI_SUBAGENT_RUN_INDEX_DIR` at a per-process temp directory so checks never write locators into your real `~/.pi/agent/subagent-runs`. Run a single check through npm (`npm run check:panel`), or preload it yourself when invoking node directly: `node --import ./test/support/isolate-run-index.mjs ./test/checks/panel.mjs`.
