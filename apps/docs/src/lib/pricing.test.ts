import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { plainText } from "@/components/rich-text";
import { PRICING, PRICING_SECTIONS } from "./pricing";
import { pricingRoute, termsRoute } from "./shared";

const EVERYTHING = plainText(JSON.stringify({ PRICING, PRICING_SECTIONS }));

/** The billing catalog's public prices, copied from the server repo's `packages/billing-catalog/public-prices.json`. */
type PriceSnapshot = {
	devicePerMinuteUsd: number;
	macPerMinuteUsd: number;
	macStoragePerGbMonthUsd: number;
	topUp: { minUsd: number; maxUsd: number; bonusUsd: number; bonusMinUsd: number };
	plans: {
		id: string;
		name: string;
		priceUsd: number;
		includedMinutes: number;
		includedCreditUsd: number;
		hostedDevices: number;
		wardenMacs: number;
		includedRelayGb: number;
	}[];
};
const SNAPSHOT: PriceSnapshot = JSON.parse(readFileSync(join(import.meta.dir, "pricing.snapshot.json"), "utf-8"));

describe("pricing", () => {
	test("states the rate, the trial and the top-up amounts", () => {
		expect(PRICING.ratePerMinuteUsd).toBe(0.1);
		expect(PRICING.macRatePerMinuteUsd).toBe(0.1);
		expect(PRICING.macStoragePerGbMonthUsd).toBe(0.08);
		expect(PRICING.trialUsd).toBe(2);
		expect(PRICING.topUpsUsd).toEqual([10, 20, 50]);
		expect(PRICING.topUpRangeUsd).toEqual({ min: 10, max: 500 });
		expect(EVERYTHING).toContain("$0.10 per device-minute");
		expect(EVERYTHING).toContain("$0.10 per Warden Mac minute");
		expect(EVERYTHING).toContain("$0.08 per GB a month");
		expect(EVERYTHING).not.toContain("$0.15");
		expect(EVERYTHING).not.toContain("$0.20");
		expect(EVERYTHING).toContain("$2");
		expect(EVERYTHING).toContain("per second");
		expect(EVERYTHING).toContain("never expires");
		expect(EVERYTHING).toContain("15% GST");
		expect(EVERYTHING).toContain("zero-rated");
		expect(EVERYTHING).toContain("30 days old");
	});

	test("states the plans and that included credit does not roll over", () => {
		expect(EVERYTHING).toContain("Pro: $29 a month with 120 device-minutes");
		expect(EVERYTHING).toContain("Team: $99 a month with 500 device-minutes");
		expect(EVERYTHING).toContain("do not roll over");
	});

	test("gives the included credit in dollars at the device rate", () => {
		expect(EVERYTHING).toContain(`120 device-minutes of credit ($${120 * PRICING.ratePerMinuteUsd})`);
		expect(EVERYTHING).toContain(`500 device-minutes of credit ($${500 * PRICING.ratePerMinuteUsd})`);
	});

	test("says idle time and saved disks are billed, and when a disk is deleted", () => {
		expect(EVERYTHING).toContain("about 2 more minutes to stop");
		expect(EVERYTHING).toContain("30 days without a start");
	});

	test("answers what happens at a low balance and on a disputed payment", () => {
		expect(EVERYTHING).toContain("5 minutes for each running Warden Mac");
		expect(EVERYTHING).toContain("disputed or charged back");
	});

	test("keeps the rates the docs pages quote equal to these", () => {
		const page = (name: string) =>
			readFileSync(join(import.meta.dirname, "..", "..", "content", "docs", "sims", `${name}.mdx`), "utf-8");
		const device = `$${PRICING.ratePerMinuteUsd.toFixed(2)}`;
		const mac = `$${PRICING.macRatePerMinuteUsd.toFixed(2)}`;
		const disk = `$${PRICING.macStoragePerGbMonthUsd.toFixed(2)} per GB a month`;

		for (const name of ["warden-macs", "remote-options"]) {
			expect(page(name)).toContain(`${mac} a minute`);
		}
		expect(page("warden-macs")).toContain(disk);
		expect(page("warden-macs")).toContain(`${device} a minute`);
		expect(page("remote-options")).toContain(`${device} a device-minute`);
	});

	test("names the billing commands and links the terms", () => {
		expect(EVERYTHING).toContain("warden billing --top-up");
		expect(EVERYTHING).toContain("warden whoami");
		expect(JSON.stringify(PRICING_SECTIONS)).toContain(`](${termsRoute})`);
	});

	test("matches the billing catalog's price snapshot", () => {
		expect<number>(PRICING.ratePerMinuteUsd).toBe(SNAPSHOT.devicePerMinuteUsd);
		expect<number>(PRICING.macRatePerMinuteUsd).toBe(SNAPSHOT.macPerMinuteUsd);
		expect<number>(PRICING.macStoragePerGbMonthUsd).toBe(SNAPSHOT.macStoragePerGbMonthUsd);
		expect<{ min: number; max: number }>(PRICING.topUpRangeUsd).toEqual({
			min: SNAPSHOT.topUp.minUsd,
			max: SNAPSHOT.topUp.maxUsd,
		});
		for (const plan of SNAPSHOT.plans.filter((p) => p.priceUsd > 0)) {
			expect(EVERYTHING).toContain(
				`${plan.name}: $${plan.priceUsd} a month with ${plan.includedMinutes} device-minutes of credit ($${plan.includedCreditUsd})`
			);
			expect(EVERYTHING).toContain(`${plan.includedRelayGb} GB of relay traffic`);
		}
	});

	test("keeps local simulators free", () => {
		expect(EVERYTHING).toContain("stay free");
	});

	test("has a distinct route", () => {
		expect(pricingRoute).toBe("/pricing");
	});
});
