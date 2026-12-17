import { describe, expect, test } from "bun:test";
import { openDeviceStream } from "./device-stream";
import type { DriverResult } from "./driver.types";
import { driverError } from "./errors";
import type { StreamService } from "./remote/remote-server";

function fakeService(start: Awaited<DriverResult<unknown>>): StreamService & { ops: string[] } {
	const ops: string[] = [];
	const done = (op: string, data: unknown = {}) => {
		ops.push(op);
		return Promise.resolve({ success: true as const, data });
	};
	return {
		ops,
		start: (params) => {
			ops.push(`start ${JSON.stringify(params)}`);
			return Promise.resolve(start);
		},
		keyframe: () => done("keyframe"),
		stats: () => done("stats", { fps: 60 }),
		stop: () => done("stop", { stopped: true }),
	};
}

describe("openDeviceStream", () => {
	test("starts the platform's stream and hands back its socket, keyframe and stop", async () => {
		const service = fakeService({ success: true, data: { path: "/tmp/a.sock", width: 540, height: 1200 } });
		const opened = await openDeviceStream("android", service, { fps: 60 });
		expect(opened.success).toBe(true);
		if (!opened.success) return;
		const stream = opened.data;
		expect(stream.platform).toBe("android");
		expect(stream.auSocket).toBe("/tmp/a.sock");
		expect(stream.reply).toEqual({ path: "/tmp/a.sock", width: 540, height: 1200 });
		expect((await stream.keyframe()).success).toBe(true);
		await stream.stop();
		await stream.stop();
		expect(service.ops).toEqual(['start {"fps":60}', "keyframe", "stop"]);
	});

	test("a start that fails, or answers without a socket path, is an error (and stops what it started)", async () => {
		const failed = await openDeviceStream(
			"ios",
			fakeService({ success: false, error: driverError("E_UNSUPPORTED", "no") }),
			{}
		);
		expect(failed.success).toBe(false);

		const service = fakeService({ success: true, data: { width: 1 } });
		const pathless = await openDeviceStream("ios", service, {});
		expect(pathless.success).toBe(false);
		if (!pathless.success) expect(pathless.error.code).toBe("E_INTERNAL");
		expect(service.ops.at(-1)).toBe("stop");
	});
});
