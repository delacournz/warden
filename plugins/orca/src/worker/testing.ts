import type { Exec, ExecResult } from "../exec";
import type { AgentLease } from "./leases";

export const NOW = 1_800_000_000_000;

export function lease(over: Partial<AgentLease> = {}): AgentLease {
	return {
		leaseId: "l_1",
		platform: "ios",
		deviceId: "UDID-1",
		name: "warden-iphone-17-1",
		physical: false,
		owner: { kind: "session", sessionId: "s1" },
		expiry: { kind: "at", at: NOW + 60_000 },
		...over,
	};
}

/** Answers by the first entry whose key the joined argv contains; anything else is "not found". */
export function fakeExec(
	answers: Record<string, Partial<ExecResult> | (() => Partial<ExecResult>)>,
	calls: string[] = []
): Exec {
	return async (argv) => {
		const line = argv.join(" ");
		calls.push(line);
		for (const [key, answer] of Object.entries(answers)) {
			if (!line.includes(key)) continue;
			return { code: 0, stdout: "", stderr: "", ...(typeof answer === "function" ? answer() : answer) };
		}
		return { code: 127, stdout: "", stderr: "not found" };
	};
}
