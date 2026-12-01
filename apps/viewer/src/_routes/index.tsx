import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { type ViewerInfo, viewerInfo } from "../core/api/device.api.ts";

/** The window for the session's kind. Rust refuses kinds this build does not carry. */
function windowFor(info: ViewerInfo): ReactNode {
	console.warn("[viewer] no window for session kind", info.kind);
	return null;
}

/**
 * Loads the session info from Rust once, then mounts the window for its kind. Each kind's module
 * owns its session states (an expiry, say).
 */
function Home() {
	const [info, setInfo] = useState<ViewerInfo | null>(null);

	useEffect(() => {
		viewerInfo().then(setInfo, () => undefined);
	}, []);

	return info ? windowFor(info) : null;
}

export const Route = createFileRoute("/")({ component: Home });
