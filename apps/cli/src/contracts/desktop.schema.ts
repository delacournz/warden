import { z } from "zod";
import { versionOf } from "./common.schema";

/** `warden desktop --json`. */
export const desktopSchema = z.strictObject({
	schemaVersion: versionOf("warden.desktop"),
	/** the app that was opened: the `.app` (macOS), else its executable (under WSL the Windows one, as a `/mnt/…` path) */
	app: z.string(),
	/** true when this run copied it into `~/Applications` (`--install`, or refreshing an older install) */
	installed: z.boolean(),
});

export type DesktopJson = z.infer<typeof desktopSchema>;
