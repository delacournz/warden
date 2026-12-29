import { createHash } from "node:crypto";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { shellQuote } from "./ssh";

/** An OpenSSH public key line: `<type> <base64 blob> [comment]`. */
export type PublicKey = { type: string; blob: string; comment?: string };

const KEY_TYPE =
	/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,3}$/;

/** A bare public key line (no authorized_keys options). */
export function parsePublicKey(raw: string): Result<PublicKey> {
	const [type, blob, ...rest] = raw.trim().split(/\s+/);
	if (type === undefined || blob === undefined || !KEY_TYPE.test(type) || !BASE64.test(blob)) {
		return err("not an OpenSSH public key (`ssh-ed25519 AAAA… comment`)");
	}
	const comment = rest.join(" ");
	return ok({ type, blob, ...(comment !== "" ? { comment } : {}) });
}

/** `SHA256:<base64, no padding>` of the key blob: what `ssh-keygen -l` prints and sshd logs. */
export function sshFingerprint(key: PublicKey): string {
	const digest = createHash("sha256").update(Buffer.from(key.blob, "base64")).digest("base64");
	return `SHA256:${digest.replace(/=+$/, "")}`;
}

export function formatPublicKey(key: PublicKey): string {
	return [key.type, key.blob, key.comment].filter((p): p is string => p !== undefined).join(" ");
}

/** The comment `warden host setup` gives the laptop key it makes: who the key's owner is on a host. */
export function keyComment(machineId: string, user: string): string {
	return `warden:${machineId}:${user}`;
}

const COMMENT = /^warden:([A-Za-z0-9._@+-]{1,128}):([A-Za-z0-9._@+-]{1,128})$/;

export function parseKeyComment(comment: string | undefined): { machineId: string; user: string } | undefined {
	const match = comment === undefined ? null : COMMENT.exec(comment);
	return match?.[1] !== undefined && match[2] !== undefined ? { machineId: match[1], user: match[2] } : undefined;
}

/**
 * The only `-L` target a granted key may open: TEST-NET-1 (RFC 5737), never routed. sshd has no `permitopen="none"` in
 * authorized_keys (it rejects the whole key), and one permitopen limits every `-L`, TCP and Unix socket alike.
 */
export const NO_LOCAL_FORWARD = "192.0.2.1:9";
/**
 * The host ports a forwarded Metro may listen on: where `warden dev --host` asks first (`HOST_METRO_FROM`) and the
 * 31 after it. A host leases a served caller no port outside them ({@link isTunnelPort}), so a grant lists exactly
 * these: one session takes one port, and 32 is several times the devices one runner hosts.
 */
export const TUNNEL_PORTS = { from: 8091, count: 32 } as const;
/** the one port a bare React Native app on an Android emulator dials (`BARE_ANDROID_PORT`): listed only when asked for */
export const BARE_ANDROID_LISTEN_PORT = 8081;

/** Whether a host may lease `port` to a served caller for a `-R` forward. */
export function isTunnelPort(port: number): boolean {
	return (
		port === BARE_ANDROID_LISTEN_PORT || (port >= TUNNEL_PORTS.from && port < TUNNEL_PORTS.from + TUNNEL_PORTS.count)
	);
}

/**
 * Where a `-R` may listen, as `127.0.0.1:<port>` (`warden dev --host` binds exactly that): the tunnel ports, and
 * 8081 first when `bareAndroid`.
 */
export function remoteListen(opts: { bareAndroid?: boolean } = {}): string[] {
	const ports = Array.from({ length: TUNNEL_PORTS.count }, (_, i) => TUNNEL_PORTS.from + i);
	return [...(opts.bareAndroid === true ? [BARE_ANDROID_LISTEN_PORT] : []), ...ports].map((p) => `127.0.0.1:${p}`);
}

/**
 * The `authorized_keys` line a grant writes: the key may only run `__host-serve --key <fingerprint>` (`restrict`
 * turns off pty, agent and X11 forwarding). Port forwarding is back on for `warden dev --host`'s one `-R`, held to
 * the host's loopback on {@link remoteListen}'s ports, one `permitlisten` each (never `127.0.0.1:*`: any other
 * loopback port belongs to another lease or to the host's own tools); no `-L` can reach anything. A remote
 * Unix-socket `-R` is not limited by authorized_keys: the host's sshd needs `AllowStreamLocalForwarding no` for that.
 */
export function authorizedLine(
	self: readonly string[],
	fingerprint: string,
	key: PublicKey,
	opts: { bareAndroid?: boolean } = {}
): string {
	const command = [...self.map(shellQuote), "__host-serve", "--key", fingerprint].join(" ").replaceAll('"', '\\"');
	const listen = remoteListen(opts)
		.map((at) => `permitlisten="${at}"`)
		.join(",");
	return `command="${command}",restrict,port-forwarding,permitopen="${NO_LOCAL_FORWARD}",${listen} ${formatPublicKey(key)}`;
}

/** Whether an `authorized_keys` line was written to let its key listen on 8081 (a `127.0.0.1:*` line was not). */
export function allowsBareAndroid(line: string): boolean {
	return line.includes(`permitlisten="127.0.0.1:${BARE_ANDROID_LISTEN_PORT}"`);
}

/** The line(s) of `text` that hold key `blob`. */
export function authorizedLinesOf(text: string, blob: string): string[] {
	return text.split("\n").filter((l) => l.split(/\s+/).includes(blob));
}

function linesWithout(text: string, blob: string): { kept: string[]; removed: number } {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const kept = lines.filter((l) => !l.split(/\s+/).includes(blob));
	return { kept, removed: lines.length - kept.length };
}

/** `text` with `key`'s line(s) replaced by `line`, everything else untouched. */
export function upsertAuthorized(text: string, key: PublicKey, line: string): string {
	const { kept } = linesWithout(text, key.blob);
	return `${[...kept, line].join("\n")}\n`;
}

export function removeAuthorized(text: string, blob: string): { text: string; removed: number } {
	const { kept, removed } = linesWithout(text, blob);
	return { text: kept.length > 0 ? `${kept.join("\n")}\n` : "", removed };
}
