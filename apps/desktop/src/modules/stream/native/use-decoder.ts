import { useEffect, useMemo, useState } from "react";
import { createDecoderCheck, type DecoderView } from "./decoder-check.ts";

/** The system's video decoder, looked for when the window opens and each time the app reports it has none that works. */
export function useDecoder(native: boolean, noDecoder: number) {
	const [state, setState] = useState<DecoderView>({ t: "ready" });
	const decoder = useMemo(() => createDecoderCheck(setState), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: each report is a reason to look again
	useEffect(() => {
		if (native) decoder.look().catch(() => undefined);
	}, [native, noDecoder, decoder]);

	return { state, install: decoder.install, check: decoder.check };
}
