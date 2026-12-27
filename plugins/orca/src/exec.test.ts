import { describe, expect, test } from "bun:test";
import { nodeExec, withDirOf } from "./exec";

describe("withDirOf", () => {
	test("puts the program's folder last on PATH: a node script needs the node beside it", () => {
		expect(withDirOf({ PATH: "/bin", A: "1" }, "/opt/node/bin/warden")).toEqual({ PATH: "/bin:/opt/node/bin", A: "1" });
		expect(withDirOf({}, "/opt/bin/warden")).toEqual({ PATH: "/opt/bin" });
		expect(withDirOf({ PATH: "/bin" }, "warden")).toEqual({ PATH: "/bin" });
	});
});

describe("nodeExec", () => {
	test("never rejects", async () => {
		const run = (argv: string[], timeoutMs = 5_000) => nodeExec(argv, { timeoutMs, env: process.env });
		expect(await run(["/bin/sh", "-c", "echo out; exit 3"])).toMatchObject({ code: 3, stdout: "out\n" });
		expect((await run(["/no/such/program"])).code).toBe(127);
		expect((await run(["/bin/sleep", "5"], 50)).code).toBe(124);
	});
});
