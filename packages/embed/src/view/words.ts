import type { ViewState } from "./controller";

export type Words = { title: string; detail?: string; action?: string };

const ASK = "Ask the agent to show the device again.";

/** What the view says over the picture in `state`; nothing while there is a picture to look at. */
export function wordsFor(state: ViewState): Words | undefined {
	switch (state.kind) {
		case "live":
		case "paused":
			return undefined;
		case "connecting":
			return { title: state.name === undefined ? "Connecting" : `Connecting to ${state.name}` };
		case "choosing":
			return { title: "Choose a device" };
		case "no_device":
			return {
				title: "No device yet",
				detail: "Ask the agent to claim a simulator or emulator.",
				action: "Check again",
			};
		case "superseded":
			return { title: "Open in another view", detail: `${state.name} is showing somewhere else.`, action: "Show here" };
		case "ended":
			return { title: state.reason === "expired" ? "The device's lease expired" : "Device released", detail: ASK };
		case "expired":
			return { title: "This view is out of date", detail: ASK };
		case "failed":
			return {
				title: "Can't show the device",
				detail: state.message,
				...(state.retry ? { action: "Try again" } : {}),
			};
	}
}
