import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { plainText } from "@/components/rich-text";
import { type Disclosure, PRIVACY, PRIVACY_SECTIONS } from "./privacy";
import { siteUrl } from "./shared";

/**
 * A privacy policy is a list of claims about code, and the code moves without
 * reading it. This file is what makes the claims checkable: each disclosure
 * that names a package is held to that package being installed, each package
 * known to phone home is held to a disclosure naming it, and each feature the
 * PostHog options turn on is held to a sentence about it.
 */

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
const DOCS = join(REPO, "apps", "docs");

function dependencies(): string[] {
	const manifest = JSON.parse(readFileSync(join(DOCS, "package.json"), "utf-8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};

	return [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})];
}

/** Packages whose job is to send something about the user somewhere. Not exhaustive; the set a reviewer would expect named. */
const PHONES_HOME: readonly RegExp[] = [
	/^posthog/,
	/^@sentry\//,
	/^@amplitude\//,
	/^@segment\//,
	/mixpanel/,
	/^firebase$/,
	/^@bugsnag\//,
	/^@datadog\//,
	/^@vercel\/(analytics|speed-insights)$/,
	/^react-ga/,
	/^logrocket|^@logrocket\//,
	/^newrelic|^@newrelic\//,
];

const DISCLOSURES: readonly Disclosure[] = PRIVACY_SECTIONS.flatMap((section) => section.disclosures ?? []);

/** Every word the page renders, as plain text, for the claims a test can only check by reading. */
const EVERYTHING = plainText(JSON.stringify({ PRIVACY, PRIVACY_SECTIONS }));

const read = (...path: string[]) => readFileSync(join(DOCS, "src", ...path), "utf-8");

