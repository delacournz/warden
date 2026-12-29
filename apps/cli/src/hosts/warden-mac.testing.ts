import type { ExecResult } from "@delacour/warden-core/exec";
import type { FakeServer } from "../remote/api.testing";
import { relayFailureLine } from "./relay-dial";
import { MAC_DRAINING } from "./warden-mac";

/** Warden Macs as the fake API sends them, and the relay turning a claim on one away. */

export const runnerRow = (name: string, more: Record<string, unknown> = {}) => ({
	id: `h-${name}`,
	name,
	status: "online",
	policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
	...more,
});

/** `warden-mac-<n>`; its instance is `i<n>` unless `managed` says another. */
export const macRow = (state: string, n = 1, managed: Record<string, unknown> = {}) =>
	runnerRow(`warden-mac-${n}`, {
		status: state === "online" ? "online" : "pending",
		provider: "managed",
		managed: { instanceId: `i${n}`, state, ...managed },
	});

export const macAcquired = (status: number, state: string, n = 1) => ({
	status,
	body: { host: macRow(state, n), instance: { id: `i${n}`, state, readyEtaS: 90 } },
});

export const relayRefuses = (message: string = MAC_DRAINING): ExecResult => ({
	exitCode: 255,
	stdout: "",
	stderr: relayFailureLine({ kind: "relay", message }),
});

export const acquires = (server: FakeServer) => server.calls.filter((c) => c.path === "/v1/runners/acquire");

/** The login a command needs to reach `server`. */
export const signedInTo = (server: FakeServer): Record<string, string> => ({
	WARDEN_API_URL: "https://api.warden.test",
	WARDEN_TOKEN: server.token,
});
