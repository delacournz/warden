import type { CommandContext } from "../context";
import type { WardenApi } from "./api";
import type { Organization } from "./api.types";
import { openBrowser } from "./browser";

/**
 * An organization is created in the web app only: warden-api refuses a CLI's session one (`ORG_CREATE_WEB_ONLY`). So
 * the CLI opens the page and waits for the organization to show up in the account's list.
 */

const POLL_MS = 3_000;
const WAIT_MS = 10 * 60_000;

/**
 * The web app's create page. Signed out, it asks to sign in and comes back. The API names the web app to an account
 * with no organization only through the device login's link, which also holds on staging and self-hosted servers.
 */
export function createOrgPage(verificationUri: string): string | undefined {
	return URL.canParse(verificationUri) ? new URL("/welcome", verificationUri).href : undefined;
}

export type WebOrgResult = { kind: "created"; organization: Organization } | { kind: "failed"; message: string };

export type WebOrgOptions = {
	page: string;
	/** who must be signed in there: another account's organization would never show up here */
	email?: string;
	/** false = print the page instead of opening it */
	browser?: boolean;
};

/** Open `page` and wait for the organization, for an account that has none. For a person at a terminal. */
export async function createOrganizationInBrowser(
	ctx: CommandContext,
	api: Pick<WardenApi, "listOrganizations">,
	{ page, email, browser }: WebOrgOptions
): Promise<WebOrgResult> {
	const opened = browser !== false && (await openBrowser(ctx, page));
	const who = email === undefined ? "" : ` Sign in there as ${email}.`;
	ctx.err(`${opened ? "Opened" : "Open"} ${page} to create your organization.${who}`);
	const spinner = ctx.ui.spinner("waiting for the organization (Ctrl-C to stop)…");
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const deadline = ctx.now() + WAIT_MS;
	while (ctx.now() < deadline) {
		await sleep(POLL_MS);
		const orgs = await api.listOrganizations();
		if (orgs.success && orgs.data[0] !== undefined) {
			spinner.stop();
			return { kind: "created", organization: orgs.data[0] };
		}
		// a dropped poll is asked again; a session that ended is not coming back
		if (!orgs.success && orgs.error.kind === "unauthorized") {
			spinner.stop();
			return { kind: "failed", message: orgs.error.message };
		}
	}
	spinner.stop();
	return { kind: "failed", message: "no organization was created; once it is, run warden org create again" };
}