describe("the privacy policy's claims", () => {
	test("every disclosed package is actually installed", () => {
		const installed = dependencies();
		const missing = DISCLOSURES.flatMap((row) => (row.source ? [row.source.package] : [])).filter(
			(name) => !installed.includes(name)
		);

		expect(missing).toEqual([]);
	});

	test("every installed package that phones home is disclosed", () => {
		const disclosed = new Set(DISCLOSURES.flatMap((row) => (row.source ? [row.source.package] : [])));
		const undisclosed = dependencies().filter(
			(name) => PHONES_HOME.some((pattern) => pattern.test(name)) && !disclosed.has(name)
		);

		expect(undisclosed).toEqual([]);
	});

	test("names the site by the host it is served from", () => {
		expect(EVERYTHING).toContain(new URL(siteUrl).host);
		expect(EVERYTHING).not.toContain("warden.delacour.co.nz");
	});

	/**
	 * PostHog's host is an environment variable, so it cannot be read out of the
	 * code. What the code does fix is the reverse proxy the policy names.
	 */
	test("names PostHog and the reverse proxy it is reached through", () => {
		expect(EVERYTHING).toContain("PostHog");
		expect(EVERYTHING).toContain("i.delacour.co.nz");
	});

	/** Replay and heatmaps are on in the SDK options, so the policy has to say so; turn either off and this test is the reminder to edit it. */
	test("discloses session recording and heatmaps while the options turn them on", () => {
		const options = read("lib", "analytics", "posthog.ts");

		expect(options).toContain("session_recording:");
		expect(options).not.toContain("disable_session_recording: true");
		expect(options).toContain("capture_heatmaps: true");
		expect(EVERYTHING).toContain("records your session");
		expect(EVERYTHING).toContain("masked");
		expect(EVERYTHING).toContain("heatmaps");
	});

	test("says the site is cookieless until Accept, as the options are", () => {
		const options = read("lib", "analytics", "posthog.ts");

		expect(options).toContain('cookieless_mode: "on_reject"');
		expect(options).toContain("opt_out_capturing_by_default: true");
		expect(EVERYTHING).toContain("without cookies");
	});

	test("says search queries are sent, since the search dialog sends them", () => {
		const dialog = read("components", "search-dialog.tsx");
		const search = DISCLOSURES.find((row) => row.what.startsWith("What you type into search"));

		expect(dialog).toContain('name: "search"');
		expect(search?.to).toContain("PostHog");
	});

	/** No script runs for an agent reading `llms.txt`, so no banner can ask it; the policy has to say it happens. */
	test("discloses the server's agent-fetch event and the user agent it carries", () => {
		const server = read("lib", "analytics", "server.ts");
		const row = DISCLOSURES.find((disclosure) => disclosure.what.startsWith("When a program"));

		expect(server).toContain('"agent-fetch"');
		expect(row).toBeDefined();
		expect(plainText((row as Disclosure).what)).toContain("user agent");
		expect((row as Disclosure).to).toContain("PostHog");
	});

	test("claims self-hosted fonts only while the stylesheet loads none from Google", () => {
		const css = read("styles", "app.css");

		expect(css).not.toContain("fonts.googleapis.com");
		expect(css).toContain("@fontsource");
		expect(EVERYTHING).toContain("fonts are served from our own address");
	});

	test("names the hosts the CLI updates itself from", () => {
		const registry = readFileSync(join(REPO, "apps", "cli", "src", "update", "npm-registry.ts"), "utf-8");
		const assets = readFileSync(join(REPO, "apps", "cli", "src", "update", "fetch-asset.ts"), "utf-8");

		expect(registry).toContain("https://registry.npmjs.org");
		expect(assets).toContain("/releases/download/");
		expect(EVERYTHING).toContain("registry.npmjs.org");
		expect(EVERYTHING).toContain("github.com/delacournz/warden/releases");
	});

	test("names the public STUN server a live view asks for its address", () => {
		const ice = readFileSync(join(REPO, "apps", "cli", "src", "stream", "ice.ts"), "utf-8");
		const stun = /stun:([a-z0-9.-]+):\d+/.exec(ice)?.[1];

		expect(stun).toBe("stun.cloudflare.com");
		expect(EVERYTHING).toContain(`Cloudflare's public STUN server, ${stun}`);
		expect(EVERYTHING).toContain("--ice lan");
	});

	test("names warden cloud's TURN relay, which a logged-in live view asks for", () => {
		const api = readFileSync(join(REPO, "apps", "cli", "src", "remote", "api.ts"), "utf-8");
		const ice = readFileSync(join(REPO, "apps", "cli", "src", "remote", "ice.ts"), "utf-8");

		expect(api).toContain('"/v1/rtc/ice"');
		expect(ice).toContain("iceServers(");
		expect(EVERYTHING).toContain("Cloudflare's TURN relay, turn.cloudflare.com");
		expect(EVERYTHING).toContain("logged out warden view never asks for TURN");
	});

	test("names the desktop viewer download, fetched from the same releases", () => {
		const viewer = readFileSync(join(REPO, "apps", "cli", "src", "viewer", "locate.ts"), "utf-8");

		expect(viewer).toContain("fetchReleaseAsset");
		expect(viewer).toContain("releaseBaseUrl");
		expect(EVERYTHING).toContain("device viewer");
	});

	/**
	 * The CLI sends anonymous usage data, so the policy has to say so and name the host from the code, the
	 * switches that turn it off, and every property an event can carry.
	 */
	test("discloses the CLI's telemetry: its host, its switches and every property it sends", () => {
		const client = readFileSync(join(REPO, "apps", "cli", "src", "telemetry", "client.ts"), "utf-8");
		const host = /TELEMETRY_HOST = "([^"]+)"/.exec(client)?.[1];
		const row = DISCLOSURES.find((disclosure) => disclosure.what.startsWith("Once per command"));

		expect(host).toBe("telemetry.delacour.co.nz");
		expect(row).toBeDefined();
		expect((row as Disclosure).to).toContain(host as string);
		expect(EVERYTHING).toContain("warden telemetry disable");
		expect(EVERYTHING).toContain("DO_NOT_TRACK=1");
		expect(EVERYTHING).toContain("WARDEN_TELEMETRY_DISABLED=1");
		expect(EVERYTHING).not.toContain("collects no telemetry");
		expect(EVERYTHING).not.toContain("sends nothing about you");
	});

	test("words every property the CLI's command event carries", () => {
		const properties = read("..", "..", "cli", "src", "telemetry", "properties.ts");
		const block = /PROPERTY_DISCLOSURE[^=]*= \{([^}]+)\}/.exec(properties)?.[1] ?? "";
		const phrases = [...block.matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1] as string);

		expect(phrases.length).toBeGreaterThan(5);
		for (const phrase of phrases) expect(EVERYTHING.toLowerCase()).toContain(phrase.toLowerCase());
	});

	test("the telemetry package is bundled into the CLI, and the CLI has no other package that phones home", () => {
		const manifest = JSON.parse(readFileSync(join(REPO, "apps", "cli", "package.json"), "utf-8")) as {
			dependencies?: Record<string, string>;
		};
		const phoning = Object.keys(manifest.dependencies ?? {}).filter((name) =>
			PHONES_HOME.some((pattern) => pattern.test(name))
		);

		expect(manifest.dependencies?.["@delacournz/cli-telemetry"]).toBeDefined();
		expect(phoning).toEqual([]);
	});
});

