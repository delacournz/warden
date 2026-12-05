import type { ViewerInfo } from "../../../core/api/device.api.ts";
import { Viewer } from "../viewer.tsx";
import { useWardenSession } from "./use-warden-session.tsx";

/** The window of a `warden` session: the core viewer on the webview peer. */
export function WardenWindow({ info }: { info: ViewerInfo }) {
	return <Viewer info={info} useSession={useWardenSession} />;
}
