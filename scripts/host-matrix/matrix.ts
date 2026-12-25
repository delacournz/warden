/** The matrix itself: which cells run, in what order, what a failure skips, and how the result is written out. */

export type CellId =
	| "host-key"
	| "attach"
	| "host-add"
	| "host-doctor"
	| "claim"
	| "app-simulator"
	| "ui-open"
	| "ui-snapshot"
	| "ui-press"
	| "ui-wait"
	| "spec"
	| "view-frame"
	| "app-dev"
	| "release"
	| "device-isolation"
	| "device-gone"
	| "attach-stop";

export type CellDef<Id extends string = CellId> = {
	id: Id;
	/** cells that must have passed first */
	needs: readonly Id[];
	/** runs whatever happened before it, an abort included */
	cleanup?: boolean;
};

export type Outcome =
	| { kind: "pass"; note?: string }
	| { kind: "fail"; detail: string }
	| { kind: "skip"; reason: string };

export type CellResult<Id extends string = CellId> = {
	id: Id;
	status: "pass" | "fail" | "skipped";
	ms: number;
	detail?: string;
};

export type RunCellsOptions<Id extends string> = {
	now: () => number;
	aborted: () => boolean;
	onResult?: (cell: CellResult<Id>) => void;
};

function resultOf<Id extends string>(id: Id, outcome: Outcome, ms: number): CellResult<Id> {
	switch (outcome.kind) {
		case "pass":
			return { id, status: "pass", ms, ...(outcome.note !== undefined ? { detail: outcome.note } : {}) };
		case "fail":
			return { id, status: "fail", ms, detail: outcome.detail };
		case "skip":
			return { id, status: "skipped", ms, detail: outcome.reason };
	}
}

/** Run `defs` in order: a cell whose needs did not pass is skipped, as is all but cleanup after an abort. */
export async function runCells<Id extends string>(
	defs: readonly CellDef<Id>[],
	run: (id: Id) => Promise<Outcome>,
	opts: RunCellsOptions<Id>
): Promise<CellResult<Id>[]> {
	const results: CellResult<Id>[] = [];
	const passed = new Set<Id>();
	const blockedBy = (def: CellDef<Id>): string | undefined => {
		if (def.cleanup) return undefined;
		if (opts.aborted()) return "the run was aborted";
		const need = def.needs.find((id) => !passed.has(id));
		return need === undefined ? undefined : `${need} did not pass`;
	};
	for (const def of defs) {
		const blocked = blockedBy(def);
		let result: CellResult<Id>;
		if (blocked !== undefined) {
			result = { id: def.id, status: "skipped", ms: 0, detail: blocked };
		} else {
			const started = opts.now();
			const outcome = await run(def.id).catch(
				(error: unknown): Outcome => ({ kind: "fail", detail: error instanceof Error ? error.message : String(error) })
			);
			result = resultOf(def.id, outcome, opts.now() - started);
		}
		if (result.status === "pass") passed.add(def.id);
		results.push(result);
		opts.onResult?.(result);
	}
	return results;
}

export function exitCodeOf<Id extends string>(cells: readonly CellResult<Id>[], aborted: boolean): 0 | 1 {
	return aborted || cells.some((c) => c.status === "fail") ? 1 : 0;
}

/** `host-matrix.json`: cell → status and duration. */
export function report<Id extends string>(cells: readonly CellResult<Id>[], aborted: boolean) {
	return {
		ok: exitCodeOf(cells, aborted) === 0,
		aborted,
		cells: Object.fromEntries(cells.map(({ id, ...rest }) => [id, rest])),
	};
}

const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ");

export function summaryMarkdown<Id extends string>(cells: readonly CellResult<Id>[]): string {
	const rows = cells.map(
		(c) => `| ${c.id} | ${c.status} | ${c.ms} | ${oneLine(c.detail ?? "").replaceAll("|", "\\|")} |`
	);
	return ["| cell | result | ms | detail |", "|---|---|---|---|", ...rows, ""].join("\n");
}

/** A GitHub error annotation naming the cell; the detail comes from subprocess output, so it is defused. */
export function errorAnnotation(cell: string, detail: string): string {
	const safe = oneLine(detail).replaceAll("%", "%25").replaceAll("::", ": :");
	return `::error title=host-matrix ${cell}::${safe}`;
}
