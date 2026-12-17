import { resolve } from "node:path";
import type { ResolveOutput, ResolvedBackend } from "./constants.ts";
import { validateResolveInput } from "./validation.ts";
import { resolveWorktreeIntent } from "../workspace/intent.ts";
import { readPreferences } from "../preferences.ts";
import { isBunCompiledHost } from "../shell-environment.ts";

function completed(backend: ResolvedBackend): ResolveOutput {
  return { backend, status: "completed" };
}

function failed(error: string, backend: ResolvedBackend): ResolveOutput {
  return { backend, status: "failed", failureKind: "validation", error };
}

/**
 * Inline execution runs the child session inside the parent process and
 * inherits the parent's ambient extensions. An extension that re-registers a
 * built-in tool binds it to the parent's process cwd, so inline cannot
 * guarantee that tools operate in an isolated worktree or in any cwd other
 * than the process cwd. Worktree isolation therefore requires an
 * out-of-process backend.
 */
function requiresOutOfProcessBackend(input: { cwd?: string } & Parameters<typeof resolveWorktreeIntent>[0]): "worktree" | "cwd" | undefined {
  if (resolveWorktreeIntent(input) === "worktree") return "worktree";
  if (typeof input.cwd === "string" && resolve(input.cwd) !== resolve(process.cwd())) return "cwd";
  return undefined;
}

export function resolveBackend(raw: unknown = {}): ResolveOutput {
  const validated = validateResolveInput(raw);
  if (!validated.ok) return validated.failure;

  const input = validated.input;
  const requested = input.backend ?? "auto";
  const isolation = requiresOutOfProcessBackend(input);

  if (requested === "inline" && isolation === "worktree") {
    return failed(
      "inline execution cannot isolate a worktree: it shares the parent process and its extensions, so tools would run in the parent cwd. Use backend headless or tmux, or drop the worktree request.",
      "inline",
    );
  }
  // Inline children never get session_start, so an extension cannot act on --fast/--ultrafast.
  const speed = input.speed ?? input.tasks?.find((task) => task.speed !== undefined)?.speed;
  if (requested === "inline" && speed !== undefined) {
    return failed(
      `speed "${speed}" needs an out-of-process child: inline sessions do not start extensions, so the --${speed} flag would not apply. Use backend headless (or auto) or tmux.`,
      "inline",
    );
  }
  // The same holds for --persistence.
  const persistence = input.persistence === true || input.tasks?.some((task) => task.persistence === true) === true;
  if (requested === "inline" && persistence) {
    return failed(
      "persistence needs an out-of-process child: inline sessions do not start extensions, so the --persistence flag would not apply. Use backend headless (or auto) or tmux.",
      "inline",
    );
  }
  // A durable async run executes in a detached worker, which is a plain script
  // rather than the Pi host. The compiled single-file binary embeds the SDK in
  // the host only, so inline is impossible there even though it works in-process.
  const asyncRequested =
    input.async === true ||
    input.onComplete === "detach" ||
    input.onComplete === "notify";
  if (requested === "inline" && asyncRequested && isBunCompiledHost()) {
    return failed(
      "async subagents need an out-of-process backend on the single-file pi binary: the durable worker is not the Pi host, so the inline SDK is unavailable there. Use backend headless (or auto) or tmux.",
      "inline",
    );
  }
  if (requested !== "auto") return completed(requested);

  if (input.visible) return completed("tmux");
  if (input.sandbox) return completed("headless");
  if (speed !== undefined || persistence) return completed("headless");
  if (isolation !== undefined) return completed("headless");
  // Omitted keep is best-effort retention; only an explicit session need forces a child process.
  const needsSession = (session: typeof input.session) => session?.keep === true || session?.mode === "resume" || session?.mode === "fork";
  if (needsSession(input.session) || input.tasks?.some((task) => needsSession(task.session))) return completed("headless");
  const preferred = readPreferences().defaultBackend;
  // Async auto runs also go out of process on a compiled host; an inline (or
  // absent) preference falls back to headless, an out-of-process one is kept.
  if (asyncRequested && isBunCompiledHost() && (preferred ?? "inline") === "inline") return completed("headless");
  return completed(preferred ?? "inline");
}
