import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClaimErrorCode } from "@delacour/warden-core/claim-errors";
import type { HostRecord, SshTarget } from "@delacour/warden-core/hosts/registry";
import { ensurePrivateDir, nodePrivateFs, privateTmpDir } from "@delacour/warden-core/private-fs";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { selfCommand } from "../self-command";

/** Where a host's pinned `known_hosts` lives under `$WARDEN_HOME`. */
export function hostKnownHosts(home: string, name: string): string {
	return join(home, "hosts", `${name}.known_hosts`);
}

/**
 * macOS caps a unix socket path at 104 bytes (Linux 108), and ssh appends `.<16 chars>` while it creates the control
 * socket.
 */
const SOCKET_PATH_MAX = 104;
const SSH_SUFFIX_LEN = 17;
const CONTROL_NAME_LEN = 16;

/**
 * The control socket's name: one per home and host identity. The key is part of it, so the setup shell key's master
 * never carries a granted key's calls (those must go through the forced command), and so are the home and the host
 * name, because a long home shares the fallback directory and each host pins its own `known_hosts`.
 */
function controlName(host: HostRecord, home: string): string {
	const { user, hostname, port } = host.ssh;
	const identity = [home, host.name, host.identity, user, hostname, port, host.jump, host.proxyCommand];
	return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, CONTROL_NAME_LEN);
}

function fitsSocket(dir: string): boolean {
	return Buffer.byteLength(dir) + 1 + CONTROL_NAME_LEN + SSH_SUFFIX_LEN < SOCKET_PATH_MAX;
}

/**
 * The per-user socket directory, private to `uid`. One others could write to is refused rather than tightened: a
 * socket may already have been planted in it.
 */
function usableSharedDir(dir: string, uid: number): boolean {
	try {
		if ((lstatSync(dir).mode & 0o022) !== 0) return false;
	} catch {
		// not there yet: `ensurePrivateDir` makes it
	}
	return ensurePrivateDir(dir, { noFollow: true }, { ...nodePrivateFs, uid: () => uid }).success;
}

/**
 * `$WARDEN_HOME/hosts/cm`, made if need be. ssh exits 255 when it cannot bind its control socket, so a directory that
 * cannot be made or written means no shared connection.
 */
function usableOwnDir(dir: string): boolean {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		accessSync(dir, constants.W_OK | constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Where this host's shared connection keeps its socket, with the directory made: `$WARDEN_HOME/hosts/cm`, or the
 * per-user socket directory (`privateTmpDir`) when the home is too long for a socket path. Undefined = no safe place,
 * so no shared connection.
 */
function controlSocketPath(host: HostRecord, opts: SshArgvOptions): string | undefined {
	const name = controlName(host, opts.home);
	const own = join(opts.home, "hosts", "cm");
	if (fitsSocket(own)) {
		return usableOwnDir(own) ? join(own, name) : undefined;
	}
	const uid = opts.uid ?? process.getuid?.();
	if (uid === undefined) return undefined;
	const root = opts.socketRoot;
	const shared = root === undefined ? privateTmpDir() : join(root, `warden-${uid}`);
	return fitsSocket(shared) && usableSharedDir(shared, uid) ? join(shared, name) : undefined;
}

const HOSTNAME = /^[A-Za-z0-9._:%[\]-]+$/;
const USER = /^[A-Za-z0-9._-]+$/;

/** `user@hostname[:port]` → its parts; refuses anything ssh could read as an option. */
export function parseSshTarget(raw: string): Result<SshTarget> {
	const at = raw.lastIndexOf("@");
	const user = at >= 0 ? raw.slice(0, at) : undefined;
	let rest = at >= 0 ? raw.slice(at + 1) : raw;
	let port: number | undefined;
	const colon = rest.lastIndexOf(":");
	if (colon > 0 && !rest.startsWith("[") && rest.indexOf(":") === colon) {
		const value = rest.slice(colon + 1);
		port = Number(value);
		if (!/^\d+$/.test(value) || port < 1 || port > 65535) return err(`--ssh ${raw}: bad port ${value}`);
		rest = rest.slice(0, colon);
	}
	if (rest === "" || rest.startsWith("-") || !HOSTNAME.test(rest)) return err(`--ssh ${raw}: not user@host[:port]`);
	if (user !== undefined && (user === "" || !USER.test(user))) return err(`--ssh ${raw}: bad user`);
	return ok({ ...(user !== undefined ? { user } : {}), hostname: rest, ...(port !== undefined ? { port } : {}) });
}

export function formatSshTarget(target: SshTarget): string {
	return `${target.user !== undefined ? `${target.user}@` : ""}${target.hostname}${target.port !== undefined ? `:${target.port}` : ""}`;
}

const SAFE_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/;

/** One word for a POSIX shell: as is when safe, else single-quoted. */
export function shellQuote(word: string): string {
	if (word !== "" && SAFE_WORD.test(word)) return word;
	return `'${word.replaceAll("'", "'\\''")}'`;
}

/** The words of a command line as a POSIX shell splits them (quotes and backslashes; no expansion). */
export function shellSplit(line: string): Result<string[]> {
	const words: string[] = [];
	let word = "";
	let inWord = false;
	let i = 0;
	while (i < line.length) {
		const c = line[i] ?? "";
		if (c === "'") {
			const end = line.indexOf("'", i + 1);
			if (end < 0) return err("unterminated single quote");
			word += line.slice(i + 1, end);
			inWord = true;
			i = end + 1;
		} else if (c === '"') {
			let j = i + 1;
			for (; j < line.length && line[j] !== '"'; j++) {
				if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1] ?? "")) j++;
				word += line[j];
			}
			if (j >= line.length) return err("unterminated double quote");
			inWord = true;
			i = j + 1;
		} else if (c === "\\" && i + 1 < line.length) {
			word += line[i + 1];
			inWord = true;
			i += 2;
		} else if (c === " " || c === "\t" || c === "\n") {
			if (inWord) words.push(word);
			word = "";
			inWord = false;
			i++;
		} else {
			word += c;
			inWord = true;
			i++;
		}
	}
	if (inWord) words.push(word);
	return ok(words);
}

