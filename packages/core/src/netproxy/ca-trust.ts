import { createHash, X509Certificate } from "node:crypto";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import { recordCondition } from "../conditions/conditions";
import { type Exec, execError } from "../exec";
import type { Store } from "../store";
import type { Platform } from "../types";
import type { WardenCaPaths } from "./ca";

/**
 * A `hosts` entry as far as CA trust cares: a target string (always TLS-terminated) or the object form, whose
 * `tls` defaults to `terminate`.
 */
export type CaHostEntry = string | { to: string; tls?: "terminate" | "passthrough" | undefined };

/** True when at least one host is TLS-terminated, so the app's TLS stack must trust the warden CA. */
export function hostsNeedCa(hosts: Readonly<Record<string, CaHostEntry>> | undefined): boolean {
	if (hosts === undefined) return false;
	return Object.values(hosts).some((entry) => typeof entry === "string" || entry.tls !== "passthrough");
}

/** Install the CA on each leased device: a TLS-terminated host exists and the suite did not opt out (`installCa: false`). */
export function needsCaTrust(
	hosts: Readonly<Record<string, CaHostEntry>> | undefined,
	installCa: boolean | undefined
): boolean {
	return installCa !== false && hostsNeedCa(hosts);
}

/** Where Android reads user-installed CAs from (one `<subject_hash_old>.0` PEM per CA). */
export const ANDROID_USER_CA_DIR = "/data/misc/user/0/cacerts-added";

/** `[len, offset after header]` of the DER element at `at`. */
function derHeader(der: Buffer, at: number): { end: number; body: number } {
	const first = der[at + 1];
	if (first === undefined) throw new Error("truncated certificate");
	if (first < 0x80) return { body: at + 2, end: at + 2 + first };
	const count = first & 0x7f;
	let length = 0;
	for (let i = 0; i < count; i++) length = length * 256 + (der[at + 2 + i] ?? 0);
	return { body: at + 2 + count, end: at + 2 + count + length };
}

/**
 * The `<hash>` of Android's `<hash>.0` file name: OpenSSL's `subject_hash_old`, the first four bytes of the MD5 of the
 * DER subject, read little-endian. The warden CA is self-signed, so its subject is the certificate's issuer (the
 * tbsCertificate's element after the version, serial and signature algorithm), whose bytes are the same.
 */
export function androidCaHash(pem: string): string {
	const der = new X509Certificate(pem).raw;
	const cert = derHeader(der, 0);
	const tbs = derHeader(der, cert.body);
	let at = tbs.body;
	if (der[at] === 0xa0) at = derHeader(der, at).end;
	for (let skipped = 0; skipped < 2; skipped++) at = derHeader(der, at).end;
	const issuer = derHeader(der, at);
	const digest = createHash("md5").update(der.subarray(at, issuer.end)).digest();
	return digest.readUInt32LE(0).toString(16).padStart(8, "0");
}

/** iOS simulator: trust `certPath` as a root in the keychain. Idempotent. */
export async function installIosCa(exec: Exec, udid: string, certPath: string): AsyncResult<void> {
	const argv = ["xcrun", "simctl", "keychain", udid, "add-root-cert", certPath];
	const res = await exec(argv);
	return res.exitCode === 0 ? ok(undefined) : err(`add-root-cert failed: ${execError(argv, res)}`);
}

const androidBase = (adb: string, serial: string): string[] => [adb, "-s", serial];

/**
 * Android emulator: put the CA in the user CA directory, which the platform trust store reads without a UI
 * install. Needs `adb root` (a `google_apis` image, not a Play one); `-read-only` emulators keep `/data` writable.
 * A running app picks the CA up on its next process start.
 */
export async function installAndroidCa(
	exec: Exec,
	adb: string,
	serial: string,
	certPath: string,
	hash: string
): AsyncResult<void> {
	const base = androidBase(adb, serial);
	const staged = `/data/local/tmp/${hash}.0`;
	const target = `${ANDROID_USER_CA_DIR}/${hash}.0`;
	const steps: string[][] = [
		[...base, "root"],
		[...base, "wait-for-device"],
		[...base, "push", certPath, staged],
		[...base, "shell", "mkdir", "-p", ANDROID_USER_CA_DIR],
		[...base, "shell", "cp", staged, target],
		[...base, "shell", "chown", "system:system", target],
		[...base, "shell", "chmod", "644", target],
		[...base, "shell", "rm", "-f", staged],
	];
	for (const argv of steps) {
		const res = await exec(argv);
		if (res.exitCode === 0) continue;
		const hint =
			argv[argv.length - 1] === "root" ? " (installing the CA needs a rootable image: google_apis, not Play)" : "";
		return err(`${execError(argv, res)}${hint}`);
	}
	return ok(undefined);
}

/** The commands that take the CA out of Android's user CA directory again. */
export function androidTrustRemoval(adb: string, serial: string, hash: string): string[][] {
	const base = androidBase(adb, serial);
	return [
		[...base, "root"],
		[...base, "wait-for-device"],
		[...base, "shell", "rm", "-f", `${ANDROID_USER_CA_DIR}/${hash}.0`],
	];
}

export type TrustDeviceDeps = {
	exec: Exec;
	store: Store;
	now: () => number;
	/** the `adb` binary (`androidTools(env).adb`) */
	adb: string;
	/** the warden CA, generated when missing (`ensureWardenCa`) */
	ensureCa: () => Promise<WardenCaPaths>;
	/** reads the CA certificate (default: `Bun.file`) */
	readCert?: (path: string) => Promise<string>;
};

/**
 * Trust the warden CA on one leased device and record it as the lease's `trust` condition, so release and gc take it
 * out again (Android) or at least forget it (iOS). Idempotent: installing twice leaves one certificate.
 */
export async function trustCaOnDevice(
	deps: TrustDeviceDeps,
	device: { platform: Platform; id: string; leaseId: string | undefined }
): AsyncResult<void> {
	const ca = await deps.ensureCa();
	let androidHash: string | undefined;
	if (device.platform === "ios") {
		const installed = await installIosCa(deps.exec, device.id, ca.certPath);
		if (!installed.success) return installed;
	} else {
		try {
			androidHash = androidCaHash(await (deps.readCert ?? ((path) => Bun.file(path).text()))(ca.certPath));
		} catch (error) {
			return err(`cannot read the warden CA: ${error instanceof Error ? error.message : String(error)}`);
		}
		const installed = await installAndroidCa(deps.exec, deps.adb, device.id, ca.certPath, androidHash);
		if (!installed.success) return installed;
	}
	if (device.leaseId === undefined) return ok(undefined);
	const value = androidHash === undefined ? { certPath: ca.certPath } : { certPath: ca.certPath, androidHash };
	const recorded = recordCondition(deps.store, device.leaseId, "trust", value, deps.now());
	return recorded.success ? ok(undefined) : err(recorded.error);
}
