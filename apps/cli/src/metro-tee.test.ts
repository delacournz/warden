import { describe, expect, test } from "bun:test";
import { REDACTED, redactLines } from "@delacour/warden-e2e/devtools/redact";
import { safeWriter, spawnTee } from "./metro-tee";

const run = (script: string, mask?: (text: string) => string) => {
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
		(chunk) => errors.push(decode(chunk)),
		mask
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

	test("with a mask, a secret written in two chunks is masked on both streams and recorded as it came", async () => {
		const { proc, shown, errors, seen } = run(
			`for (const s of [process.stdout, process.stderr]) s.write("LOG password=fake-");
			setTimeout(() => { for (const s of [process.stdout, process.stderr]) s.write("0001\\nlast token: fake-0002"); }, 600)`,
			redactLines
		);
		expect(await proc.exited).toBe(0);
		for (const text of [shown.join(""), errors.join("")])
			expect(text).toBe(`LOG password=${REDACTED}\nlast token: ${REDACTED}`);
		expect(seen.join("")).toContain("fake-");
		expect(seen.join("")).toContain("token: fake-0002");
	});

	test("with a mask, a killed Metro's unfinished line still comes out before exited, and the code is its own", async () => {
		const { proc, shown } = run(
			'process.stdout.write("half a line"); setTimeout(() => process.exit(7), 50)',
			redactLines
		);
		expect(await proc.exited).toBe(7);
		expect(shown.join("")).toBe("half a line");
	});
});

describe("safeWriter", () => {
	test("a reader that went away stops the output, not the caller", () => {
		let writes = 0;
		const write = safeWriter({
			on: () => undefined,
			write: () => {
				writes += 1;
				throw new Error("EPIPE");
			},
		});
		write(new Uint8Array([1]));
		write(new Uint8Array([2]));
		expect(writes).toBe(1);
	});

	test("a stream is listened to once, however often Metro is restarted", () => {
		let listeners = 0;
		const out = {
			on: () => {
				listeners += 1;
			},
			write: () => undefined,
		};
		expect(safeWriter(out)).toBe(safeWriter(out));
		expect(listeners).toBe(1);
	});

	test("an error event does the same", () => {
		let fail: (error: Error) => void = () => undefined;
		let writes = 0;
		const write = safeWriter({
			on: (_event, listener) => {
				fail = listener;
			},
			write: () => {
				writes += 1;
			},
		});
		write(new Uint8Array([1]));
		fail(new Error("EPIPE"));
		write(new Uint8Array([2]));
		expect(writes).toBe(1);
	});
});
