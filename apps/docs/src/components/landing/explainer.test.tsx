import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Beat } from "@/lib/landing.scripts";
import { useScript } from "./explainer";

const GLOBALS = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
const saved = GLOBALS.map((key) => [key, Reflect.get(globalThis, key)] as const);
afterEach(() => {
	for (const [key, value] of saved) Reflect.set(globalThis, key, value);
});

const one: readonly Beat<string>[] = [{ wait: 60_000, apply: () => "one playing" }];
const host: readonly Beat<string>[] = [{ wait: 60_000, apply: () => "host playing" }];
const start = () => "start";

function Probe({ hosted, halted }: { hosted: boolean; halted: boolean }) {
	const { state } = useScript({
		start,
		beats: hosted ? host : one,
		still: hosted ? "host still" : "one still",
		halted,
		reduced: false,
		rest: 1000,
	});
	return <p>{state}</p>;
}

describe("useScript", () => {
	test("new beats while halted rest on their own still frame, not the old script's", async () => {
		const window = new Window();
		Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
		const { createRoot } = await import("react-dom/client");
		const el = window.document.createElement("div");
		const root = createRoot(el as unknown as HTMLElement);
		await act(async () => root.render(<Probe halted={false} hosted={false} />));
		expect(el.textContent).toBe("start");
		await act(async () => root.render(<Probe halted hosted={false} />));
		expect(el.textContent).toBe("start");
		await act(async () => root.render(<Probe halted hosted />));
		expect(el.textContent).toBe("host still");
		await act(async () => root.unmount());
		await window.happyDOM.close();
	});
});
