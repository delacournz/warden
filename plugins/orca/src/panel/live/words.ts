import type { LiveState } from "./controller";

export type LiveAction = "again" | "tab" | "back";
export type Words = { title: string; detail?: string; actions: { kind: LiveAction; label: string }[] };

const BACK = { kind: "back", label: "Back to devices" } as const;

const OVER = {
	released: { title: "Device released", detail: "Its agent gave the device back." },
	expired: { title: "Lease expired", detail: "Nobody was using the device any more." },
	"not-leased": { title: "No longer leased here", detail: "This workspace's lease of the device is over." },
} as const;

/** What stands in the picture's place; nothing while there is one to look at. */
export function wordsFor(state: LiveState): Words | undefined {
	switch (state.kind) {
		case "off":
		case "live":
			return undefined;
		case "connecting":
			return { title: `Connecting to ${state.target.name}`, actions: [] };
		case "paused":
			return {
				title: "Paused",
				detail: "The live view stops while this panel is out of sight.",
				actions: [{ kind: "again", label: "Resume" }],
			};
		case "superseded":
			return {
				title: "Open in another view",
				detail: `${state.target.name} is showing somewhere else.`,
				actions: [{ kind: "again", label: "Show here" }],
			};
		case "ended":
			return { ...OVER[state.reason], actions: [BACK] };
		case "update-needed":
			return {
				title: "Update warden for the live view",
				detail:
					"The installed warden has no live view. Update it, then try again. Orca's emulator tab still shows the device.",
				actions: [
					{ kind: "tab", label: "Open in Orca's tab" },
					{ kind: "again", label: "Try again" },
				],
			};
		case "failed":
			return {
				title: "Can't show the device",
				detail: state.message,
				actions: state.retry ? [{ kind: "again", label: "Try again" }] : [BACK],
			};
	}
}
