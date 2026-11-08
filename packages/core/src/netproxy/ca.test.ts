import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWardenCa, mintLeafCert, rotateWardenCa, wardenCaPaths, wardenCaPin } from "./ca";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "warden-ca-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const mode = (path: string) => statSync(path).mode & 0o777;

describe("wardenCaPaths", () => {
	test("lives under <home>/ca", () => {
		expect(wardenCaPaths("/h")).toEqual({ dir: "/h/ca", certPath: "/h/ca/ca.pem", keyPath: "/h/ca/ca.key" });
	});
});

describe("ensureWardenCa", () => {
	test("creates a CA with a 0600 key in a 0700 dir", async () => {
		const paths = await ensureWardenCa({ home });
		expect(paths).toEqual(wardenCaPaths(home));
		expect(mode(paths.dir)).toBe(0o700);
		expect(mode(paths.keyPath)).toBe(0o600);
		const cert = new X509Certificate(readFileSync(paths.certPath));
		expect(cert.ca).toBe(true);
		expect(cert.subject).toContain("CN=Warden");
		expect(cert.verify(cert.publicKey)).toBe(true);
	});

	test("is idempotent: a second call keeps the same CA", async () => {
		const a = await ensureWardenCa({ home });
		const before = readFileSync(a.certPath, "utf8");
		await ensureWardenCa({ home });
		expect(readFileSync(a.certPath, "utf8")).toBe(before);
	});

	test("concurrent first calls end with one CA", async () => {
		await Promise.all([ensureWardenCa({ home }), ensureWardenCa({ home }), ensureWardenCa({ home })]);
		const paths = wardenCaPaths(home);
		const cert = new X509Certificate(readFileSync(paths.certPath));
		const key = readFileSync(paths.keyPath, "utf8");
		const leaf = await mintLeafCert("a.example.com", paths);
		expect(new X509Certificate(leaf.cert).verify(cert.publicKey)).toBe(true);
		expect(key).toContain("PRIVATE KEY");
	});
});

describe("rotateWardenCa", () => {
	test("replaces the CA and its pin", async () => {
		await ensureWardenCa({ home });
		const pin = await wardenCaPin({ home });
		await rotateWardenCa({ home });
		expect(await wardenCaPin({ home })).not.toBe(pin);
		expect(mode(wardenCaPaths(home).keyPath)).toBe(0o600);
	});
});

describe("wardenCaPin", () => {
	test("is the base64 sha256 of the DER SubjectPublicKeyInfo", async () => {
		const pin = await wardenCaPin({ home });
		expect(pin).toMatch(/^[A-Za-z0-9+/]{43}=$/);
		const { certPath } = wardenCaPaths(home);
		const proc = Bun.spawnSync([
			"sh",
			"-c",
			`openssl x509 -in '${certPath}' -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`,
		]);
		if (proc.exitCode !== 0) return;
		expect(pin).toBe(proc.stdout.toString().trim());
	});

	test("matches node's own SPKI export", async () => {
		const pin = await wardenCaPin({ home });
		const cert = new X509Certificate(readFileSync(wardenCaPaths(home).certPath));
		const der = cert.publicKey.export({ type: "spki", format: "der" });
		expect(pin).toBe(new Bun.CryptoHasher("sha256").update(der).digest("base64"));
	});
});

describe("mintLeafCert", () => {
	test("a DNS leaf: SAN = host, serverAuth, signed by the CA, at most 397 days", async () => {
		const paths = await ensureWardenCa({ home });
		const leaf = await mintLeafCert("api.example.com", paths);
		const cert = new X509Certificate(leaf.cert);
		const ca = new X509Certificate(readFileSync(paths.certPath));
		expect(cert.subjectAltName).toBe("DNS:api.example.com");
		expect(cert.verify(ca.publicKey)).toBe(true);
		expect(cert.checkIssued(ca)).toBe(true);
		expect(cert.ca).toBe(false);
		expect(cert.checkHost("api.example.com")).toBe("api.example.com");
		const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
		expect(days).toBeLessThanOrEqual(397);
		expect(Date.parse(cert.validFrom)).toBeLessThanOrEqual(Date.now());
		expect(Date.parse(cert.validTo)).toBeGreaterThan(Date.now());
		expect(leaf.key).toContain("PRIVATE KEY");
	});

	test("serverAuth is in the extended key usage", async () => {
		const paths = await ensureWardenCa({ home });
		const cert = new X509Certificate((await mintLeafCert("api.example.com", paths)).cert);
		expect(cert.keyUsage).toContain("1.3.6.1.5.5.7.3.1");
	});

	test("an IP host gets an IP SAN", async () => {
		const paths = await ensureWardenCa({ home });
		const cert = new X509Certificate((await mintLeafCert("127.0.0.1", paths)).cert);
		expect(cert.subjectAltName).toBe("IP Address:127.0.0.1");
	});

	test("is cached per host", async () => {
		const paths = await ensureWardenCa({ home });
		const a = await mintLeafCert("api.example.com", paths);
		const b = await mintLeafCert("api.example.com", paths);
		const c = await mintLeafCert("other.example.com", paths);
		expect(b.cert).toBe(a.cert);
		expect(c.cert).not.toBe(a.cert);
	});

	test("a rotated CA does not reuse the old CA's leaf", async () => {
		const paths = await ensureWardenCa({ home });
		const a = await mintLeafCert("api.example.com", paths);
		await rotateWardenCa({ home });
		const b = await mintLeafCert("api.example.com", paths);
		expect(b.cert).not.toBe(a.cert);
	});
});
