import "reflect-metadata";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as x509 from "@peculiar/x509";
import { wardenHome } from "../store";

/** Where the warden CA lives: `<home>/ca/{ca.pem,ca.key}` (home = `$WARDEN_HOME`, else `~/.warden`). */
export type WardenCaPaths = { dir: string; certPath: string; keyPath: string };

type CaOptions = { home?: string };

const DAY_MS = 86_400_000;
const CA_DAYS = 5 * 365;
/** iOS refuses a server certificate valid for longer than 398 days. */
const LEAF_DAYS = 397;
const KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

export function wardenCaPaths(home: string = wardenHome()): WardenCaPaths {
	const dir = join(home, "ca");
	return { dir, certPath: join(dir, "ca.pem"), keyPath: join(dir, "ca.key") };
}

const pathsOf = (opts: CaOptions | undefined): WardenCaPaths => wardenCaPaths(opts?.home);

function pem(label: string, der: ArrayBuffer): string {
	const body = Buffer.from(der)
		.toString("base64")
		.replace(/(.{64})/g, "$1\n");
	return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function derOf(text: string): ArrayBuffer {
	const body = text.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
	const bytes = Buffer.from(body, "base64");
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function writePrivate(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
}

async function generate(paths: WardenCaPaths): Promise<void> {
	const keys = await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"]);
	const now = Date.now();
	const cert = await x509.X509CertificateGenerator.createSelfSigned({
		serialNumber: Buffer.from(crypto.getRandomValues(new Uint8Array(16)))
			.toString("hex")
			.replace(/^[89a-f]/, "7"),
		name: "CN=Warden Local CA, O=warden",
		notBefore: new Date(now - DAY_MS),
		notAfter: new Date(now + CA_DAYS * DAY_MS),
		signingAlgorithm: KEY_ALGORITHM,
		keys,
		extensions: [
			new x509.BasicConstraintsExtension(true, 0, true),
			new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
			await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false),
		],
	});
	mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
	chmodSync(paths.dir, 0o700);
	writePrivate(paths.keyPath, pem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", keys.privateKey)));
	writeFileSync(paths.certPath, cert.toString("pem"));
}

const inflight = new Map<string, Promise<void>>();

function once(paths: WardenCaPaths, run: () => Promise<void>): Promise<void> {
	const running = inflight.get(paths.dir);
	if (running) return running;
	const started = run().finally(() => inflight.delete(paths.dir));
	inflight.set(paths.dir, started);
	return started;
}

/** The CA, generated on first use (key mode 0600, dir 0700). Safe to call from several places at once. */
export async function ensureWardenCa(opts?: CaOptions): Promise<WardenCaPaths> {
	const paths = pathsOf(opts);
	await once(paths, async () => {
		if (existsSync(paths.certPath) && existsSync(paths.keyPath)) return;
		await generate(paths);
	});
	return paths;
}

/** Replace the CA. Leaves minted from the old one stop being served; devices must trust the new certificate. */
export async function rotateWardenCa(opts?: CaOptions): Promise<WardenCaPaths> {
	const paths = pathsOf(opts);
	await once(paths, () => generate(paths));
	return paths;
}

/** Base64 SHA-256 of the CA's DER SubjectPublicKeyInfo: the pin format HPKP and nitro-fetch use. */
export async function wardenCaPin(opts?: CaOptions): Promise<string> {
	const paths = await ensureWardenCa(opts);
	const cert = new X509Certificate(readFileSync(paths.certPath));
	const spki = cert.publicKey.export({ type: "spki", format: "der" });
	return new Bun.CryptoHasher("sha256").update(spki).digest("base64");
}

export type LeafCert = { cert: string; key: string };

const leaves = new Map<string, Promise<LeafCert>>();
const isIp = (host: string): boolean => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");

async function mint(host: string, caCert: string, caKey: string): Promise<LeafCert> {
	const ca = new x509.X509Certificate(caCert);
	const signingKey = await crypto.subtle.importKey("pkcs8", derOf(caKey), KEY_ALGORITHM, false, ["sign"]);
	const keys = await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"]);
	const now = Date.now();
	const cert = await x509.X509CertificateGenerator.create({
		serialNumber: Buffer.from(crypto.getRandomValues(new Uint8Array(16)))
			.toString("hex")
			.replace(/^[89a-f]/, "7"),
		subject: `CN=${host.replace(/[,+="\\<>#;]/g, "")}`,
		issuer: ca.subject,
		notBefore: new Date(now - DAY_MS),
		notAfter: new Date(now - DAY_MS + LEAF_DAYS * DAY_MS),
		signingAlgorithm: KEY_ALGORITHM,
		publicKey: keys.publicKey,
		signingKey,
		extensions: [
			new x509.BasicConstraintsExtension(false, undefined, true),
			new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
			new x509.ExtendedKeyUsageExtension([SERVER_AUTH], false),
			new x509.SubjectAlternativeNameExtension([{ type: isIp(host) ? "ip" : "dns", value: host }], false),
			await x509.AuthorityKeyIdentifierExtension.create(ca, false),
			await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false),
		],
	});
	return {
		cert: cert.toString("pem"),
		key: pem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
	};
}

/**
 * A leaf certificate for `host` signed by the CA: SAN = host (an IP SAN for an IP), serverAuth, valid 397 days.
 * Cached per host and CA, so rotating the CA mints a fresh leaf.
 */
export function mintLeafCert(host: string, ca: WardenCaPaths): Promise<LeafCert> {
	const caCert = readFileSync(ca.certPath, "utf8");
	const cacheKey = `${ca.certPath}\n${new Bun.CryptoHasher("sha256").update(caCert).digest("hex")}\n${host.toLowerCase()}`;
	const cached = leaves.get(cacheKey);
	if (cached) return cached;
	const minted = mint(host, caCert, readFileSync(ca.keyPath, "utf8"));
	leaves.set(cacheKey, minted);
	minted.catch(() => leaves.delete(cacheKey));
	return minted;
}
