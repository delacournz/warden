import { err, ok, type Result } from "@delacour/warden-types/result";

/** Where every warden-api serves the part of its contract the CLI calls. */
const SPEC_ROUTE = "/openapi/cli.json";
const PRODUCTION = "https://api.warden.co.nz";
const STAGING = "https://api.staging.warden.co.nz";
const LOCAL_PORT = "3010";

const USAGE = "usage: spec:pull [--staging | --local [port] | <url | file>]";

function isPort(text: string): boolean {
	return /^\d{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65_535;
}

/** The URL or file `spec:pull`'s arguments name. */
export function specSource(args: readonly string[]): Result<string> {
	const [first, second, ...rest] = args;
	if (rest.length > 0) return err(USAGE);
	if (first === "--local") {
		const port = second ?? LOCAL_PORT;
		return isPort(port) ? ok(`http://localhost:${port}${SPEC_ROUTE}`) : err(USAGE);
	}
	if (second !== undefined) return err(USAGE);
	if (first === undefined) return ok(`${PRODUCTION}${SPEC_ROUTE}`);
	if (first === "--staging") return ok(`${STAGING}${SPEC_ROUTE}`);
	return first === "" || first.startsWith("-") ? err(USAGE) : ok(first);
}
