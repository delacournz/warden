import { afterEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { wardenCaPin } from "@delacour/warden-core/netproxy/ca";
import { type TestContext, testContext } from "../testing";
import { caCommand } from "./ca";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

function setup(argv: string[]): TestContext {
	ctx = testContext(argv);
	return ctx;
}
const home = (c: TestContext) => c.env.WARDEN_HOME ?? "";

describe("warden ca", () => {
	test("path creates the CA on first use and prints the certificate path", async () => {
		const c = setup(["path"]);
		expect(await caCommand.run(c)).toBe(0);
		const printed = c.stdout.join("\n").trim();
		expect(printed).toBe(join(home(c), "ca", "ca.pem"));
		expect(new X509Certificate(readFileSync(printed)).ca).toBe(true);
	});

	test("path --json carries the cert, key and dir", async () => {
		const c = setup(["path", "--json"]);
		expect(await caCommand.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toEqual({
			dir: join(home(c), "ca"),
			certPath: join(home(c), "ca", "ca.pem"),
			keyPath: join(home(c), "ca", "ca.key"),
		});
	});

	test("pin prints the base64 SPKI sha256 of that CA", async () => {
		const c = setup(["pin"]);
		expect(await caCommand.run(c)).toBe(0);
		const printed = c.stdout.join("\n").trim();
		expect(printed).toMatch(/^[A-Za-z0-9+/]{43}=$/);
		expect(printed).toBe(await wardenCaPin({ home: home(c) }));
	});

	test("pin --json", async () => {
		const c = setup(["pin", "--json"]);
		expect(await caCommand.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toEqual({ pin: await wardenCaPin({ home: home(c) }) });
	});

	test("rotate replaces the CA: a new pin, key still 0600", async () => {
		const c = setup(["pin"]);
		await caCommand.run(c);
		const before = c.stdout.join("\n").trim();
		const r = testContext(["rotate", "--json"]);
		r.env = { ...r.env, WARDEN_HOME: home(c) };
		expect(await caCommand.run(r)).toBe(0);
		const out = JSON.parse(r.stdout.join("\n"));
		expect(out.pin).not.toBe(before);
		expect(out.pin).toBe(await wardenCaPin({ home: home(c) }));
		expect(statSync(out.keyPath).mode & 0o777).toBe(0o600);
		r.cleanup();
	});

	test("ensure is idempotent and prints the paths", async () => {
		const c = setup(["ensure", "--json"]);
		expect(await caCommand.run(c)).toBe(0);
		const first = readFileSync(join(home(c), "ca", "ca.pem"), "utf8");
		c.stdout.length = 0;
		expect(await caCommand.run(c)).toBe(0);
		expect(readFileSync(join(home(c), "ca", "ca.pem"), "utf8")).toBe(first);
		expect(existsSync(JSON.parse(c.stdout.join("\n")).keyPath)).toBe(true);
	});
});
