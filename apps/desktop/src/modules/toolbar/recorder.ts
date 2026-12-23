/** What `MediaRecorder` should write, best first: H.264 mp4 (WKWebView), then webm (WebView2). */
const FORMATS = [
	{ mimeType: "video/mp4;codecs=avc1", ext: "mp4" },
	{ mimeType: "video/mp4", ext: "mp4" },
	{ mimeType: "video/webm;codecs=vp9", ext: "webm" },
	{ mimeType: "video/webm;codecs=vp8", ext: "webm" },
	{ mimeType: "video/webm", ext: "webm" },
] as const;

export type RecordingFormat = (typeof FORMATS)[number];

/** The first format the webview can record (`MediaRecorder.isTypeSupported`), or null when it records none. */
export function pickRecordingFormat(isSupported: (mimeType: string) => boolean): RecordingFormat | null {
	return FORMATS.find((f) => isSupported(f.mimeType)) ?? null;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A recording's running time: `m:ss`, or `h:mm:ss` past the hour. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** `<deviceId>-YYYY-MM-DD-HHMMSS.<ext>` in local time; the device id loses any path separator. */
export function recordingName(deviceId: string, at: Date, ext: RecordingFormat["ext"]): string {
	const id = deviceId.replace(/[/\\]/g, "-");
	const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
	const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
	return `${id}-${date}-${time}.${ext}`;
}
