import { describe, expect, test } from "bun:test";
import { parseHostAdd } from "./host-add";

const LINE = "warden host add ci --ssh runner@100.64.0.1:2222 --host-key 'ssh-ed25519 AAAA' --granted";

describe("parseHostAdd", () => {
	test("takes the name and the flags of the line host attach printed", () => {
		expect(parseHostAdd(`${LINE}\n`)).toEqual({
			success: true,
			data: {
				name: "ci",
				args: ["--ssh", "runner@100.64.0.1:2222", "--host-key", "ssh-ed25519 AAAA", "--granted"],
			},
		});
	});

	test("refuses anything that is not such a line", () => {
		for (const line of [
			"",
			"rm -rf x",
			"warden host add",
			"warden host add ci --granted",
			"warden host add --ssh a@b --host-key k",
			"warden host add ci --ssh a@b --host-key 'k",
		]) {
			expect(parseHostAdd(line).success).toBe(false);
		}
	});

	test("never passes on a flag attach does not print: the line comes from another job", () => {
		expect(parseHostAdd(`${LINE} --proxy-command 'sh -c evil'`).success).toBe(false);
		expect(parseHostAdd(`${LINE} --identity /tmp/k`).success).toBe(false);
	});
});
