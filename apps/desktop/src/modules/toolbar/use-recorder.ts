import { useCallback, useEffect, useRef, useState } from "react";
import { pickRecordingFormat, type RecordingFormat, recordingName } from "./recorder.ts";

/** Encoder budget for the recording; the stream itself is a few Mb/s, so this keeps its detail. */
const BITS_PER_SECOND = 8_000_000;
const TICK_MS = 500;

export type RecorderState = { kind: "idle" } | { kind: "recording"; startedAt: number } | { kind: "saving" };

export type Recorder = {
	state: RecorderState;
	/** ms since the recording started (0 when idle) */
	elapsedMs: number;
	/** why Record can't run in this webview or session; null when it can */
	unsupported: string | null;
	toggle: () => void;
};

type Args = {
	deviceId: string;
	/** the picture's live stream (the `<video>`'s, or the demo canvas's own capture) */
	stream: () => { stream: MediaStream; owned: boolean } | null;
	save?: (bytes: Uint8Array, name: string) => Promise<string | null>;
	onNotice: (text: string) => void;
	/** why this window can't record, whatever the webview and session support */
	blocked?: string;
};

type Running = { recorder: MediaRecorder; chunks: Blob[]; format: RecordingFormat; owned: MediaStream | null };

function supportedFormat(): RecordingFormat | null {
	if (typeof MediaRecorder === "undefined") return null;
	return pickRecordingFormat((t) => MediaRecorder.isTypeSupported(t));
}

/**
 * Screen recording in the window: `MediaRecorder` on the stream the window already plays, so it works the same for
 * a device on this Mac or on a remote host, and records exactly what the viewer shows. Stopping asks where to save
 * (the session's `save`). Closing the window mid-recording drops it.
 */
export function useRecorder({ deviceId, stream, save, onNotice, blocked }: Args): Recorder {
	const [state, setState] = useState<RecorderState>({ kind: "idle" });
	const [now, setNow] = useState(() => Date.now());
	const running = useRef<Running | null>(null);
	const format = supportedFormat();
	const unsupported =
		blocked ??
		(save ? null : "This session can't save recordings.") ??
		(format ? null : "Recording isn't supported by this system's web view.");

	useEffect(() => {
		if (state.kind !== "recording") return;
		const timer = setInterval(() => setNow(Date.now()), TICK_MS);
		return () => clearInterval(timer);
	}, [state.kind]);

	useEffect(
		() => () => {
			const r = running.current;
			running.current = null;
			if (r && r.recorder.state !== "inactive") {
				r.recorder.ondataavailable = null;
				r.recorder.onstop = null;
				r.recorder.stop();
			}
			for (const track of r?.owned?.getTracks() ?? []) track.stop();
		},
		[]
	);

	const finish = useCallback(
		async (r: Running) => {
			for (const track of r.owned?.getTracks() ?? []) track.stop();
			try {
				const blob = new Blob(r.chunks, { type: r.format.mimeType });
				const bytes = new Uint8Array(await blob.arrayBuffer());
				const path = save ? await save(bytes, recordingName(deviceId, new Date(), r.format.ext)) : null;
				if (path) onNotice(`Saved ${path}`);
			} catch (e) {
				onNotice(e instanceof Error ? e.message : String(e));
			} finally {
				setState({ kind: "idle" });
			}
		},
		[deviceId, onNotice, save]
	);

	const start = useCallback(() => {
		if (!format) return;
		const source = stream();
		if (!source) {
			onNotice("No picture to record yet.");
			return;
		}
		try {
			const recorder = new MediaRecorder(source.stream, {
				mimeType: format.mimeType,
				videoBitsPerSecond: BITS_PER_SECOND,
			});
			const r: Running = { recorder, chunks: [], format, owned: source.owned ? source.stream : null };
			recorder.ondataavailable = (e) => {
				if (e.data.size > 0) r.chunks.push(e.data);
			};
			recorder.onstop = () => {
				running.current = null;
				void finish(r);
			};
			running.current = r;
			recorder.start(1000);
			const startedAt = Date.now();
			setNow(startedAt);
			setState({ kind: "recording", startedAt });
		} catch (e) {
			onNotice(e instanceof Error ? e.message : String(e));
		}
	}, [finish, format, onNotice, stream]);

	const toggle = useCallback(() => {
		const r = running.current;
		if (r) {
			setState({ kind: "saving" });
			r.recorder.stop();
			return;
		}
		if (state.kind === "idle") start();
	}, [start, state.kind]);

	return {
		state,
		elapsedMs: state.kind === "recording" ? now - state.startedAt : 0,
		unsupported,
		toggle,
	};
}
