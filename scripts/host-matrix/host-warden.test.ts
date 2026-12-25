import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachWrapper } from "../../apps/cli/src/hosts/attach";
import { HOST_ENV_FILE, hostEnvFile } from "./host-env";

const home = mkdtempSync(join(tmpdir(), "hm-host-warden-"));

const attaching = {
	PATH: `${home}/tools:/usr/bin:/bin`,
	DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer",
	ANDROID_HOME: `${home}/sdk`,
	WARDEN_TELEMETRY_DISABLED: "1",
};
writeFileSync(join(home, HOST_ENV_FILE), JSON.stringify(hostEnvFile(attaching)));

/** One command as sshd runs it: the forced command's script, from a session with a bare env. */
async function served(env: Record<string, string>): Promise<{ code: number; stderr: string }> {
	const wrapper = join(home, "warden");
	const warden = [process.execPath, join(import.meta.dir, "host-warden.ts")];
	writeFileSync(wrapper, attachWrapper({ home, warden, serveLog: join(home, "serve.log"), env }));
	chmodSync(wrapper, 0o755);
	const child = Bun.spawn([wrapper, "version", "--json"], {
		env: { PATH: "/usr/bin:/bin" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const stderr = await new Response(child.stderr).text();
	return { code: await child.exited, stderr };
}

describe("host-warden", () => {
	test("serves a command when host attach handed it the tool env", async () => {
		expect(await served(attaching)).toMatchObject({ code: 0 });
	}, 30_000);

	test("refuses, naming what is missing, when host attach did not", async () => {
		const result = await served({});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("PATH, DEVELOPER_DIR, ANDROID_HOME");
	}, 30_000);
});
