import { expect, test } from "bun:test";
import type { ExecResult } from "../exec";
import { fakeExec } from "./testing";
import { claimEnv, hasLiveViews, heartbeat, queuePlace, releaseAndShutDown } from "./warden-commands";

const warden = { argv: ["/bin/warden"], version: "1" };
const deps = (answers: Record<string, Partial<ExecResult>>, calls: string[] = []) => ({
	exec: fakeExec(answers, calls),
	env: {},
});

test("heartbeat and release name one lease", async () => {
	const calls: string[] = [];
	const both = deps({ heartbeat: {}, release: { stdout: `{"released":["l_1"],"notes":[]}` } }, calls);
	expect(await heartbeat(both, warden, "l_1")).toEqual({ success: true, data: null });
	expect(await releaseAndShutDown(both, warden, "l_1")).toEqual({ success: true, data: { notes: [] } });
	expect(calls).toEqual(["/bin/warden heartbeat l_1 --json", "/bin/warden release l_1 --shutdown --json"]);
});

test("a refusal carries warden's words; notes say what it left running", async () => {
	expect(await releaseAndShutDown(deps({ release: { code: 1, stderr: "no lease for l_1\n" } }), warden, "l_1")).toEqual(
		{
			success: false,
			error: "no lease for l_1",
		}
	);
	const left = deps({ release: { stdout: `{"released":["l_1"],"notes":["left it running"]}` } });
	expect(await releaseAndShutDown(left, warden, "l_1")).toMatchObject({ data: { notes: ["left it running"] } });
});

test("a start's place in the boot queue, found by its label", async () => {
	const row = (label: string, position: number | null) => ({ label, position, reason: "ram-budget" });
	const queue = { stdout: JSON.stringify({ queue: [row("other", 1), row("orca-1", 2), row("orca-2", null)] }) };
	expect(await queuePlace(deps({ queue }), warden, "orca-1")).toEqual({ position: 2 });
	expect(await queuePlace(deps({ queue }), warden, "orca-2")).toEqual({});
	expect(await queuePlace(deps({ queue }), warden, "orca-3")).toBeUndefined();
	expect(await queuePlace(deps({ queue: { code: 1 } }), warden, "orca-1")).toBeUndefined();
});

test("a claim carries the agent's id, or none, and is never taken for a CI run", () => {
	const env = { HOME: "/h", CI: "1", GITHUB_ACTIONS: "true" };
	expect(claimEnv(env, "s1")).toEqual({ HOME: "/h", WARDEN_SESSION_ID: "s1" });
	expect(claimEnv(env, undefined)).toEqual({ HOME: "/h" });
});

test("a warden has live views when its own help says so: an older one shows its command list and ends well", async () => {
	const says = (stdout: string, code = 0) => hasLiveViews(deps({ "stream --help": { stdout, code } }), warden);
	const usage = "Usage: warden stream [options] <leaseId>\n\nOptions:\n";
	expect(await says(`${usage}  --watch  read-only\n  --force  also open a lease a user holds`)).toBe(true);
	expect(await says(`${usage}  --watch  read-only`)).toBe(false);
	expect(await says("Usage: warden [options] [command]\n\n  release  --force")).toBe(false);
	expect(await says(`${usage}  --force`, 1)).toBe(false);
});
