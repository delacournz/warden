import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import type { Exec } from "../../exec";

const PNG_HEAD = 24;
const TIMEOUT_MS = 5_000;

/**
 * Which way the app in front of a simulator draws itself. The stream stays upright when an iPhone turns; a screenshot
 * turns with the app, so its size tells. The picture itself is never read and is deleted at once.
 */
export async function readShape(
	deps: { exec: Exec; env: Record<string, string | undefined> },
	udid: string
): Promise<DisplayOrientation | undefined> {
	const path = join(tmpdir(), `warden-orca-${crypto.randomUUID()}.png`);
	try {
		const argv = ["xcrun", "simctl", "io", udid, "screenshot", "--type=png", path];
		const { code } = await deps.exec(argv, { env: deps.env, timeoutMs: TIMEOUT_MS });
		if (code !== 0) return undefined;
		const file = await open(path);
		const head = Buffer.alloc(PNG_HEAD);
		const { bytesRead } = await file.read(head, 0, PNG_HEAD, 0).finally(() => file.close());
		if (bytesRead < PNG_HEAD) return undefined;
		return head.readUInt32BE(16) > head.readUInt32BE(20) ? "landscape" : "portrait";
	} catch {
		return undefined;
	} finally {
		await rm(path, { force: true }).catch(() => undefined);
	}
}
