import { describe, expect, test } from "bun:test";
import { avcCodecOf } from "./codec";

describe("avcCodecOf", () => {
	test("reads profile, constraints and level from the SPS, behind 3- or 4-byte start codes", () => {
		expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 9]))).toBe("avc1.640028");
		expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x09, 0x10, 0, 0, 1, 0x27, 0x42, 0xc0, 0x1f]))).toBe("avc1.42c01f");
	});

	test("undefined without a whole SPS", () => {
		expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]))).toBeUndefined();
		expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x67, 0x64]))).toBeUndefined();
		expect(avcCodecOf(new Uint8Array(0))).toBeUndefined();
	});
});
