/** A shortcut as the platform writes it: `⌘I` on macOS, `Ctrl+I` on Windows (both bind Cmd or Ctrl). */
export function shortcutLabel(key: string, userAgent: string = navigator.userAgent): string {
	return /Mac/.test(userAgent) ? `⌘${key}` : `Ctrl+${key}`;
}
