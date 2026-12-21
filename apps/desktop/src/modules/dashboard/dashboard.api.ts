import { Channel } from "@tauri-apps/api/core";
import { call, type Platform } from "../../core/api/device.api.ts";

/** The dashboard's commands (`src-tauri/src/dashboard/commands.rs`): each runs the `warden` CLI. */

export type DashboardStatus = { found: boolean; pid: number };

export const dashboardStatus = () => call<DashboardStatus>("dashboard_status");

/** `warden ls --json`, as printed. */
export const listLeases = () => call<unknown>("dashboard_leases");

/** `warden events --follow --json`: each event, then `{watch:"ended"}` when it stops. */
export function watchEvents(onEvent: (event: unknown) => void): Promise<void> {
	const channel = new Channel<unknown>();
	channel.onmessage = onEvent;
	return call<void>("dashboard_watch", { onEvent: channel });
}

/** Claim one device and open it with `warden view --release`: closing its window releases it. */
export const startSession = (platform: Platform) => call<unknown>("dashboard_claim", { platform });

export const viewSession = (leaseId: string) => call<void>("dashboard_view", { leaseId });

export const releaseSession = (leaseId: string) => call<unknown>("dashboard_release", { leaseId });
