import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deleteGrant, getGrant, listGrants, putGrant } from "@delacour/warden-core/hosts/registry";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { selfCommand } from "../self-command";
import {
	allowsBareAndroid,
	authorizedLine,
	authorizedLinesOf,
	type PublicKey,
	parseKeyComment,
	parsePublicKey,
	removeAuthorized,
	sshFingerprint,
	upsertAuthorized,
} from "./keys";

/** Host side of `warden host`: who may come in through `__host-serve`. */

export type GrantOptions = {
	key: string;
	machine?: string;
	user?: string;
	/** default `~/.ssh/authorized_keys` */
	authorizedKeys?: string;
	/** the warden the forced command runs (default: this one) */
	warden?: string;
	/** revoke other keys granted to the same machine id first (else such a grant is refused) */
	replace?: boolean;
	/** also let the key listen on port 8081 (a bare React Native app on an Android emulator dials only that) */
	bareAndroid?: boolean;
};

export type GrantOutcome = {
	fingerprint: string;
	machineId: string;
	user: string;
	authorizedKeys: string;
	/** fingerprints of the other keys of this machine id that `--replace` revoked */
	replaced?: string[];
	/** the key may listen on port 8081 as well as the tunnel ports */
	bareAndroid?: true;
};

export function authorizedKeysPath(ctx: CommandContext, path: string | undefined): string {
	return path ?? join(ctx.env.HOME ?? "", ".ssh", "authorized_keys");
}

function readText(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function writeAuthorized(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
}

/** `--key` is a key line or a path to a `.pub` file. */
function readKey(raw: string): Result<PublicKey> {
	const text =
		!raw.startsWith("ssh-") && !raw.startsWith("ecdsa-") && !raw.startsWith("sk-") && existsSync(raw)
			? readFileSync(raw, "utf8")
			: raw;
	return parsePublicKey(text);
}

/**
 * Record the grant and write the forced-command line (replacing an earlier one for the same key). Owner identity on
 * the host is the machine id, so a second key for a machine id already granted is refused unless `replace`, which
 * revokes the other key(s) first.
 */
export function grantKey(ctx: CommandContext, opts: GrantOptions, now: number): Result<GrantOutcome> {
	const key = readKey(opts.key);
	if (!key.success) return key;
	const fromComment = parseKeyComment(key.data.comment);
	const machineId = opts.machine ?? fromComment?.machineId;
	const user = opts.user ?? fromComment?.user;
	if (machineId === undefined || user === undefined) {
		return err("the key's comment is not `warden:<machineId>:<user>`: pass --machine and --user");
	}
	const fingerprint = sshFingerprint(key.data);
	const path = authorizedKeysPath(ctx, opts.authorizedKeys);
	const others = listGrants(ctx.store()).filter((g) => g.machineId === machineId && g.fingerprint !== fingerprint);
	if (others.length > 0 && opts.replace !== true) {
		return err(
			`machine id ${machineId} is already granted to ${others.map((g) => g.fingerprint).join(", ")}: a second key would act as the same owner. Pass --replace to revoke it, or another --machine`
		);
	}
	for (const other of others) {
		const revoked = revokeKey(ctx, { key: other.fingerprint, authorizedKeys: path });
		if (!revoked.success) return revoked;
	}
	const self = opts.warden !== undefined ? [opts.warden] : selfCommand();
	const before = readText(path);
	// asked for once, kept by every later grant of the same key (`host setup` again), until the key is revoked
	const bareAndroid = opts.bareAndroid === true || authorizedLinesOf(before, key.data.blob).some(allowsBareAndroid);
	writeAuthorized(
		path,
		upsertAuthorized(before, key.data, authorizedLine(self, fingerprint, key.data, { bareAndroid }))
	);
	putGrant(ctx.store(), { fingerprint, machineId, user, publicKey: key.data.blob, addedAt: now });
	const replaced = others.map((g) => g.fingerprint);
	return ok({
		fingerprint,
		machineId,
		user,
		authorizedKeys: path,
		...(replaced.length > 0 ? { replaced } : {}),
		...(bareAndroid ? { bareAndroid: true as const } : {}),
	});
}

/** Drop a grant by fingerprint or key, and its authorized_keys line. */
export function revokeKey(
	ctx: CommandContext,
	opts: { key: string; authorizedKeys?: string }
): Result<{ fingerprint: string; removedLines: number }> {
	const parsed = opts.key.startsWith("SHA256:") ? undefined : readKey(opts.key);
	if (parsed !== undefined && !parsed.success) return parsed;
	const fingerprint = parsed?.success ? sshFingerprint(parsed.data) : opts.key;
	const grant = getGrant(ctx.store(), fingerprint);
	const blob = parsed?.success ? parsed.data.blob : grant?.publicKey;
	if (grant === undefined && blob === undefined) return err(`no grant for ${fingerprint}`);
	deleteGrant(ctx.store(), fingerprint);
	const path = authorizedKeysPath(ctx, opts.authorizedKeys);
	let removedLines = 0;
	if (blob !== undefined && existsSync(path)) {
		const removed = removeAuthorized(readText(path), blob);
		removedLines = removed.removed;
		if (removed.removed > 0) writeAuthorized(path, removed.text);
	}
	return ok({ fingerprint, removedLines });
}
