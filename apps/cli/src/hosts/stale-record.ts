import { getHost } from "@delacour/warden-core/hosts/registry";
import type { Store } from "@delacour/warden-core/store";
import type { Result } from "@delacour/warden-types/result";
import type { RelayHost } from "../remote/api.types";
import type { AuthPin } from "../remote/context";
import type { RelayFailure } from "./relay-dial";
import type { RunnerRef } from "./runner-network";

const LIST_TIMEOUT_MS = 5000;

export type NoAccessInput = {
	/** the local host the command named; `host add --cloud` dials before it has recorded one */
	name: string | undefined;
	runner: RunnerRef;
	/** the API `listRunners` asks */
	sessionApiUrl: string;
	/** the account and organization the dial was made for */
	pinned: AuthPin;
	/** the ones a command here uses without a record; undefined = none can be used */
	active: AuthPin | undefined;
	/** the runners of the account and organization the dial was made for */
	listRunners: () => Promise<Result<ReadonlyArray<Pick<RelayHost, "id" | "name">>, unknown>>;
	timeoutMs?: number;
};

const samePin = (a: AuthPin, b: AuthPin | undefined): boolean =>
	b !== undefined && a.account === b.account && a.organizationId === b.organizationId;

/**
 * Why a runner said `no-access`: `stale-record` when the local record `name` points to one that is no longer among the
 * organization's runners, else `no-access` as it was. Never moves the record: one that says which runner it
 * is for was moved before this (`runner-replaced.ts`); for the rest, which runner is meant now is the member's to say.
 */
export async function explainNoAccess(store: Store, o: NoAccessInput): Promise<RelayFailure> {
	const plain: RelayFailure = { kind: "no-access" };
	const { name, runner } = o;
	if (name === undefined || o.sessionApiUrl !== runner.apiUrl) return plain;
	const relay = getHost(store, name)?.relay;
	if (relay?.hostId !== runner.hostId || relay.apiUrl !== runner.apiUrl) return plain;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), o.timeoutMs ?? LIST_TIMEOUT_MS);
	});
	const listed = await Promise.race([o.listRunners(), timeout]);
	clearTimeout(timer);
	if (!listed?.success || listed.data.some((r) => r.id === runner.hostId)) return plain;
	const { length } = listed.data.filter((r) => r.name === name);
	return {
		kind: "stale-record",
		name,
		sameName: length === 0 ? "none" : length === 1 ? "one" : "several",
		// once the record is gone, the name is looked up under the active ones
		...(samePin(o.pinned, o.active) ? {} : { under: o.pinned }),
	};
}
