import createClient, { type Client } from "openapi-fetch";
import type { paths } from "./schema.generated";

/** `fetch` as warden injects it: always a URL string and an init whose body, if any, is a string. */
export type ApiFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The warden-api calls the CLI makes: paths, methods, query, headers and bodies are checked against the contract. */
export type ApiClient = Client<paths>;

export type ApiClientOptions = {
	baseUrl: string;
	token?: string;
	/** id or slug of the organization the calls act for; sent only with a token */
	organization?: string;
	/** default: the global fetch */
	fetch?: ApiFetch;
};

/** openapi-fetch hands over a `Request`; `ApiFetch` takes the URL and an init. */
async function sendRequest(send: ApiFetch, request: Request): Promise<Response> {
	const body = await request.text();
	return send(request.url, {
		method: request.method,
		headers: Object.fromEntries(request.headers.entries()),
		signal: request.signal,
		...(body !== "" ? { body } : {}),
	});
}

/** The URL without its trailing slashes. A loop, not `/\/+$/`: that takes quadratic time on a long run of slashes. */
function withoutTrailingSlashes(url: string): string {
	let end = url.length;
	while (end > 0 && url[end - 1] === "/") end--;
	return url.slice(0, end);
}

/**
 * A client for warden-api. It checks nothing at runtime: read a reply with `parseAs: "text"` and parse it, as an older
 * or newer server may answer something else. It throws whatever the fetch throws, and never retries.
 */
export function createApiClient(options: ApiClientOptions): ApiClient {
	const send: ApiFetch = options.fetch ?? ((input, init) => fetch(input, init));
	return createClient<paths>({
		baseUrl: withoutTrailingSlashes(options.baseUrl),
		fetch: (request) => sendRequest(send, request),
		headers: {
			accept: "application/json",
			...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
			...(options.token && options.organization ? { "x-warden-organization": options.organization } : {}),
		},
	});
}
