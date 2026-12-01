/**
 * The two paths an action can take. `live` is the session kind's frame transport (`LiveInput` in
 * `device-actions.ts`: `InputFrame`s, today the provider's input socket, later a WebRTC data
 * channel); `http` is its request transport (`DeviceApi`: one command per action). The kind hands
 * both to the window through `SessionUi` (`stream/session-ui.ts`).
 */
export type Transport = "live" | "http";

/**
 * Which path carries an action. A gesture already in flight keeps the path it started on (`pinned`),
 * so a socket that drops mid-press never splits one touch across both; otherwise live when the
 * input socket is ready, HTTP when it is not.
 */
export function selectTransport(ready: boolean, pinned?: Transport | null): Transport {
	if (pinned) return pinned;
	return ready ? "live" : "http";
}
