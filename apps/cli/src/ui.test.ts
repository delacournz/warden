import { expect, test } from "bun:test";
import { join } from "node:path";

const SPIN = `
const { terminalUi } = await import(${JSON.stringify(join(import.meta.dir, "ui.ts"))});
process.on("SIGINT", () => process.exit(42));
terminalUi(process.env).spinner("working");
setTimeout(() => process.exit(7), 5_000);
`;

test("Ctrl-C typed at a terminal while a spinner shows is a SIGINT", async () => {
	let screen = "";
	const shown = Promise.withResolvers<void>();
	const proc = Bun.spawn([process.execPath, "-e", SPIN], {
		// CI turns the spinner off, and with it what this checks
		env: { ...process.env, CI: undefined, TERM: "xterm-256color" },
		terminal: {
			cols: 80,
			rows: 24,
			data: (_terminal, chunk) => {
				screen += new TextDecoder().decode(chunk);
				if (screen.includes("working")) shown.resolve();
			},
		},
	});
	await Promise.race([shown.promise, proc.exited]);
	expect(screen).toContain("working");
	proc.terminal?.write("\x03");
	expect(await proc.exited).toBe(42);
	proc.terminal?.close();
});
