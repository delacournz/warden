import { describe, expect, test } from "bun:test";
import { LINUX_UNAVAILABLE, locateStreamPublisher, publisherArgv, publisherEnv } from "./publisher";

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

describe("locateStreamPublisher on a Linux host", () => {
	const linux = {
		env: {},
		helper: () => undefined,
		platform: "linux",
		arch: "x64",
		execPath: "/usr/lib/warden/bin/warden",
		wardenHome: "/home/ci/.warden",
		version: "1.2.3",
	};
	const unavailable = {
		success: false,
		error: { code: "UNSUPPORTED", reason: "platform", message: LINUX_UNAVAILABLE },
	} as const;

	test("beside the running warden, with no warden-simd to anchor it", () => {
		const path = "/usr/lib/warden/bin/warden-stream";
		expect(locateStreamPublisher({ ...linux, exists: exists([path]) })).toEqual({
			success: true,
			data: { path, source: "helper" },
		});
	});

	test("else in $WARDEN_HOME/simd/<version>", () => {
		const path = "/home/ci/.warden/simd/1.2.3/warden-stream";
		expect(locateStreamPublisher({ ...linux, exists: exists([path]) })).toEqual({
			success: true,
			data: { path, source: "helper" },
		});
	});

	test("the real path of a symlinked warden is used", () => {
		const path = "/opt/pkg/bin/warden-stream";
		const located = locateStreamPublisher({ ...linux, realpath: () => "/opt/pkg/bin/warden", exists: exists([path]) });
		expect(located.success && located.data.path).toBe(path);
	});

	test("nowhere: not available for this platform, with no path and no fix that cannot help", () => {
		expect(locateStreamPublisher({ ...linux, exists: exists([]) })).toEqual(unavailable);
		expect(LINUX_UNAVAILABLE).toBe("live video is not available on a Linux host yet");
	});

	test("an arch with no helper never picks up a binary lying beside warden", () => {
		const path = "/usr/lib/warden/bin/warden-stream";
		expect(locateStreamPublisher({ ...linux, arch: "arm64", exists: exists([path]) })).toEqual(unavailable);
	});

	test("WARDEN_STREAM_PATH still wins, and set but missing is still its own error", () => {
		const env = { WARDEN_STREAM_PATH: "/spike/warden-stream" };
		const found = locateStreamPublisher({ ...linux, env, exists: exists(["/spike/warden-stream"]) });
		expect(found.success && found.data.source).toBe("WARDEN_STREAM_PATH");
		const missing = locateStreamPublisher({ ...linux, env, exists: exists([]) });
		expect(!missing.success && missing.error.message).toContain("does not exist");
		expect(!missing.success && missing.error.message).not.toContain("--fetch-helper");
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
