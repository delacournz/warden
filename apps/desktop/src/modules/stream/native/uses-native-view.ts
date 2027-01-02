/**
 * Whether the app draws the picture itself, under the page: on Linux, whose WebKitGTK is built without WebRTC. Every
 * other webview plays it in a `<video>`.
 */
export function usesNativeView(userAgent: string): boolean {
	return /\bLinux\b/.test(userAgent) && /AppleWebKit\//.test(userAgent) && !/Chrome\/|Android/.test(userAgent);
}
