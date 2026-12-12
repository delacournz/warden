/** The app's name, which the CLI puts last in a window title so the OS window list reads "<device> · <host> · warden". */
const APP_SUFFIX = " · warden";

/**
 * The title as the titlebar shows it: without the trailing ` · warden`, which only the OS window list needs, so a
 * narrow window keeps the device and host readable.
 */
export function barTitle(title: string): string {
	return title.endsWith(APP_SUFFIX) && title.length > APP_SUFFIX.length ? title.slice(0, -APP_SUFFIX.length) : title;
}
