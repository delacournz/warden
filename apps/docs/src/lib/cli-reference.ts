/** Parsers behind `cli-reference.test.ts`: the CLI's `--help` snapshot on one side, `reference/cli.mdx` on the other. */

/** One command as `--help` prints it: its path without `warden`, and its long flags. */
export type HelpCommand = { path: string; flags: string[] };

/** One markdown heading of the reference: the commands it names, the text before its first child, and all of it. */
export type Section = { commands: string[]; level: number; own: string; full: string };

const SNAPSHOT_ENTRY = /^exports\[`[^\n]*`\] = `\n"([\s\S]*?)"\n`;$/gm;
const HEADER = /^\$ warden (.+) --help$/;
const LONG_FLAG = /^ {2}(?:-\w, )?(--[a-z][\w-]*)/;

/** The commands of one snapshot entry: its `$ warden … --help` blocks and the long flags under `Options:`. */
function entryCommands(text: string): HelpCommand[] {
	const commands: HelpCommand[] = [];
	let inOptions = false;
	for (const line of text.split("\n")) {
		const header = HEADER.exec(line);
		if (header) commands.push({ path: header[1] ?? "", flags: [] });
		if (header || /^\S.*:$/.test(line)) inOptions = line === "Options:";
		const flag = inOptions ? LONG_FLAG.exec(line)?.[1] : undefined;
		if (flag) commands.at(-1)?.flags.push(flag);
	}
	return commands;
}

/** Every command and subcommand with its own `$ warden … --help` block in the snapshot. */
export function helpCommands(snapshot: string): HelpCommand[] {
	return [...snapshot.matchAll(SNAPSHOT_ENTRY)].flatMap((entry) =>
		entryCommands((entry[1] ?? "").replace(/\\([`\\$])/g, "$1"))
	);
}

/** Is `name` one of the commands `warden --help` lists (the first entry of the snapshot)? */
export function listedByRootHelp(snapshot: string, name: string): boolean {
	const root = snapshot.slice(0, snapshot.indexOf("`;"));
	return new RegExp(`^ {2}${name}(?=[ |\\n])`, "m").test(root);
}

/** `warden host service status | start | stop` names `host service` and each of its three subcommands. */
function headingCommands(title: string): string[] {
	return [...title.matchAll(/`warden ([^`]+)`/g)].flatMap((span) => {
		const words = (span[1] ?? "").split(/\s+/);
		const path: string[] = [];
		let index = 0;
		while (/^[a-z][a-z0-9-]*$/.test(words[index] ?? "") && words[index + 1] !== "|") path.push(words[index++] ?? "");
		const rest = words.slice(index).join(" ").replace(/^\[/, "").replace(/\]$/, "");
		const alternatives = /^[a-z-]+(?:\s*\|\s*[a-z-]+)+$/.test(rest) ? rest.split("|").map((w) => w.trim()) : [];
		return [path.join(" "), ...alternatives.map((leaf) => [...path, leaf].join(" "))];
	});
}

type Heading = { title: string; level: number; line: number };

export function sections(mdx: string): Section[] {
	const lines = mdx.split("\n");
	const headings: Heading[] = [];
	let fenced = false;
	lines.forEach((text, line) => {
		if (text.startsWith("```")) fenced = !fenced;
		const match = fenced ? null : /^(#{2,6}) (.+)$/.exec(text);
		if (match) headings.push({ level: (match[1] ?? "").length, title: match[2] ?? "", line });
	});
	return headings.map((heading, i) => {
		const child = headings[i + 1]?.line ?? lines.length;
		const sibling = headings.slice(i + 1).find((h) => h.level <= heading.level)?.line ?? lines.length;
		return {
			commands: headingCommands(heading.title),
			level: heading.level,
			own: lines.slice(heading.line, child).join("\n"),
			full: lines.slice(heading.line, sibling).join("\n"),
		};
	});
}

/** A table row, a list item or a paragraph: the unit that documents a subcommand without a heading of its own. */
function blocks(text: string): string[] {
	return text.split(/\n(?=\||- |\n)/).map((block) => block.trim());
}

/** Inline code spans, and the `warden …` lines of a code fence, without the leading `warden`. */
function spansOf(block: string): string[] {
	const inline = [...block.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
	const fenced = block.split("\n").filter((line) => line.startsWith("warden "));
	return [...inline, ...fenced].map((span) => span.replace(/^warden /, ""));
}

const starts = (span: string, command: string) => span === command || span.startsWith(`${command} `);

/**
 * Does `block` document `path`? It does when a span spells it out, with or without the root command (`screen rotate`
 * for `ui screen rotate`). Inside the parent's own section the leaf alone is enough (`snapshot` under `perf heap`).
 * Elsewhere a bare leaf counts only beside a span naming the parent (`logpoint add` · `list`).
 */
function names(block: string, path: string, inParentSection: boolean): boolean {
	const words = path.split(" ");
	const spans = spansOf(block);
	const tail = words.length > 2 ? words.slice(1).join(" ") : path;
	if (spans.some((span) => starts(span, path) || starts(span, tail))) return true;
	const leaf = words.at(-1) ?? "";
	const parent = words.at(-2) ?? "";
	return spans.some((span) => starts(span, leaf)) && (inParentSection || spans.some((span) => starts(span, parent)));
}

/** Rows of an option table: the options a section says every one of its subcommands takes. */
const optionRows = (text: string) => text.split("\n").filter((line) => line.startsWith("| `--"));

const parentOf = (path: string) => path.split(" ").slice(0, -1).join(" ");

const sectionsOf = (all: Section[], path: string) => all.filter((s) => s.commands.includes(path));

function ancestorsOf(path: string): string[] {
	const parent = parentOf(path);
	return parent === "" ? [] : [parent, ...ancestorsOf(parent)];
}

/** The rows and paragraphs of the nearest documented ancestor that name `path`. */
function namedBlocks(path: string, all: Section[]): string[] {
	for (const ancestor of ancestorsOf(path)) {
		const found = sectionsOf(all, ancestor);
		if (found.length === 0) continue;
		const direct = ancestor === parentOf(path);
		return found.flatMap((s) => blocks(s.full).filter((block) => names(block, path, direct)));
	}
	return [];
}

/**
 * The text of the reference that documents `path`, or `""` when nothing does: its own section, else the rows of its
 * parent's section that name it, else (a group such as `port`) the sections of its subcommands. A subcommand also
 * gets the option table of each ancestor.
 */
export function scopeOf(path: string, all: Section[]): string {
	const own = sectionsOf(all, path).map((s) => s.full);
	let found = own.length > 0 ? own : namedBlocks(path, all);
	if (found.length === 0) {
		found = all.filter((s) => s.commands.some((c) => c.startsWith(`${path} `))).map((s) => s.full);
	}
	if (found.length === 0) return "";
	const shared = ancestorsOf(path).flatMap((a) => sectionsOf(all, a).flatMap((s) => optionRows(s.own)));
	return [...found, ...shared].join("\n");
}

export const hasFlag = (text: string, flag: string) => new RegExp(`${flag}(?![\\w-])`).test(text);
