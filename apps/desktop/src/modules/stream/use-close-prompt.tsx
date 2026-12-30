import { getCurrentWindow } from "@tauri-apps/api/window";
import { type ReactNode, useCallback, useState } from "react";
import type { OnShutDown } from "./close-copy.ts";
import { CloseOverlay, type Closing } from "./close-prompt.tsx";

const STOPS: OnShutDown = { kind: "stops" };

type ClosePromptArgs = {
	/** Whether closing asks first; false (nothing left to keep running) just closes the window. */
	asks: boolean;
	/** The kind's close command: tells whoever owns the device (`release` = Shut down), then closes the window. */
	close: (release: boolean) => Promise<void>;
	showNotice: (text: string) => void;
	/** What Shut down would do to the device, for the prompt to say. Absent: nothing said, so it stops. */
	effect?: OnShutDown;
};

/**
 * What the close button and Cmd/Ctrl+W do, the same for every session kind: ask whether to keep the device running or
 * shut it down. A failed close takes the prompt away and says why. Pass `closing` and `overlay` on in the
 * `SessionUi`: while the prompt is up the device gets no input.
 */
export function useClosePrompt({ asks, close, showNotice, effect = STOPS }: ClosePromptArgs): {
	requestClose: () => void;
	closing: boolean;
	overlay: ReactNode;
} {
	const [closing, setClosing] = useState<Closing | null>(null);
	const requestClose = useCallback(() => {
		if (asks) setClosing((current) => current ?? "asking");
		else void getCurrentWindow().close();
	}, [asks]);
	const cancel = useCallback(() => setClosing(null), []);
	const finish = (release: boolean) => {
		setClosing(release ? "shutting-down" : "keeping");
		close(release).catch((e: unknown) => {
			setClosing(null);
			showNotice(e instanceof Error ? e.message : String(e));
		});
	};
	return {
		requestClose,
		closing: closing !== null,
		overlay: (
			<CloseOverlay
				closing={closing}
				effect={effect}
				onKeep={() => finish(false)}
				onShutDown={() => finish(true)}
				onCancel={cancel}
			/>
		),
	};
}
