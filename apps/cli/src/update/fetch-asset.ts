import { createHash } from "node:crypto";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import type { Fetch } from "./npm-registry";
import { parseChecksums, releaseRepo } from "./release";

/** GitHub release asset holding every tarball's sha256 (`<hex>  <name>`). */
export const SUMS_ASSET = "SHA256SUMS";

/** Unpack a release tarball into `destDir` (created or replaced). Injected so the download logic stays pure. */
export type ExtractAsset = (tgz: Uint8Array, destDir: string) => AsyncResult<void>;

/** `version`: the release `v<version>` (or the override); `latest`: `fallbackBase`, because `base` had no `SHA256SUMS`. */
export type FetchedAsset = { dir: string; url: string; sha256: string; release: "version" | "latest" };

/**
 * Directory URL (no trailing slash) holding a release's assets and `SHA256SUMS`: the GitHub release for tag
 * `v<version>`, or the `overrideKey` env var (a mirror, or a `file`-served dir for tests).
 */
export function releaseBaseUrl(
	env: Readonly<Record<string, string | undefined>>,
	overrideKey: string,
	version: string
): string {
	const override = env[overrideKey];
	if (override) return override.replace(/\/+$/, "");
	return githubReleaseUrl(env, version);
}

/** The GitHub release `v<version>`'s download directory (no trailing slash). */
export function githubReleaseUrl(env: Readonly<Record<string, string | undefined>>, version: string): string {
	return `https://github.com/${releaseRepo(env)}/releases/download/v${version}`;
}

/** Hex sha256, as `SHA256SUMS` / `checksums.txt` list it. */
export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The latest GitHub release's download directory: a `fallbackBase` for a version with no release. */
export function latestReleaseBaseUrl(env: Readonly<Record<string, string | undefined>>): string {
	return `https://github.com/${releaseRepo(env)}/releases/latest/download`;
}

export type Got =
	| { kind: "ok"; data: Uint8Array }
	| { kind: "not-found"; error: string }
	| { kind: "failed"; error: string };

/** GET `url` as bytes; a 404 is `not-found` (the release lacks `asset`), anything else that fails is `failed`. */
export async function getAsset(fetch: Fetch, url: string, asset: string): Promise<Got> {
	try {
		const response = await fetch(url);
		if (response.status === 404) {
			return { kind: "not-found", error: `${url} not found (does the release include ${asset}?)` };
		}
		if (!response.ok) return { kind: "failed", error: `GET ${url} → HTTP ${response.status}` };
		return { kind: "ok", data: new Uint8Array(await response.arrayBuffer()) };
	} catch (error) {
		return { kind: "failed", error: `GET ${url} failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export type FetchAssetInput = {
	fetch: Fetch;
	extract: ExtractAsset;
	/** see `releaseBaseUrl` */
	base: string;
	/** tarball name, a key of `SHA256SUMS` */
	asset: string;
	/** where the tarball is extracted to */
	dir: string;
	/** tried only when `base` has no `SHA256SUMS` (a 404, never another error) */
	fallbackBase?: string;
};

/** `SHA256SUMS` of `base`, else (on a 404, when given) of `fallbackBase`. */
async function getSums(
	input: FetchAssetInput
): AsyncResult<{ base: string; body: Uint8Array; release: FetchedAsset["release"] }> {
	const { base, fallbackBase } = input;
	const sums = await getAsset(input.fetch, `${base}/${SUMS_ASSET}`, SUMS_ASSET);
	if (sums.kind === "ok") return ok({ base, body: sums.data, release: "version" });
	if (sums.kind === "failed" || !fallbackBase) return err(sums.error);
	const fallback = await getAsset(input.fetch, `${fallbackBase}/${SUMS_ASSET}`, SUMS_ASSET);
	if (fallback.kind === "ok") return ok({ base: fallbackBase, body: fallback.data, release: "latest" });
	return err(`${sums.error}; ${fallback.error}`);
}

/**
 * Download `asset` (from `fallbackBase` when `base` has no release), verify it against `SHA256SUMS`, and extract it
 * into `dir`. Nothing is extracted unless the checksum matches.
 */
export async function fetchReleaseAsset(input: FetchAssetInput): AsyncResult<FetchedAsset> {
	const { asset } = input;
	const sums = await getSums(input);
	if (!sums.success) return sums;
	const { base, release } = sums.data;
	const expected = parseChecksums(new TextDecoder().decode(sums.data.body)).get(asset);
	if (!expected) return err(`${base}/${SUMS_ASSET} has no entry for ${asset}`);

	const url = `${base}/${asset}`;
	const tgz = await getAsset(input.fetch, url, asset);
	if (tgz.kind !== "ok") return err(tgz.error);
	const actual = sha256Hex(tgz.data);
	if (actual !== expected) return err(`checksum mismatch for ${url}: expected ${expected}, got ${actual}`);

	const extracted = await input.extract(tgz.data, input.dir);
	if (!extracted.success) return extracted;
	return ok({ dir: input.dir, url, sha256: actual, release });
}
