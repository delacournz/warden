import { expect, test } from "bun:test";
import type { StreamOut } from "@delacour/warden-embed/protocol";
import { openStream } from "./stream-process";

const HELLO = { t: "hello", v: 1, platform: "ios", name: "phone", width: 402, height: 874, watch: false };

/** A stand-in for warden: runs `script` with the real pipes. */
function run(script: string) {
	const messages: StreamOut[] = [];
	const exited = Promise.withResolvers<string>();
	const stream = openStream([process.execPath, "-e", script], process.env, {
		message: (message) => messages.push(message),
		exit: exited.resolve,
	});
	return { stream, messages, exited: exited.promise };
}

test("reads its messages, skips what is none, and closes it with a close line and the end of stdin", async () => {
	const { stream, messages, exited } = run(`
		console.log("a banner"); console.log('${JSON.stringify(HELLO)}');
		const heard = await Bun.stdin.text();
		console.log(JSON.stringify({ t: "input-error", type: "heard", message: heard }));
	`);
	while (messages.length === 0) await Bun.sleep(5);
	stream.write({ t: "input", frame: { type: "goHome" } });
	await stream.close();
	expect(messages[0]).toEqual(HELLO as StreamOut);
	expect(messages[1]).toMatchObject({ message: '{"t":"input","frame":{"type":"goHome"}}\n{"t":"close"}\n' });
	expect(await exited).toBe("");
	stream.write({ t: "keyframe" });
	await stream.close();
});

test("an exit tells what stderr said, also for a program that is not there", async () => {
	expect(await run(`console.error("error: unknown command 'stream'"); process.exit(1)`).exited).toContain(
		"unknown command"
	);
	const missing = Promise.withResolvers<string>();
	const stream = openStream(["/nope/warden", "stream"], {}, { message: () => undefined, exit: missing.resolve });
	stream.write({ t: "keyframe" });
	expect(await missing.promise).toContain("ENOENT");
	await stream.close();
});

test("one that does not end by itself is told to after a while", async () => {
	const { stream, messages } = run(`console.log('${JSON.stringify(HELLO)}'); setInterval(() => {}, 1000)`);
	while (messages.length === 0) await Bun.sleep(5);
	const started = performance.now();
	await stream.close();
	expect(performance.now() - started).toBeGreaterThan(2_500);
});
