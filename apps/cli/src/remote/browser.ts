import type { CommandContext } from "../context";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `link` as the address to hand the OS opener, or `undefined` when it is not a web page warden opens: only `https:`,
 * and `http:` to this machine (a local warden-web, the `warden view` page). A link comes from the API, so a `file:` or
 * app-scheme link, a path or an option is never opened.
 */
function webLink(link: string): string | undefined {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return undefined;
	}
	if (url.hostname === "") return undefined;
	if (url.protocol === "https:") return url.href;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url.href : undefined;
}

/**
 * `open` on macOS, the URL handler on Windows, `xdg-open` elsewhere, for an `https:` link (or `http:` to this
 * machine). `false` only means the user opens the link themselves: the opener failed, or the link is not one warden opens.
 */
export async function openBrowser(ctx: CommandContext, link: string): Promise<boolean> {
	const url = webLink(link);
	if (url === undefined) return false;
	const os = ctx.os ?? process.platform;
	const cmd =
		os === "darwin"
			? ["open", url]
			: os === "win32"
				? ["rundll32", "url.dll,FileProtocolHandler", url]
				: ["xdg-open", url];
	const r = await ctx.exec(cmd, { timeoutMs: 10_000 }).catch(() => undefined);
	return r?.exitCode === 0;
}
