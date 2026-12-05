import { describe, expect, test } from "bun:test";
import type { DriverResult } from "../../driver.types";
import { driverError } from "../../errors";
import { iosStreamService, type SimdRequester } from "./ios-stream";

type Call = { op: string; params: Record<string, unknown> | undefined };

function fakeSimd(answers: Record<string, Awaited<DriverResult<unknown>>>): SimdRequester & { calls: Call[] } {
	const calls: Call[] = [];
	return {
		calls,
		request: async (op: string, params?: Record<string, unknown>) => {
			calls.push({ op, params });
			return answers[op] ?? { success: false, error: driverError("E_BAD_REQUEST", `unknown op "${op}"`) };
		},
	};
}

const REPLY = { path: "/tmp/s.sock", width: 588, height: 1280, fps: 60, bitrate: 4_000_000 };

describe("iosStreamService", () => {
	test("each stream op goes to the helper by its own name, start with its params", async () => {
		const simd = fakeSimd({
			"stream.start": { success: true, data: REPLY },
			"stream.keyframe": { success: true, data: {} },
			"stream.stats": { success: true, data: { fps: 59 } },
			"stream.stop": { success: true, data: { stopped: true } },
		});
		const service = iosStreamService(simd);
		expect(await service.start({ fps: 60, maxEdge: 1280 })).toEqual({ success: true, data: REPLY });
		expect(await service.keyframe()).toEqual({ success: true, data: {} });
		expect(await service.stats()).toEqual({ success: true, data: { fps: 59 } });
		expect(await service.stop()).toEqual({ success: true, data: { stopped: true } });
		expect(simd.calls.map((c) => c.op)).toEqual(["stream.start", "stream.keyframe", "stream.stats", "stream.stop"]);
		expect(simd.calls[0]?.params).toEqual({ fps: 60, maxEdge: 1280 });
	});

	test("a helper that predates stream.* is E_UNSUPPORTED helper_outdated", async () => {
		const result = await iosStreamService(fakeSimd({})).start({});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("E_UNSUPPORTED");
			expect(result.error.detail).toEqual({ reason: "helper_outdated" });
		}
	});

	test("the helper's own errors pass through", async () => {
		const io = { success: false as const, error: driverError("E_IO", "no display") };
		const result = await iosStreamService(fakeSimd({ "stream.start": io })).start({});
		expect(result).toEqual(io);
	});
});
