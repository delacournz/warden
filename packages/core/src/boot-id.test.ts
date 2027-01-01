import { describe, expect, test } from "bun:test";
import { BOOT_TIME_TOLERANCE_MS, type BootIdDeps, fromEarlierBoot, readBootId } from "./boot-id";

const UUID = "B9A972B9-B407-4936-B099-1E324DAD9412";
const NEXT = "0D8E6C54-6B0F-4D6B-8B8E-0A3A1C1E7F10";

function deps(over: Partial<BootIdDeps> = {}): BootIdDeps {
	return {
		platform: "darwin",
		sysctl: () => undefined,
		readFile: () => undefined,
		bootTime: () => 1_000_000,
		...over,
	};
}

describe("readBootId", () => {
	test("macOS: kern.bootsessionuuid", () => {
		const asked: string[] = [];
		const sysctl = (name: string) => {
			asked.push(name);
			return `${UUID}\n`;
		};
		expect(readBootId(deps({ sysctl }))).toBe(`bootsession:${UUID.toLowerCase()}`);
		expect(asked).toEqual(["kern.bootsessionuuid"]);
	});

	test("Linux: /proc/sys/kernel/random/boot_id", () => {
		const readFile = (path: string) => (path === "/proc/sys/kernel/random/boot_id" ? `${UUID}\n` : undefined);
		expect(readBootId(deps({ platform: "linux", readFile }))).toBe(`boot_id:${UUID.toLowerCase()}`);
	});

	test("neither readable, or not an id: the boot time", () => {
		expect(readBootId(deps())).toBe("boottime:1000000");
		expect(readBootId(deps({ sysctl: () => "unknown oid" }))).toBe("boottime:1000000");
		expect(readBootId(deps({ platform: "linux", readFile: () => "" }))).toBe("boottime:1000000");
	});

	test("a reader that throws, or no usable boot time: no identity rather than a failure", () => {
		const boom = () => {
			throw new Error("boom");
		};
		expect(readBootId(deps({ sysctl: boom }))).toBe("boottime:1000000");
		expect(readBootId(deps({ sysctl: boom, bootTime: boom }))).toBeUndefined();
		expect(readBootId(deps({ bootTime: () => Number.NaN }))).toBeUndefined();
	});

	test("this machine has one, and reads the same twice", () => {
		const id = readBootId();
		expect(id).toBeDefined();
		expect(fromEarlierBoot(id, readBootId())).toBe(false);
	});
});

describe("fromEarlierBoot", () => {
	const session = `bootsession:${UUID.toLowerCase()}`;

	test("another id of the same kind is another boot; the same id is this one", () => {
		expect(fromEarlierBoot(session, `bootsession:${NEXT.toLowerCase()}`)).toBe(true);
		expect(fromEarlierBoot(session, session)).toBe(false);
	});

	test("no id on either side, or ids of different kinds, says nothing", () => {
		expect(fromEarlierBoot(undefined, session)).toBe(false);
		expect(fromEarlierBoot(session, undefined)).toBe(false);
		expect(fromEarlierBoot(session, "boottime:1000000")).toBe(false);
		expect(fromEarlierBoot("boottime:1000000", session)).toBe(false);
		expect(fromEarlierBoot("a-newer-wardens-format", session)).toBe(false);
	});

	test("boot times: a clock corrected by seconds is the same boot, a later boot is not", () => {
		expect(fromEarlierBoot("boottime:1000000", "boottime:1008000")).toBe(false);
		expect(fromEarlierBoot("boottime:1008000", "boottime:1000000")).toBe(false);
		expect(fromEarlierBoot("boottime:1000000", `boottime:${1_000_000 + BOOT_TIME_TOLERANCE_MS}`)).toBe(false);
		expect(fromEarlierBoot("boottime:1000000", `boottime:${1_000_001 + BOOT_TIME_TOLERANCE_MS}`)).toBe(true);
	});
});
