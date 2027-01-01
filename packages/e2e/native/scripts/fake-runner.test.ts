import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerAuthLine } from "../../src/driver/ios/device/runner-protocol";

const FAKE = join(import.meta.dir, "fake-runner.ts");
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function start(extra: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "wfr-"));
	const socket = join(dir, "r.sock");
	const proc = Bun.spawn([process.execPath, FAKE, "--socket", socket, ...extra], {
		stdout: "ignore",
		stderr: "ignore",
	});
	cleanups.push(() => {
		proc.kill();
		rmSync(dir, { recursive: true, force: true });
	});
	return socket;
}

/** A connection to the fake once it takes them: its socket file is there a moment before it does. */
async function connect(socket: string): Promise<net.Socket> {
	for (;;) {
		const client = net.connect(socket);
		const connected = await new Promise<boolean>((resolve) => {
			client.once("connect", () => resolve(true));
			client.once("error", () => resolve(false));
		});
		if (connected) return client;
		await Bun.sleep(10);
	}
}

/** Connect, write `first`, and collect what comes back until a line arrived, the connection closed, or `ms` passed. */
async function exchange(socket: string, first: string, ms = 5000): Promise<{ lines: string[]; closed: boolean }> {
	const client = await connect(socket);
	let text = "";
	let closed = false;
	client.on("data", (chunk) => {
		text += chunk.toString("utf8");
	});
	client.on("close", () => {
		closed = true;
	});
	client.on("error", () => undefined);
	if (first !== "") client.write(first);
	const end = Date.now() + ms;
	while (!closed && !text.includes("\n") && Date.now() < end) await Bun.sleep(10);
	client.destroy();
	return { lines: text.split("\n").filter(Boolean), closed };
}

describe("fake-runner", () => {
	test("without --token a connection gets the ready event at once", async () => {
		const socket = start([]);
		const { lines } = await exchange(socket, "");
		expect(JSON.parse(lines[0] ?? "{}").event).toBe("ready");
	});

	test("with --token it is silent until the auth line, then ready", async () => {
		const socket = start(["--token", "t".repeat(64)]);
		const silent = await exchange(socket, "", 300);
		expect(silent).toEqual({ lines: [], closed: false });
		const authed = await exchange(socket, runnerAuthLine("t".repeat(64)));
		expect(JSON.parse(authed.lines[0] ?? "{}").event).toBe("ready");
	});

	test("with --token any other first line closes the connection with nothing sent", async () => {
		const socket = start(["--token", "t".repeat(64)]);
		expect(await exchange(socket, runnerAuthLine("u".repeat(64)))).toEqual({ lines: [], closed: true });
		expect(await exchange(socket, '{"id":"1","op":"health"}\n')).toEqual({ lines: [], closed: true });
	});
});
