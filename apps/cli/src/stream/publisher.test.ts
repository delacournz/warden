import { describe, expect, test } from "bun:test";
import { locateStreamPublisher, publisherArgv, publisherEnv } from "./publisher";

const exists = (paths: string[]) => (path: string) => paths.includes(path);

describe("locateStreamPublisher", () => {
	test("WARDEN_STREAM_PATH wins; set but missing is an error, not a fall-through", () => {
		const env = { WARDEN_STREAM_PATH: "/opt/ws" };
		expect(locateStreamPublisher({ env, helper: () => "/h/warden-simd", exists: exists(["/opt/ws"]) })).toEqual({
			success: true,
			data: { path: "/opt/ws", source: "WARDEN_STREAM_PATH" },
		});
		const missing = locateStreamPublisher({
			env,
			helper: () => "/h/warden-simd",
			exists: exists(["/h/warden-stream"]),
		});
		expect(missing.success).toBe(false);
		if (!missing.success) {
			expect(missing.error.code).toBe("UNSUPPORTED");
			expect(missing.error.message).toContain("WARDEN_STREAM_PATH=/opt/ws does not exist");
		}
	});

	test("next to warden-simd (the platform package, native/dist, $WARDEN_HOME/simd/<version>)", () => {
		expect(
			locateStreamPublisher({ env: {}, helper: () => "/h/warden-simd", exists: exists(["/h/warden-stream"]) })
		).toEqual({ success: true, data: { path: "/h/warden-stream", source: "helper" } });
	});

	test("nowhere: UNSUPPORTED with the fix", () => {
		for (const helper of [() => undefined, () => "/h/warden-simd"]) {
			const r = locateStreamPublisher({ env: {}, helper, exists: exists([]) });
			expect(r.success).toBe(false);
			if (!r.success) {
				expect(r.error.code).toBe("UNSUPPORTED");
				expect(r.error.message).toContain("warden doctor --fetch-helper");
				expect(r.error.message).toContain("WARDEN_STREAM_PATH");
			}
		}
	});
});

describe("publisherArgv / publisherEnv", () => {
	test("the socket and mode on argv; BYO servers only in the env", () => {
		const servers = [{ urls: ["turn:t:3478"], username: "u", credential: "hunter2" }];
		const argv = publisherArgv("/h/warden-stream", "/tmp/s.sock", "auto");
		expect(argv).toEqual(["/h/warden-stream", "--au-socket", "/tmp/s.sock", "--ice", "auto"]);
		expect(argv.join(" ")).not.toContain("hunter2");
		const env = publisherEnv({ PATH: "/bin", WARDEN_STREAM_ICE_SERVERS: "stale" }, servers);
		expect(env.PATH).toBe("/bin");
		expect(JSON.parse(env.WARDEN_STREAM_ICE_SERVERS ?? "")).toEqual(servers);
		expect("WARDEN_STREAM_ICE_SERVERS" in publisherEnv({ WARDEN_STREAM_ICE_SERVERS: "stale" }, [])).toBe(false);
	});
});
