#!/usr/bin/env bun
/**
 * The legs of one workflow run side by side: `bun scripts/host-matrix/summary.ts ssh=<host-matrix.json> relay=<…>`,
 * printed as markdown. A leg whose file is missing or unreadable says `no report`.
 */
import { readFileSync } from "node:fs";
import { type LegReport, parseReport, sideBySideMarkdown } from "./matrix";

function readLeg(arg: string): LegReport {
	const at = arg.indexOf("=");
	const [leg, path] = [arg.slice(0, at), arg.slice(at + 1)];
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { leg, report: undefined };
	}
	const parsed = parseReport(text);
	if (parsed.success) return { leg, report: parsed.data };
	console.error(`${leg}: unreadable report ${path}: ${parsed.error}`);
	return { leg, report: undefined };
}

process.stdout.write(sideBySideMarkdown(process.argv.slice(2).map(readLeg)));
