import type { Api, Model } from "@earendil-works/pi-ai";
import { DEFAULT_COMPACTION_POLICY, type HarnessSettings } from "@earendil-works/pi-durable";

/** How often streamed partials are committed; Telegram shows about one edit per second anyway. */
export const PARTIAL_INTERVAL_MS = 300;

type ModelWindow = Pick<Model<Api>, "provider" | "id" | "contextWindow">;

/** PI_CONTEXT_CAP is a ceiling on context use; the reserve must be relative to the request's model. */
export function createSettings(
	options: { contextCap?: number; models?: readonly ModelWindow[] } = {},
): HarnessSettings {
	const { contextCap, models = [] } = options;
	return {
		progress: { partialIntervalMs: PARTIAL_INTERVAL_MS, outputIntervalMs: 500 },
		// The staff-lane action-intent scoping relies on one follow-up input per run; pin explicitly rather than assuming defaults.
		followUpMode: "one-at-a-time",
		// Per-minute provider limits need a longer window: 5/10/20/40/60 seconds.
		retry: { enabled: true, maxRetries: 5, baseDelayMs: 5000, maxAgentDelayMs: 60000 },
		...(contextCap === undefined ? {} : { compaction: { modelOverrides: modelCompaction(contextCap, models) } }),
	};
}

function modelCompaction(cap: number, models: readonly ModelWindow[]) {
	const overrides: Record<string, ReturnType<typeof cappedCompaction>> = {};
	for (const { provider, id, contextWindow } of models) {
		if (cap < contextWindow) overrides[`${provider}/${id}`] = cappedCompaction(cap, contextWindow);
	}
	return overrides;
}

/** Blocking at the cap, background at most a quarter below it, retained tail below both thresholds. */
function cappedCompaction(cap: number, window: number) {
	return {
		reserveTokens: window - cap,
		keepRecentTokens: Math.min(DEFAULT_COMPACTION_POLICY.keepRecentTokens, Math.floor(cap / 3)),
		backgroundTokens: Math.min(DEFAULT_COMPACTION_POLICY.backgroundTokens, Math.floor(cap / 4)),
	};
}
