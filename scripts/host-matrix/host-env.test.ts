import { describe, expect, test } from "bun:test";
import { pickHostEnv } from "./host-env";

describe("pickHostEnv", () => {
	test("keeps the listed names with string values, never a token or a WARDEN_HOME override", () => {
		expect(pickHostEnv({ PATH: "/a", NPM_TOKEN: "t", WARDEN_HOME: "/x", DEVELOPER_DIR: 3 })).toEqual({ PATH: "/a" });
		expect(pickHostEnv(null)).toEqual({});
		expect(pickHostEnv("PATH")).toEqual({});
	});

	test("carries WARDEN_GOLDEN to the served warden", () => {
		expect(pickHostEnv({ WARDEN_GOLDEN: "0" })).toEqual({ WARDEN_GOLDEN: "0" });
	});
});
