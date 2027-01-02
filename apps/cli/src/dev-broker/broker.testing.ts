import { fakePage, page, startFakeMetro } from "@delacour/warden-e2e/devtools/devtools.testing";
import type { ConsoleLine, NetworkEntry } from "@delacour/warden-e2e/devtools/devtools.types";
import { callBroker, startBroker } from "./broker";

/** Made-up credentials, one per way they reach a log: a header, a token inside a body, a labelled value. */
export const FAKE_SECRETS = {
	bearer: "fake-bearer-0001",
	jwt: "eyJmYWtl.eyJmYWtl.ZmFrZQ",
	password: "fake-password-0001",
} as const;

/** The secrets of {@link FAKE_SECRETS} that stand in `text`. */
export const secretsIn = (text: string): string[] => Object.values(FAKE_SECRETS).filter((s) => text.includes(s));

/** What an app that leaks all of them logs and requests, at `ts`. */
export function leakyRows(ts: number): { lines: ConsoleLine[]; entry: NetworkEntry } {
	return {
		lines: [
			{ ts, level: "log", kind: "console", text: `login password=${FAKE_SECRETS.password}` },
			{ ts, level: "log", kind: "console", text: `[logpoint:lp1] {token: "${FAKE_SECRETS.password}"}` },
			{ ts, level: "error", kind: "exception", text: `Error: rejected ${FAKE_SECRETS.jwt}` },
		],
		entry: {
			id: 1,
			ts,
			method: "POST",
			url: `https://api.test/me?access_token=${FAKE_SECRETS.password}`,
			status: 200,
			durationMs: 5,
			requestHeaders: { Authorization: `Bearer ${FAKE_SECRETS.bearer}`, accept: "json" },
			responseHeaders: {},
			responseBody: JSON.stringify({ id: 7, value: FAKE_SECRETS.jwt }),
		},
	};
}

export type LeakyBroker = { socketPath: string; metroUrl: string; close: () => Promise<void> };

/**
 * A real broker on a fake Metro whose app logged and requested {@link leakyRows}; resolves once all of it is captured.
 * `logDir` is the caller's, inside a directory its test already cleans up.
 */
export async function startLeakyBroker(ts: number, logDir: string): Promise<LeakyBroker> {
	const net = fakePage();
	const metro = startFakeMetro({ respond: net.respond });
	const started = await startBroker({
		metroUrl: metro.url,
		device: { deviceName: "iPhone A" },
		logDir,
		retry: { initialMs: 10, maxMs: 20 },
		networkPollMs: 10,
		includeBodies: true,
	});
	if (!started.success) throw new Error(started.error.message);
	const broker = started.data;
	const close = async () => {
		await broker.close();
		await metro.stop();
	};
	const { lines, entry } = leakyRows(ts);
	const until = async (check: () => Promise<boolean> | boolean) => {
		for (let i = 0; i < 600; i++) {
			if (await check()) return;
			await Bun.sleep(5);
		}
		await close();
		throw new Error("the leaky broker never captured its rows");
	};
	await until(() => broker.state().phase === "attached" && metro.connections.length === 1);
	for (const line of lines) {
		if (line.kind === "exception") {
			const exception = { type: "object", subtype: "error", description: line.text };
			metro.emit("Runtime.exceptionThrown", { timestamp: ts, exceptionDetails: { text: "Uncaught", exception } });
		} else {
			const args = [{ type: "string", value: line.text }];
			metro.emit("Runtime.consoleAPICalled", { type: line.level, args, timestamp: ts });
		}
	}
	const { id: _id, ...request } = entry;
	net.state.queue.push(page(entry.url, request));
	await until(async () => {
		const status = await callBroker(broker.socketPath, { method: "status", params: {} });
		return status.success && status.data.console.total === lines.length && status.data.network.total === 1;
	});
	return { socketPath: broker.socketPath, metroUrl: metro.url, close };
}
