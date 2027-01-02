import { Channel } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { call, type Platform } from "../../core/api/device.api.ts";
import type { Os, Place } from "./places.ts";
import type { Session } from "./sessions.ts";

/** The dashboard's commands (`src-tauri/src/dashboard/commands.rs`): each runs the `warden` CLI. */

/** `session`: the owner id of this app's leases where its pid cannot be one (the CLI runs in WSL), else null. */
export type DashboardStatus = { found: boolean; pid: number; session: string | null; os: Os };

export const dashboardStatus = () => call<DashboardStatus>("dashboard_status");

/** `warden ls --json`, as printed. */
export const listLeases = () => call<unknown>("dashboard_leases");

/** `warden events --follow --json`: each event, then `{watch:"ended"}` when it stops. */
export function watchEvents(onEvent: (event: unknown) => void): Promise<void> {
	const channel = new Channel<unknown>();
	channel.onmessage = onEvent;
	return call<void>("dashboard_watch", { onEvent: channel });
}

/** `{ hosts: <warden host ls --json>, billing: <warden billing --json> | null }` (`parsePlaces`). */
export const listPlaces = () => call<unknown>("dashboard_places");

/** Claim one device at `place`, telling `onProgress` what the CLI says meanwhile, and open it with `warden view --release`: closing its window asks; ending without an answer releases it. */
export function startSession(platform: Platform, place: Place, onProgress: (line: string) => void): Promise<unknown> {
	const channel = new Channel<string>();
	channel.onmessage = onProgress;
	return call<unknown>("dashboard_claim", { platform, place, onProgress: channel });
}

/**
 * Open (or focus) a lease's window. `release` for a session the dashboard took: the new view takes over the one
 * `startSession` opened, so without it a view that ends with no answer would no longer release the lease.
 */
export const viewSession = (s: Session) =>
	call<void>("dashboard_view", { leaseId: s.id, release: s.mine, local: !s.host && !s.hosted });

/** Each `warden view` started here that could not show its device, with why: it opens no window. */
export const onViewFailed = (say: (why: string) => void): Promise<UnlistenFn> =>
	listen<string>("dashboard:view-failed", (e) => say(e.payload));

export const releaseSession = (leaseId: string) => call<unknown>("dashboard_release", { leaseId });
