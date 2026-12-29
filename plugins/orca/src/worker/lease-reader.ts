import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import type { ListProblem } from "./devices";
import type { Warden } from "./find-warden";
import type { AgentLease } from "./leases";

/** Every open panel polls; one run of warden answers all of them. */
const SHARED_MS = 700;
/** Looking for warden starts a login shell, so a miss is remembered for a while. */
const MISSING_MS = 30_000;

export type LeaseReader = {
	read(options: { fresh: boolean }): AsyncResult<AgentLease[], ListProblem>;
	/** The warden the leases are read with. */
	warden(): AsyncResult<Warden>;
	/** Forgets which warden was found and its last answer. */
	reset(): void;
};

export function createLeaseReader(deps: {
	now: () => number;
	find: () => AsyncResult<Warden>;
	list: (warden: Warden) => AsyncResult<AgentLease[]>;
}): LeaseReader {
	type Search = { found: AsyncResult<Warden>; missedAt?: number };
	let search: Search | undefined;
	let last: { answer: AsyncResult<AgentLease[], ListProblem>; settledAt?: number } | undefined;

	function currentSearch(): Search {
		if (search?.missedAt !== undefined && deps.now() - search.missedAt >= MISSING_MS) search = undefined;
		search ??= { found: deps.find() };
		return search;
	}

	async function run(): AsyncResult<AgentLease[], ListProblem> {
		const current = currentSearch();
		const found = await current.found;
		if (!found.success) {
			current.missedAt ??= deps.now();
			return { success: false, error: { code: "no-warden" } };
		}
		const listed: Result<AgentLease[]> = await deps.list(found.data);
		if (listed.success) return ok(listed.data);
		if (search === current) search = undefined;
		return { success: false, error: { code: "warden-failed", message: listed.error } };
	}

	return {
		read({ fresh }) {
			const shared = last && (last.settledAt === undefined || deps.now() - last.settledAt < SHARED_MS);
			if (!fresh && last && shared) return last.answer;
			const entry: NonNullable<typeof last> = { answer: run() };
			last = entry;
			return entry.answer.finally(() => {
				entry.settledAt = deps.now();
			});
		},
		warden: () => currentSearch().found,
		reset() {
			search = undefined;
			last = undefined;
		},
	};
}
