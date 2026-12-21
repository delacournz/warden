import { createFileRoute, redirect } from "@tanstack/react-router";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type ReactNode, useEffect, useState } from "react";
import { type ViewerInfo, viewerInfo } from "../core/api/device.api.ts";
import { isProviderInfo } from "../modules/stream/provider/provider.api.ts";
import { ProviderViewer } from "../modules/stream/provider/provider-viewer.tsx";
import { WardenWindow } from "../modules/stream/warden/warden-window.tsx";
import { toolsDeviceId } from "../modules/tools/tools-events.ts";
import { ToolsWindow } from "../modules/tools/tools-window.tsx";

/** The window for the session's kind. Rust refuses kinds this build does not carry. */
function windowFor(info: ViewerInfo): ReactNode {
	if (info.kind === "warden") return <WardenWindow info={info} />;
	if (isProviderInfo(info)) return <ProviderViewer info={info} />;
	console.warn("[viewer] no window for session kind", info.kind);
	return null;
}

/**
 * Loads the session info from Rust once, then mounts the window for its kind. Each kind's module
 * owns its session states (an expiry, say).
 */
function DeviceHome() {
	const [info, setInfo] = useState<ViewerInfo | null>(null);

	useEffect(() => {
		viewerInfo().then(setInfo, () => undefined);
	}, []);

	return info ? windowFor(info) : null;
}

const TOOLS_DEVICE = toolsDeviceId();

/** The dashboard window's label (`host::DASHBOARD_LABEL`); device windows are `dev-<deviceId>`. */
const DASHBOARD_LABEL = "dashboard";

/** A device's Tools window renders the panel, fed by its device window; every other window is a device window. */
function Home() {
	return TOOLS_DEVICE ? <ToolsWindow deviceId={TOOLS_DEVICE} /> : <DeviceHome />;
}

export const Route = createFileRoute("/")({
	beforeLoad: () => {
		if (getCurrentWindow().label === DASHBOARD_LABEL) throw redirect({ to: "/dashboard" });
	},
	component: Home,
});
