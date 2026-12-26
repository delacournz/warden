/** The matrix itself: which cells run, in what order, what a failure skips, and how the result is written out. */

// type-only: the CI `summary` job runs `summary.ts` on a bare checkout, with nothing installed
import type { Result } from "@delacour/warden-types/result";

export type CellId =
	| "host-key"
	| "attach"
	| "host-add"
	| "host-doctor"
	| "claim"
	| "app-simulator"
	| "app-install"
	| "ui-open"
	| "ui-snapshot"
	| "ui-press"
	| "ui-wait"
	| "spec"
	| "view-frame"
	| "app-dev"
	| "dev-refused"
	| "release"
	| "device-isolation"
	| "device-gone"
	| "relay-bytes"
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

/** A cell as read back; `malformed` when the file names it without a status and a duration. */
type ReportedCell = { status: string; ms: number } | { status: "malformed"; ms?: never };

/** One leg's `host-matrix.json`, or undefined when it wrote none. */
export type LegReport = { leg: string; report: { cells: Record<string, ReportedCell> } | undefined };

const isCell = (value: unknown): value is ReportedCell =>
	typeof value === "object" &&
	value !== null &&
	typeof Reflect.get(value, "status") === "string" &&
	typeof Reflect.get(value, "ms") === "number";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A `host-matrix.json` document. */
export function parseReport(text: string): Result<NonNullable<LegReport["report"]>> {
	let document: unknown;
	try {
		document = JSON.parse(text);
	} catch (error) {
		return { success: false, error: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	const cells = isRecord(document) ? document.cells : undefined;
	if (!isRecord(cells)) return { success: false, error: "no cells object" };
	const read = (value: unknown): ReportedCell => (isCell(value) ? value : { status: "malformed" });
	const data = { cells: Object.fromEntries(Object.entries(cells).map(([id, c]) => [id, read(c)])) };
	return { success: true, data };
}

export function sideBySideMarkdown(legs: readonly LegReport[]): string {
	const ids = [...new Set(legs.flatMap((l) => Object.keys(l.report?.cells ?? {})))];
	const shown = (leg: LegReport, id: string): string => {
		if (leg.report === undefined) return "no report";
		const cell = leg.report.cells[id];
		if (cell === undefined) return "-";
		return cell.ms === undefined ? cell.status : `${cell.status} ${cell.ms} ms`;
	};
	return [
		`| cell | ${legs.map((l) => l.leg).join(" | ")} |`,
		`|---|${legs.map(() => "---|").join("")}`,
		...ids.map((id) => `| ${id} | ${legs.map((l) => shown(l, id)).join(" | ")} |`),
		"",
	].join("\n");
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
