import { useCallback, useEffect, useRef, useState } from "react";
import { DeviceError } from "../../core/api/device.api.ts";
import { dashboardStatus, listLeases, watchEvents } from "./dashboard.api.ts";
import type { Os } from "./places.ts";
import { type AppOwner, isWatchEnded, parseSessions, type Session } from "./sessions.ts";

/** Debounce for a burst of events (a claim writes requested, queued, granted). */
const REFRESH_DEBOUNCE_MS = 250;
/** `warden events --follow` stopped: try again after this. */
const RESUBSCRIBE_MS = 2_000;
/** Safety net and the ages/staleness: `ls` again this often even when no event came. */
const POLL_MS = 10_000;

export type SessionsState =
	| { kind: "loading" }
	| { kind: "no-cli"; os: Os }
	| { kind: "error"; message: string }
	| { kind: "ready"; sessions: Session[]; os: Os };

/**
 * Every device lease on this machine, live: `warden ls --json` on start, again after each `warden events --follow`
 * event (debounced) and every 10 s. A claim or release from any terminal or agent shows within a second; a lease whose end is
 * not logged as an event (a host lease, one never granted) on the next 10 s read.
 */
export function useSessions(): { state: SessionsState; refresh: () => void } {
	const [state, setState] = useState<SessionsState>({ kind: "loading" });
	const app = useRef<(AppOwner & { os: Os }) | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const load = useCallback(async () => {
		const me = app.current;
		if (me === null) return;
		try {
			const doc = await listLeases();
			setState({ kind: "ready", sessions: parseSessions(doc, me, Date.now()), os: me.os });
		} catch (e) {
			if (e instanceof DeviceError && e.code === "CLI_MISSING") setState({ kind: "no-cli", os: me.os });
			else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
		}
	}, []);

	const refresh = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			timer.current = null;
			void load();
		}, REFRESH_DEBOUNCE_MS);
	}, [load]);

	useEffect(() => {
		let cancelled = false;
		let resubscribe: ReturnType<typeof setTimeout> | null = null;
		const subscribe = () => {
			if (cancelled) return;
			watchEvents((event) => {
				if (cancelled) return;
				if (isWatchEnded(event)) resubscribe = setTimeout(subscribe, RESUBSCRIBE_MS);
				else refresh();
			}).catch(() => {
				if (!cancelled) resubscribe = setTimeout(subscribe, RESUBSCRIBE_MS);
			});
		};
		// Until a `warden` is found, every poll asks again: installing the CLI (then `warden desktop`) while the
		// window is open must start the event watch too, not just the 10 s `ls`.
		let subscribed = false;
		const connect = () =>
			dashboardStatus().then(
				(status) => {
					if (cancelled || subscribed) return;
					app.current = status;
					if (!status.found) {
						setState({ kind: "no-cli", os: status.os });
						return;
					}
					subscribed = true;
					void load();
					subscribe();
				},
				(e: unknown) => {
					if (!cancelled) setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
				}
			);
		void connect();
		const poll = setInterval(() => {
			if (subscribed) void load();
			else void connect();
		}, POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(poll);
			if (resubscribe !== null) clearTimeout(resubscribe);
			if (timer.current !== null) clearTimeout(timer.current);
		};
	}, [load, refresh]);

	return { state, refresh };
}
