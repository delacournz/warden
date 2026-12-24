import type { Suite } from "@delacour/warden-core/affected/affected";
import { appSwitches } from "@delacour/warden-core/builds/app-option.schema";
import type { Platform } from "@delacour/warden-core/types";
import type { E2eOpts } from "../commands/e2e";

/**
 * What `warden e2e --host` can't do yet. A host run claims, installs and drives over the host's warden; everything
 * here either runs simctl / adb / Metro / a command on this machine, or would be dropped without a word.
 */

type Refusal = { on: (opts: E2eOpts, passed: ReadonlySet<string>) => boolean; what: string };

const given =
	(name: keyof E2eOpts & string): Refusal["on"] =>
	(_opts, passed) =>
		passed.has(name);

const FLAGS: readonly Refusal[] = [
	{ on: given("physical"), what: "--physical" },
	{ on: given("serial"), what: "--serial" },
	{ on: given("udid"), what: "--udid" },
	{ on: given("adopt"), what: "--adopt" },
	{ on: (o, p) => p.has("headless") && o.headless === true, what: "--headless" },
	{ on: (o, p) => p.has("slim") && o.slim === true, what: "--slim" },
	{ on: given("biometrics"), what: "--biometrics" },
	{ on: given("camera"), what: "--camera" },
	{ on: given("a11y"), what: "--a11y" },
	{ on: (o) => o.keychainAcl === true, what: "--keychain-acl (keychain ACL)" },
	{ on: given("perf"), what: "--perf" },
	{ on: given("record"), what: "--record" },
	{ on: (o) => o.port.length > 0, what: "--port" },
	{ on: given("serve"), what: "--serve" },
	{ on: given("installMode"), what: "--install-mode" },
	{ on: given("resetKeychain"), what: "--reset-keychain" },
	{ on: given("clean"), what: "--clean" },
	{ on: given("buildOnly"), what: "--build-only" },
];

/** The suite settings a host run would have to drop, by name. */
function suiteSettings(suite: Suite, keychainAcl: boolean): string[] {
	const { config } = suite;
	const app = appSwitches(config.app);
	const found: Array<[boolean, string]> = [
		[config.setup !== undefined, "setup (its command would run on this machine)"],
		[config.serve !== undefined, "serve (the host's app can't reach a server on this machine)"],
		[config.ports !== undefined && config.ports.length > 0, "ports"],
		[config.physical !== undefined, "physical"],
		[suite.biometrics === true, "biometrics"],
		[config.camera !== undefined, "camera"],
		[suite.conditions !== undefined, "conditions"],
		[suite.a11y !== undefined, "a11y"],
		[keychainAcl, "keychainAcl"],
		[app.installMode !== undefined, "app.installMode"],
		[app.resetKeychain === true, "app.resetKeychain"],
	];
	return found.filter(([set]) => set).map(([, name]) => name);
}

/** The first reason `warden e2e --host` can't run this suite with these flags, else undefined. Metro is judged apart. */
export function hostRunRefusal(o: {
	suite: Suite;
	opts: E2eOpts;
	passed: ReadonlySet<string>;
	/** the run has `e2e.<suite>.devices` legs */
	legs: boolean;
	platform: Platform;
}): string | undefined {
	const flag = FLAGS.find((f) => f.on(o.opts, o.passed));
	if (flag !== undefined) return `--host does not support ${flag.what} yet`;
	// as locally: the flag wins over the suite's setting, and the shim is an iOS simulator thing
	const keychainAcl = o.platform === "ios" && (o.opts.keychainAcl ?? o.suite.keychainAcl) === true;
	const [setting] = suiteSettings(o.suite, keychainAcl);
	if (setting !== undefined) return `--host does not support the suite's ${setting} yet`;
	if (o.legs) return "--host does not run the suite's devices legs yet: pass --profile / --count";
	if (!appSwitches(o.suite.config.app).app && !o.opts.app) {
		return "--host installs the app on the host's device: set e2e.<suite>.app or pass --app";
	}
	return undefined;
}

export const HOST_NO_METRO =
	"--host runs a build with its JS embedded (--kind simulator or release): the dev client and Metro are not supported there yet";
