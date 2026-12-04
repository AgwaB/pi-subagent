import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Keep parent tool declarations intact for cache sharing, but refuse recursion. */
export default function forkChildExtension(pi: ExtensionAPI): void {
	const parentSessionId = process.env.PI_SUBAGENT_FORK_PARENT_SESSION_ID;
	pi.on("tool_call", (event) => {
		if (event.toolName === "subagent") return {
			block: true,
			reason: "Forked subagents cannot launch or orchestrate other subagents. Finish only the assigned task.",
		};
		return undefined;
	});
	pi.on("before_provider_request", (event) => {
		const payload: unknown = event.payload;
		if (parentSessionId !== undefined && typeof payload === "object" && payload !== null &&
			!Array.isArray(payload) && "prompt_cache_key" in payload &&
			typeof payload.prompt_cache_key === "string" && payload.prompt_cache_key.length > 0) {
			// Match pi-ai's clampOpenAIPromptCacheKey (Unicode code points, not UTF-16 units).
			(payload as Record<string, unknown>).prompt_cache_key = Array.from(parentSessionId).slice(0, 64).join("");
		}
	});
}
