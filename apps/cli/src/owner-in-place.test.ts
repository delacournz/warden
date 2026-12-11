import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "cli.ts");
const home = mkdtempSync(join(tmpdir(), "warden-in-place-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** A real `bash -c` with a clean env (no agent session, no CI): its last command runs in place of the shell. */
async function bashC(script: string): Promise<string> {
	const proc = Bun.spawn(["bash", "-c", script], {
		env: {
			PATH: process.env.PATH,
			HOME: home,
			WARDEN_HOME: home,
			WARDEN_BACKGROUND: "0",
			WARDEN_TELEMETRY_DISABLED: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, errText] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	return out + errText;
}

const warden = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;

describe('bash -c "warden … && warden …"', () => {
	test("the last command (run in place of the shell) owns what the shell claimed", async () => {
		const out = await bashC(`${warden} port claim >/dev/null && ${warden} port release --mine`);
		expect(out).toMatch(/^released \d+ \(l_/m);
	}, 30_000);

	test("another shell still does not: a bare --mine never takes another terminal's lease", async () => {
		await bashC(`${warden} port claim --from 18300 >/dev/null; true`);
		const out = await bashC(`${warden} port release --mine`);
		expect(out).toContain("nothing released");
	}, 30_000);
});
