import { describe, expect, test } from "bun:test";
import { tailnetOnly } from "./tailnet-only";

const run = (line: string) => {
	const out = tailnetOnly(new TextEncoder().encode(line));
	return out === undefined ? undefined : new TextDecoder().decode(out);
};
const host = (address: string) => `candidate:1 1 udp 2113937151 ${address} 50000 typ host`;

describe("tailnetOnly", () => {
	test("a tailnet candidate passes, any other is dropped", () => {
		const line = JSON.stringify({ t: "candidate", candidate: host("100.70.0.1"), sdpMid: "0" });
		expect(run(`${line}\n`)).toBe(`${line}\n`);
		for (const address of ["192.168.1.4", "8.8.8.8", "100.128.0.1", "a1b2.local", "fd00::1", "127.0.0.1"]) {
			expect(run(`${JSON.stringify({ t: "candidate", candidate: host(address) })}\n`)).toBeUndefined();
		}
		const relayed = "candidate:1 1 udp 1 203.0.113.9 3478 typ relay raddr 100.70.0.1 rport 5000";
		expect(run(JSON.stringify({ t: "candidate", candidate: relayed }))).toBeUndefined();
		expect(run('{"t":"candidate"}')).toBeUndefined();
	});

	test("an answer keeps everything but those candidates", () => {
		const sdp = ["v=0", `a=${host("192.168.1.4")}`, `a=${host("100.70.0.1")}`, "a=mid:0", ""].join("\r\n");
		expect(JSON.parse(run(JSON.stringify({ t: "answer", sdp })) ?? "")).toEqual({
			t: "answer",
			sdp: ["v=0", `a=${host("100.70.0.1")}`, "a=mid:0", ""].join("\r\n"),
		});
	});

	test("no line ending hides a candidate", () => {
		const sdp = `v=0\ra=${host("8.8.8.8")}\na=${host("9.9.9.9")}\n`;
		expect(run(JSON.stringify({ t: "answer", sdp }))).not.toMatch(/8\.8|9\.9/);
	});

	test("the publisher reads what was checked: a repeated key is written once", () => {
		const twice = `{"t":"candidate","candidate":"${host("8.8.8.8")}","candidate":"${host("100.70.0.1")}"}`;
		expect(run(twice)).not.toContain("8.8.8.8");
	});

	test("other lines pass, what is not a protocol line does not", () => {
		expect(run('{"t":"close"}\n')).toBe('{"t":"close"}\n');
		expect(run("junk\n")).toBeUndefined();
	});
});
