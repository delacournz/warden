import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState } from "react";
import type { SessionArgs, SessionUi } from "../session-ui.ts";
import type { StreamStatus } from "../stream-session.ts";
import { useDeviceStream } from "../use-device-stream.ts";
import { Viewer } from "../viewer.tsx";
import { overlayFor } from "./billing-state.ts";
import { asksOnClose } from "./close-intent.ts";
import { CloseOverlay, type Closing } from "./close-prompt.tsx";
import { startNativeSession } from "./native-session.ts";
import * as api from "./provider.api.ts";
import { StoppedState } from "./stopped-state.tsx";
import { streamEngine } from "./stream-engine.ts";
import { useBilling } from "./use-billing.ts";
import { useInputSocket } from "./use-input-socket.ts";
import { startWhepSession } from "./whep-session.ts";

/** The receiver this webview needs for Revyl's stream (`stream-engine.ts`), fixed per webview. */
const START = streamEngine(navigator.userAgent) === "native" ? startNativeSession : startWhepSession;

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Whether Rust said this detached session's token expired (or it already had at load). */
function useExpired(initially: boolean): boolean {
	const [expired, setExpired] = useState(initially);
	useEffect(() => {
		let unlisten: (() => void) | undefined;
		let disposed = false;
		listen("viewer-expired", () => setExpired(true)).then((off) => {
			if (disposed) off();
			else unlisten = off;
		});
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, []);
	return expired;
}

/**
 * The provider kind's half of the window: the WHEP or native receiver, billing and stop overlays
 * (expiry or a stop drops the stream), the live input socket in drive scope with HTTP commands as
 * the fallback, and the close prompt. Closing an attached viewer on a live device asks first: keep
 * the device running, or shut it down and release the lease.
 */
export function useProviderSession({ info, showNotice }: SessionArgs<api.ProviderViewerInfo>): SessionUi {
	const expired = useExpired(info.expired);
	const billing = useBilling();
	const overlay = overlayFor(expired, billing);
	const stream = useDeviceStream(overlay === null, START);
	const status: StreamStatus = overlay === "expired" ? "expired" : overlay ? "stopped" : stream.status;
	const { live, ready } = useInputSocket(info.scope === "drive" && status === "streaming", showNotice);

	const [closing, setClosing] = useState<Closing | null>(null);
	const asks = asksOnClose({ detached: info.detached, scope: info.scope, overlay });
	const requestClose = useCallback(() => {
		if (asks) setClosing((current) => current ?? "asking");
		else void getCurrentWindow().close();
	}, [asks]);
	const finishClose = (release: boolean) => {
		setClosing(release ? "shutting-down" : "keeping");
		api.closeViewer(release).catch((e: unknown) => {
			setClosing(null);
			showNotice(message(e));
		});
	};
	const cancelClose = useCallback(() => setClosing(null), []);
	const topUp = () => void api.openBilling().catch((e: unknown) => showNotice(message(e)));

	const overlays = (
		<>
			{(overlay === "out-of-credits" || overlay === "stopped") && (
				<StoppedState overlay={overlay} hasBillingUrl={info.hasBillingUrl} onTopUp={topUp} />
			)}
			<CloseOverlay
				closing={closing}
				onKeep={() => finishClose(false)}
				onShutDown={() => finishClose(true)}
				onCancel={cancelClose}
			/>
		</>
	);

	return {
		stream: { ...stream, status },
		device: api,
		live,
		liveReady: ready,
		deviceScreen: api.deviceScreen,
		lowBalance: billing.lowBalance && info.hasBillingUrl,
		onTopUp: topUp,
		requestClose,
		statusDetail: null,
		overlays,
		conditions: null,
		conditionsRefused: false,
		answers: null,
	};
}

/** A provider session's window. */
export function ProviderViewer({ info }: { info: api.ProviderViewerInfo }) {
	return <Viewer info={info} useSession={useProviderSession} />;
}
