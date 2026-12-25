import { describe, expect, test } from "bun:test";
import { spawnTee } from "./metro-tee";

const run = (script: string) => {
	const shown: string[] = [];
	const errors: string[] = [];
	const seen: string[] = [];
	const decode = (chunk: Uint8Array) => new TextDecoder().decode(chunk);
	const proc = spawnTee(
		[process.execPath, "-e", script],
		{ ...process.env },
		process.cwd(),
		(chunk) => seen.push(decode(chunk)),
		(chunk) => shown.push(decode(chunk)),
		(chunk) => errors.push(decode(chunk))
	);
	return { proc, shown, errors, seen };
};

describe("spawnTee", () => {
	test("stdout and stderr each keep their stream and both reach the recorder before exited resolves", async () => {
		const { proc, shown, errors, seen } = run('process.stdout.write("out\\n"); process.stderr.write("err\\n")');
		expect(await proc.exited).toBe(0);
		expect(seen.join("")).toContain("out\n");
		expect(seen.join("")).toContain("err\n");
		expect(shown.join("")).toBe("out\n");
		expect(errors.join("")).toBe("err\n");
	});

	test("a grandchild that keeps the pipes open does not hold up exited", async () => {
		const { proc, seen } = run(
			'console.log("up"); Bun.spawn(["sleep", "5"], { stdout: "inherit", stderr: "inherit" }).unref()'
		);
		const started = Date.now();
		expect(await proc.exited).toBe(0);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(seen.join("")).toContain("up");
	});

	test("kill passes the signal on and reports it as a failed exit", async () => {
		const { proc } = run("setInterval(() => {}, 1000)");
		proc.kill("SIGKILL");
		expect(await proc.exited).not.toBe(0);
	});
});