describe("the privacy policy page", () => {
	test("carries a real date, and not one in the future", () => {
		expect(PRIVACY.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(Date.parse(PRIVACY.updated)).toBeLessThanOrEqual(Date.now());
	});

	test("gives a contact a reader can write to, as a link", () => {
		expect(PRIVACY.contact).toMatch(/^[^\s@]+@[^\s@]+\.[a-z]+$/);
		expect(JSON.stringify(PRIVACY_SECTIONS)).toContain(`(mailto:${PRIVACY.contact})`);
	});

	test("names who is responsible", () => {
		expect(EVERYTHING).toContain(PRIVACY.controller);
	});

	test("has no placeholder left in it", () => {
		expect(EVERYTHING).not.toMatch(/\b(TODO|TBD|PLACEHOLDER|lorem|XXX)\b/i);
	});

	/** Each section is an anchor; the banner lands on `the-website`. */
	test("gives every section a unique, kebab-case id, including the one the banner links to", () => {
		const ids = PRIVACY_SECTIONS.map((section) => section.id);

		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/);
		expect(ids).toContain("the-website");
		expect(read("components", "consent-banner.tsx")).toContain('hash="the-website"');
	});

	test("names warden cloud's server while the CLI calls it", () => {
		const credentials = readFileSync(join(REPO, "apps/cli/src/remote/credentials.ts"), "utf8");
		const host = credentials.match(/DEFAULT_API_URL = "https:\/\/([^"]+)"/)?.[1];
		expect(host).toBeDefined();
		expect(EVERYTHING).toContain(host as string);
		expect(EVERYTHING).toContain("~/.warden/auth.json");
	});
});

describe("the privacy policy's warden cloud billing claims", () => {
	const machine = () => readFileSync(join(REPO, "apps/cli/src/remote/machine.ts"), "utf8");

	test("names the machine identifier's key and the three places it is read from", () => {
		const source = machine();

		expect(source).toContain('MACHINE_HASH_KEY = "warden-machine-v1"');
		expect(source).toContain('["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]');
		expect(source).toContain("IOPlatformUUID");
		expect(source).toContain("HKLM\\\\SOFTWARE\\\\Microsoft\\\\Cryptography");
		expect(source).toContain("MachineGuid");
		expect(source).toContain("/etc/machine-id");

		expect(EVERYTHING).toContain("HMAC-SHA256");
		expect(EVERYTHING).toContain("warden-machine-v1");
		expect(EVERYTHING).toContain("IOPlatformUUID");
		expect(EVERYTHING).toContain("MachineGuid");
		expect(EVERYTHING).toContain("/etc/machine-id");
		expect(EVERYTHING).toContain("raw identifier never leaves");
		expect(EVERYTHING).toContain("pepper");
	});

	test("discloses GitHub sign-in, Stripe payments and Resend billing emails", () => {
		const rows = DISCLOSURES.map((row) => `${row.what} ${row.to}`);

		expect(rows.some((row) => row.includes("GitHub user id") && row.includes("GitHub"))).toBe(true);
		expect(EVERYTHING).toContain("account creation date");
		expect(rows.some((row) => row.includes("Stripe customer id") && row.includes("Stripe"))).toBe(true);
		expect(EVERYTHING).toContain("never to us");
		expect(rows.some((row) => row.includes("low balance") && row.includes("Resend"))).toBe(true);
	});

	test("lists Stripe, GitHub and Resend among the processors, with legitimate interest as the basis for the machine hash", () => {
		const processors = PRIVACY_SECTIONS.find((section) => section.id === "who-else")?.body.join(" ") ?? "";

		expect(processors).toContain("Stripe");
		expect(processors).toContain("GitHub");
		expect(processors).toContain("Resend");
		expect(EVERYTHING).toContain("legitimate interest");
		expect(EVERYTHING).toContain("one trial per person");
	});
});
