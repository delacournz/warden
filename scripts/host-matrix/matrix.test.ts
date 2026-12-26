import { describe, expect, test } from "bun:test";
import {
	type CellDef,
	errorAnnotation,
	exitCodeOf,
	parseReport,
	report,
	runCells,
	sideBySideMarkdown,
	summaryMarkdown,
} from "./matrix";

function clock(step = 10): () => number {
	let t = 0;
	return () => {
		t += step;
		return t;
	};
}

type Id = "claim" | "push" | "drive" | "release";
const DEFS: readonly CellDef<Id>[] = [
	{ id: "claim", needs: [] },
	{ id: "push", needs: ["claim"] },
	{ id: "drive", needs: ["push"] },
	{ id: "release", needs: [], cleanup: true },
];

describe("runCells", () => {
	test("every cell passes, in order, with its duration", async () => {
		const ran: Id[] = [];
		const cells = await runCells(
			DEFS,
			async (id) => {
				ran.push(id);
				return { kind: "pass" };
			},
			{ now: clock(), aborted: () => false }
		);
		expect(ran).toEqual(["claim", "push", "drive", "release"]);
		expect(cells.map((c) => [c.id, c.status, c.ms])).toEqual([
			["claim", "pass", 10],
			["push", "pass", 10],
			["drive", "pass", 10],
			["release", "pass", 10],
		]);
		expect(exitCodeOf(cells, false)).toBe(0);
	});

	test("a failed cell skips what needs it, cleanup still runs, exit 1", async () => {
		const ran: Id[] = [];
		const cells = await runCells(
			DEFS,
			async (id) => {
				ran.push(id);
				return id === "push" ? { kind: "fail", detail: "no build" } : { kind: "pass" };
			},
			{ now: clock(), aborted: () => false }
		);
		expect(ran).toEqual(["claim", "push", "release"]);
		expect(cells[2]).toEqual({ id: "drive", status: "skipped", ms: 0, detail: "push did not pass" });
		expect(exitCodeOf(cells, false)).toBe(1);
	});

	test("a cell that throws fails and names the error; cleanup still runs", async () => {
		const cells = await runCells(
			DEFS,
			async (id) => {
				if (id === "claim") throw new Error("boom");
				return { kind: "pass" };
			},
			{ now: clock(), aborted: () => false }
		);
		expect(cells[0]).toMatchObject({ status: "fail", detail: "boom" });
		expect(cells[3]).toMatchObject({ id: "release", status: "pass" });
	});

	test("after an abort nothing but cleanup runs, and the run fails", async () => {
		let aborted = false;
		const ran: Id[] = [];
		const cells = await runCells(
			DEFS,
			async (id) => {
				ran.push(id);
				aborted = true;
				return { kind: "pass" };
			},
			{ now: clock(), aborted: () => aborted }
		);
		expect(ran).toEqual(["claim", "release"]);
		expect(cells[1]).toMatchObject({ status: "skipped", detail: "the run was aborted" });
		expect(exitCodeOf(cells, true)).toBe(1);
	});

	test("a cell may skip itself without failing the run, and reports each result as it lands", async () => {
		const seen: string[] = [];
		const cells = await runCells(
			DEFS,
			async (id) => (id === "drive" ? { kind: "skip", reason: "not cached" } : { kind: "pass", note: "n" }),
			{ now: clock(), aborted: () => false, onResult: (cell) => seen.push(cell.id) }
		);
		expect(seen).toEqual(["claim", "push", "drive", "release"]);
		expect(cells[2]).toMatchObject({ status: "skipped", detail: "not cached" });
		expect(cells[0]).toMatchObject({ status: "pass", detail: "n" });
		expect(exitCodeOf(cells, false)).toBe(0);
	});
});

describe("output", () => {
	const cells = [
		{ id: "claim", status: "pass", ms: 1200 },
		{ id: "push", status: "fail", ms: 5, detail: "a | b\nc" },
	] as const;

	test("the report is cell → status and ms", () => {
		expect(report(cells, false)).toEqual({
			ok: false,
			aborted: false,
			cells: { claim: { status: "pass", ms: 1200 }, push: { status: "fail", ms: 5, detail: "a | b\nc" } },
		});
	});

	test("the summary table keeps one row per cell whatever the detail holds", () => {
		expect(summaryMarkdown(cells)).toBe(
			[
				"| cell | result | ms | detail |",
				"|---|---|---|---|",
				"| claim | pass | 1200 |  |",
				"| push | fail | 5 | a \\| b c |",
				"",
			].join("\n")
		);
	});

	test("two legs share one table, a row per cell of either, and a missing report says so", () => {
		const ssh = report(cells, false);
		const relay = report(
			[
				{ id: "claim", status: "pass", ms: 7 },
				{ id: "extra", status: "pass", ms: 1 },
			],
			false
		);
		expect(
			sideBySideMarkdown([
				{ leg: "ssh", report: ssh },
				{ leg: "relay", report: relay },
				{ leg: "tailnet", report: undefined },
			])
		).toBe(
			[
				"| cell | ssh | relay | tailnet |",
				"|---|---|---|---|",
				"| claim | pass 1200 ms | pass 7 ms | no report |",
				"| push | fail 5 ms | - | no report |",
				"| extra | - | pass 1 ms | no report |",
				"",
			].join("\n")
		);
	});

	test("an annotation is one line and cannot carry a second workflow command", () => {
		expect(errorAnnotation("push", "x\n::add-mask::y 50%")).toBe(
			"::error title=host-matrix push::x : :add-mask: :y 50%25"
		);
	});
});

describe("parseReport", () => {
	test("reads the cells of a report document", () => {
		const text = JSON.stringify(report([{ id: "claim", status: "pass", ms: 7 }], false));
		expect(parseReport(text)).toEqual({ success: true, data: { cells: { claim: { status: "pass", ms: 7 } } } });
	});

	test("text that is not JSON, or has no cells, is an error rather than a throw", () => {
		for (const text of ["{", "null", "{}", '{"cells":[]}', '{"cells":"x"}']) {
			expect(parseReport(text)).toMatchObject({ success: false });
		}
	});

	test("a malformed cell stays, and the summary tells it from a cell the leg does not have", () => {
		const parsed = parseReport('{"cells":{"claim":{"status":"pass"},"push":null}}');
		if (!parsed.success) throw new Error(parsed.error);
		const other = parseReport('{"cells":{"claim":{"status":"pass","ms":1},"extra":{"status":"pass","ms":2}}}');
		if (!other.success) throw new Error(other.error);
		expect(
			sideBySideMarkdown([
				{ leg: "ssh", report: parsed.data },
				{ leg: "relay", report: other.data },
			])
		).toContain(
			["| claim | malformed | pass 1 ms |", "| push | malformed | - |", "| extra | - | pass 2 ms |"].join("\n")
		);
	});
});
