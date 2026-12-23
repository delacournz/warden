import type { Scope } from "../../core/api/device.api.ts";

export const VIEW_ONLY_REASON = "View-only session: conditions can't be changed here.";
export const REFUSED_REASON = "The warden running this device can't set conditions from the viewer. Update it there.";
export const NO_LIVE_REASON = "Waiting for live input.";
export const NO_CONDITIONS_REASON = "This device has no conditions the viewer can read or set.";

/** What decides whether the Tools panel may change conditions, and whether the device is asked for them. */
export type ToolsGate = {
	scope: Scope;
	/** the device stream refused a condition frame: its warden predates them */
	refused: boolean;
	/** the stream availability reason (`actionAvailability`), null when live */
	unavailable: string | null;
	liveReady: boolean;
	/** false for a session kind without conditions (its `answers` is null): nothing will ever answer a query */
	hasConditions: boolean;
};

/** Why the panel can't change anything right now; null when it can. */
export function toolsDisabledReason(g: ToolsGate): string | null {
	if (g.scope === "view") return VIEW_ONLY_REASON;
	if (!g.hasConditions) return NO_CONDITIONS_REASON;
	if (g.refused) return REFUSED_REASON;
	if (g.unavailable) return g.unavailable;
	if (!g.liveReady) return NO_LIVE_REASON;
	return null;
}

/** Whether to ask the device for its conditions: live drive input, a kind that has them, and no refusal. */
export function canQueryConditions(g: ToolsGate): boolean {
	return g.liveReady && g.scope === "drive" && g.hasConditions && !g.refused;
}
