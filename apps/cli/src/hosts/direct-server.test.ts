import { afterEach, describe, expect, test } from "bun:test";
import { bunListen, type DirectSocket } from "./direct-server";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

/** A listening server's own side of one socket, once a client has connected and said something. */
async function connected(onMessage: (socket: DirectSocket) => void): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const listening = bunListen({
		hostname: "127.0.0.1",
		port: 0,
		admit: () => ({ ticket: "t" }),
		opened: (socket) => ({
			message: () => {
				onMessage(socket);
				resolve();
			},
			close: () => {},
		}),
	});
	cleanups.push(() => listening.stop());
	const client = new WebSocket(`ws://127.0.0.1:${listening.port}`);
	cleanups.push(() => client.close());
	client.onopen = () => client.send("hello");
	await promise;
}

describe("a direct socket's backlog", () => {
	// Bun holds them until the callback returns, then writes them together, and reports none of it as buffered
	test("counts what was sent from a callback until that callback is over", async () => {
		const seen: number[] = [];
		let mine: DirectSocket | undefined;
		await connected((socket) => {
			mine = socket;
			seen.push(socket.backlog());
			socket.send(new Uint8Array(100));
			seen.push(socket.backlog());
			socket.send("four");
			seen.push(socket.backlog());
		});
		expect(seen).toEqual([0, 100, 104]);
		for (let i = 0; i < 100 && mine?.backlog() !== 0; i++) await Bun.sleep(1);
		expect(mine?.backlog()).toBe(0);
	});
});
