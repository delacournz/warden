import { err, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";
import { hostMatches } from "./shaping";

/** What the proxy does with a `CONNECT` to a remapped host: decrypt it with a warden-signed leaf, or pass the bytes through. */
export type TlsMode = "terminate" | "passthrough";

/** Where a remapped host actually connects. `tls` unset = `terminate` for a `CONNECT` to port 443, `passthrough` otherwise. */
export type HostTarget = { host: string; port: number; tls?: TlsMode };

/** A `hosts` value: `host:port`, or `{ to, tls }`. */
export type HostSpec = string | { to: string; tls?: TlsMode | undefined };

/** Remap entries in config order: a glob (or hostname) to its resolved target. The first match wins. */
export type HostRemap = Record<string, HostTarget>;

/** `{port}` / `$WARDEN_PORT_<i>` / `${WARDEN_PORT_<i>}` in a `hosts` value. */
const PLACEHOLDER = /\{port\}|\$\{WARDEN_PORT_(\d+)\}|\$WARDEN_PORT_(\d+)/g;

/** A hostname or glob: no scheme, port, path or whitespace. */
const KEY = /^[^\s:/@?#]+$/;

function parseTarget(text: string): Result<HostTarget> {
	const at = text.lastIndexOf(":");
	if (at <= 0) return err("must be host:port");
	const host = text.slice(0, at);
	const portText = text.slice(at + 1);
	if (/[\s/@?#]/.test(host) || host.includes(":")) return err("host must be a bare hostname or IPv4 address");
	if (!/^\d+$/.test(portText)) return err("port must be a number");
	const port = Number(portText);
	if (port < 1 || port > 65_535) return err("port must be 1-65535");
	return ok({ host, port });
}

/** A `hosts` value is `host:port` once its placeholders hold a port. */
const targetTemplate = z.string().superRefine((value, ctx) => {
	const parsed = parseTarget(value.replace(PLACEHOLDER, "1"));
	if (!parsed.success) ctx.addIssue({ code: "custom", message: parsed.error });
});

const objectSpec = z.strictObject({ to: targetTemplate, tls: z.enum(["terminate", "passthrough"]).optional() });

/** A string or `{ to, tls }`; each form reports its own problem rather than a union error. */
const hostSpec = z.custom<HostSpec>().superRefine((value, ctx) => {
	const schema = typeof value === "string" ? targetTemplate : objectSpec;
	const parsed = schema.safeParse(value);
	if (parsed.success) return;
	for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
});

/** `hosts`: hostname or glob key (`*.example.com`) to `host:port` (may hold `{port}` / `$WARDEN_PORT_<i>`) or `{ to, tls }`. */
export const hostRemapSchema = z.record(
	z.string().regex(KEY, "must be a bare hostname or glob (no scheme, port or path)"),
	hostSpec
);

/**
 * Fill in the leased ports (`WARDEN_PORT_<i>`; `{port}` is the first, `WARDEN_PORT` the fallback) and parse each value.
 * An error names the host whose value could not be resolved.
 */
export function resolveHostTargets(
	hosts: Readonly<Record<string, HostSpec>>,
	env: Readonly<Record<string, string | undefined>>
): Result<HostRemap> {
	const out: HostRemap = {};
	for (const [glob, spec] of Object.entries(hosts)) {
		const value = typeof spec === "string" ? spec : spec.to;
		let missing: string | undefined;
		const filled = value.replace(PLACEHOLDER, (match, braced?: string, bare?: string) => {
			const index = braced ?? bare;
			const port = index === undefined ? (env.WARDEN_PORT_0 ?? env.WARDEN_PORT) : env[`WARDEN_PORT_${index}`];
			if (port === undefined || port === "") missing = match;
			return port ?? "";
		});
		if (missing !== undefined) return err(`hosts["${glob}"]: ${missing} needs a leased port (declare \`ports\`)`);
		const target = parseTarget(filled);
		if (!target.success) return err(`hosts["${glob}"]: ${target.error}`);
		out[glob] = typeof spec === "string" || spec.tls === undefined ? target.data : { ...target.data, tls: spec.tls };
	}
	return ok(out);
}

/** A `StartProxyOptions.resolve` for `hosts`: the first matching entry's target, any other host as requested. */
export function resolverFor(hosts: Readonly<HostRemap>): (host: string, port: number) => HostTarget {
	const entries = Object.entries(hosts);
	return (host, port) => {
		for (const [glob, target] of entries) if (hostMatches(glob, host)) return { host: target.host, port: target.port };
		return { host, port };
	};
}

/**
 * Whether a `CONNECT` to `host:port` is decrypted: the first matching entry's `tls`, else `terminate` for port 443 and
 * `passthrough` for any other port. A host no entry matches is never decrypted.
 */
export function terminatorFor(hosts: Readonly<HostRemap>): (host: string, port: number) => boolean {
	const entries = Object.entries(hosts);
	return (host, port) => {
		for (const [glob, target] of entries) {
			if (!hostMatches(glob, host)) continue;
			return (target.tls ?? (port === 443 ? "terminate" : "passthrough")) === "terminate";
		}
		return false;
	};
}