/**
 * A relayed host's stand-in for ssh: `warden __relay-dial --api <url> --host-id <id> --name <host> [--relay-url <relay>] -- <cmd…>`
 * carries the same stdio and exit code over the relay service (255 = the relay failed). Forwards (`-R`, `-t`) have no relay equivalent and are dropped;
 * callers that need one refuse a relayed host first.
 */
export function relayArgv(host: HostRecord, cmd: readonly string[], dialer: readonly string[]): string[] {
	const r = host.relay;
	if (r === undefined) return [...cmd];
	return [
		...dialer,
		"__relay-dial",
		"--api",
		r.apiUrl,
		"--host-id",
		r.hostId,
		"--name",
		host.name,
		...(r.relayUrl !== undefined ? ["--relay-url", r.relayUrl] : []),
		...(r.network !== undefined ? ["--network", r.network] : []),
		...(r.account !== undefined ? ["--account", r.account] : []),
		...(r.organization !== undefined ? ["--organization", r.organization] : []),
		"--",
		...cmd,
	];
}

export type SshArgvOptions = {
	/** the warden argv that dials a relayed host (default: this one) */
	dialer?: readonly string[];
	home: string;
	/** first contact: pin the host key ssh is shown (`accept-new`), never accept a changed one */
	trustNew?: boolean;
	/** share one connection per host for 60 s (default true); a long-lived stdio channel skips it */
	control?: boolean;
	/** `-R` / `-L` / `-N` arguments (warden dev --host) */
	forwards?: readonly string[];
	/** where a long home puts its control socket (default `/tmp`) and who must own it (default: this user) */
	socketRoot?: string;
	uid?: number;
};

/**
 * `ssh … <target> -- <cmd…>` for a host: key auth only (`BatchMode`), the host key checked against the one pinned
 * for it (`StrictHostKeyChecking=yes`, its own `known_hosts`), no agent or X11 forwarding, no tty, keepalives so a
 * dead link is noticed in ~45 s, and one shared connection per host. Each word of `cmd` is quoted for the remote shell.
 */
export function sshArgv(host: HostRecord, cmd: readonly string[], opts: SshArgvOptions): string[] {
	if (host.relay !== undefined) return relayArgv(host, cmd, opts.dialer ?? selfCommand());
	const argv = [
		"ssh",
		"-T",
		"-o",
		"BatchMode=yes",
		"-o",
		`StrictHostKeyChecking=${opts.trustNew ? "accept-new" : "yes"}`,
		"-o",
		`UserKnownHostsFile=${hostKnownHosts(opts.home, host.name)}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ForwardX11=no",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=3",
		"-o",
		"LogLevel=ERROR",
	];
	if (host.identity !== undefined) argv.push("-i", host.identity, "-o", "IdentitiesOnly=yes");
	const controlPath = opts.control === false ? undefined : controlSocketPath(host, opts);
	if (controlPath !== undefined) {
		argv.push("-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath}`, "-o", "ControlPersist=60s");
	}
	if (host.proxyCommand !== undefined) argv.push("-o", `ProxyCommand=${host.proxyCommand}`);
	if (host.jump !== undefined) argv.push("-J", host.jump);
	argv.push(...(opts.forwards ?? []));
	if (host.ssh.port !== undefined) argv.push("-p", String(host.ssh.port));
	argv.push(host.ssh.user !== undefined ? `${host.ssh.user}@${host.ssh.hostname}` : host.ssh.hostname);
	argv.push("--", ...cmd.map(shellQuote));
	return argv;
}

const AUTH_FAILURE =
	/Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key .* (?:not known|differs)|Too many authentication failures/i;

/** What an ssh exit means for warden: 255 is ssh's own failure (auth vs reach); any other code is the remote command's. */
export function classifySshFailure(
	exitCode: number,
	stderr: string
): Extract<ClaimErrorCode, "HOST_AUTH" | "HOST_UNREACHABLE"> | undefined {
	if (exitCode !== 255) return undefined;
	return AUTH_FAILURE.test(stderr) ? "HOST_AUTH" : "HOST_UNREACHABLE";
}
