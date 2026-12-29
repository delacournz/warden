import { beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClaimRun, runClaim } from "./claim-runner";

/** Git-ignored and reused by every run. */
const dir = join(import.meta.dir, "../../dist/test/claim-runner");
const FILES = ["log", "lease", "room", "up", "broken", "claim.pid", "claim.ppid", "release.ppid"];
const at = (name: string) => join(dir, name);
const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
const pidIn = (name: string) => Number(read(name));
const touch = (...names: string[]) => {
	for (const name of names) writeFileSync(at(name), "");
};
const alive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};
async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(25);
	expect(done()).toBe(true);
}

/** A warden that queues until `room` exists, then holds a lease (the file `lease`) and boots until `up` exists. */
const WARDEN = `#!/bin/bash
cd "${dir}"
cmd=$1; shift
echo "$cmd $* session=$WARDEN_SESSION_ID" >> log
case "$cmd" in
claim)
  echo $PPID > claim.ppid; echo $$ > claim.pid
  if [ -f broken ]; then echo "booting" >&2; echo "✖ warden claim: no AVD matches" >&2; exit 1; fi
  while [ ! -f room ]; do sleep 0.02; done
  echo "$3" > lease
  while [ ! -f up ]; do sleep 0.02; done
  echo '{"leases":[{"leaseId":"l_1","udid":"UDID-1","name":"warden-iphone-17-1"}]}' ;;
ls) if [ -f lease ]; then echo "{\\"leases\\":[{\\"label\\": \\"$(cat lease)\\"}]}"; else echo '{"leases":[]}'; fi ;;
release) echo $PPID > release.ppid; rm -f lease ;;
esac
`;
const start = (sessionId?: string): ClaimRun =>
	runClaim({
		warden: [at("warden")],
		platform: "ios",
		label: "orca-1",
		cwd: dir,
		env: { PATH: process.env.PATH, ...(sessionId ? { WARDEN_SESSION_ID: sessionId } : {}) },
	});

beforeEach(() => {
	mkdirSync(dir, { recursive: true });
	for (const name of FILES) rmSync(at(name), { force: true });
	writeFileSync(at("warden"), WARDEN);
	chmodSync(at("warden"), 0o755);
});

test("a kept claim leaves its lease, and no process whose pid could hold it past its TTL", async () => {
	touch("room", "up");
	const run = start("s1");
	expect(await run.result).toEqual({
		success: true,
		data: { leaseId: "l_1", deviceId: "UDID-1", name: "warden-iphone-17-1" },
	});
	expect(read("log")).toBe("claim ios --label orca-1 --ttl 30m --json session=s1\n");
	expect(pidIn("claim.ppid")).toBe(run.pid ?? 0);
	run.keep();
	await run.over;
	expect(existsSync(at("lease"))).toBe(true);
	expect(alive(run.pid ?? 0)).toBe(false);
});

test("dropped while queued: the claim is killed before it holds anything", async () => {
	const run = start();
	await until(() => pidIn("claim.pid") > 0);
	run.drop();
	await run.over;
	expect(alive(pidIn("claim.pid"))).toBe(false);
	expect(existsSync(at("lease"))).toBe(false);
});

test("dropped while booting: the boot finishes, then the same owner gives the device back", async () => {
	touch("room");
	const run = start();
	await until(() => existsSync(at("lease")));
	run.drop();
	await Bun.sleep(300);
	expect(read("log")).not.toContain("release");
	touch("up");
	await run.over;
	expect(existsSync(at("lease"))).toBe(false);
	expect(read("log")).toContain("release --mine --label orca-1 --shutdown --json");
	expect(pidIn("release.ppid")).toBe(pidIn("claim.ppid"));
});

test("dropped after it finished, but before it was kept, it is undone too", async () => {
	touch("room", "up");
	const run = start();
	await run.result;
	run.drop();
	await run.over;
	expect(existsSync(at("lease"))).toBe(false);
});

test("a failed claim passes warden's own words on", async () => {
	touch("broken");
	const run = start();
	expect(await run.result).toEqual({ success: false, error: "no AVD matches" });
	run.drop();
	await run.over;
});

test("a folder that is gone is a failure, not a rejection", async () => {
	const run = runClaim({ warden: ["/no/warden"], platform: "ios", label: "x", cwd: "/no/such/folder", env: {} });
	expect((await run.result).success).toBe(false);
	run.drop();
	await run.over;
});

test("a worker killed outright still leaves no lease", async () => {
	touch("room");
	const request = JSON.stringify({ warden: [at("warden")], platform: "ios", label: "orca-1", cwd: dir });
	const code = `const { runClaim } = await import(${JSON.stringify(join(import.meta.dir, "claim-runner.ts"))});
		runClaim({ ...${request}, env: process.env });
		setInterval(() => undefined, 1000);`;
	const worker = Bun.spawn([process.execPath, "-e", code], { stdout: "ignore", stderr: "ignore" });
	await until(() => existsSync(at("lease")));
	worker.kill("SIGKILL");
	touch("up");
	await until(() => read("log").includes("release") && !existsSync(at("lease")));
}, 15_000);
