import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceLogQuery, DeviceLogReply } from "../devtools/device-log";
import type { TransportFactory } from "../driver/ios/simd-transport";
import { connectRemoteDriver } from "../driver/remote/remote-client";
import { captureHostNativeArtifacts } from "./failure";

const attemptDir = () => join(mkdtempSync(join(tmpdir(), "wdn-host-log-")), "attempt-1");
const app = { bundleId: "com.acme.app", host: "studio" };

/** A served driver that answers every request with `result`, as raw protocol lines. */
function served(result: unknown, sent: unknown[] = []): TransportFactory {
	return async (handlers) => {
		queueMicrotask(() =>
			handlers.onLine(
				JSON.stringify({
					event: "ready",
					protocol: 1,
					platform: "ios",
					id: "U-1",
					pid: 1,
					capabilities: {
						pinch: true,
						maxPointers: 2,
						unicodeText: true,
						nativeSettle: true,
						alerts: true,
						reachability: true,
					},
					optional: [],
				})
			)
		);
		return {
			success: true,
			data: {
				send: (data) => {
					const request = JSON.parse(data);
					sent.push(request);
					queueMicrotask(() => handlers.onLine(JSON.stringify({ id: request.id, result })));
				},
				close: async () => {},
			},
		};
	};
}

async function capture(result: unknown, sent: unknown[] = []) {
	const client = await connectRemoteDriver({ transport: served(result, sent), label: "studio" });
	if (!client.success) throw new Error(client.error.message);
	const dir = attemptDir();
	const captured = await captureHostNativeArtifacts(client.data.driver(), app, { dir, sinceMs: Date.now() - 3000 });
	return { dir, captured };
}

describe("captureHostNativeArtifacts", () => {
	test("asks the host for the attempt's window and writes native.log here", async () => {
		const reply: DeviceLogReply = { log: "boom\n", reports: [], tail: ["error boom"], problems: [] };
		const sent: Array<{ op: string; args: Array<DeviceLogQuery & { device: string }> }> = [];
		const { dir, captured } = await capture({ success: true, data: reply }, sent);

		expect(captured).toEqual({ files: ["native.log"], tail: ["error boom"], problems: [] });
		expect(readFileSync(join(dir, "native.log"), "utf8")).toBe("boom\n");
		expect(sent[0]?.op).toBe("nativeLog.window");
		const query = sent[0]?.args[0];
		expect(query).toMatchObject({ device: "U-1", app: "com.acme.app" });
		expect(query?.lastMs).toBeGreaterThanOrEqual(3000);
		expect(query?.lastMs).toBeLessThan(10_000);
	});

	test("a host too old for the request leaves a one-line note as native.log", async () => {
		const { dir, captured } = await capture({
			success: false,
			error: { code: "E_BAD_REQUEST", message: "unknown op `nativeLog.window`", retryable: false },
		});

		expect(captured.files).toEqual(["native.log"]);
		const note = readFileSync(join(dir, "native.log"), "utf8");
		expect(note.trimEnd().split("\n")).toHaveLength(1);
		expect(note).toContain("warden on studio is too old");
		expect(captured.problems).toEqual([note.trimEnd()]);
	});

	test.each([
		["a refusal", { success: false, error: { code: "E_BAD_REQUEST", message: "not the device", retryable: false } }],
		["a reply of the wrong shape", { success: true, data: { log: 1 } }],
	])("%s writes nothing and is a problem for the trace", async (_name, result) => {
		const { dir, captured } = await capture(result);
		expect(captured.files).toEqual([]);
		expect(captured.problems).toHaveLength(1);
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});

	test("a spent budget asks for nothing", async () => {
		const captured = await captureHostNativeArtifacts(
			{ deviceLog: () => Promise.reject(new Error("must not be asked")) },
			app,
			{ dir: attemptDir(), sinceMs: 0 },
			10_000,
			() => 0
		);
		expect(captured.files).toEqual([]);
		expect(captured.problems[0]).toContain("native log");
	});
});
