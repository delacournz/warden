import type { DoctorCheck } from "../commands/doctor";
import { streamTarget } from "../npm/helper";
import { type LocateStreamInput, locateStreamPublisher } from "./publisher";

export type StreamReportInput = Omit<LocateStreamInput, "helper"> & { platform: string; arch: string };

const row = (name: string, status: DoctorCheck["status"], detail: string): DoctorCheck => ({
	name,
	level: "optional",
	status,
	detail,
});

const MAC_CAPTURE = "iOS: warden-simd; Android: the emulator's gRPC frames (warden-emud), else adb screenrecord";

/**
 * `warden doctor`'s live video rows that `streamPublisherChecks` (a Mac's publisher) does not cover: a Linux host's
 * publisher, and what each OS captures with. Screenshots in place of video are information, not a failure.
 */
export function streamReport(input: StreamReportInput): DoctorCheck[] {
	if (input.platform !== "linux") {
		return streamTarget(input.platform, input.arch) === undefined ? [] : [row("stream-capture", "ok", MAC_CAPTURE)];
	}
	const located = locateStreamPublisher({ ...input, helper: () => undefined });
	if (located.success) {
		return [
			row("stream-publisher", "ok", `${located.data.path} (${located.data.source})`),
			row("stream-capture", "ok", "adb screenrecord (the emulator's own H.264 encoder)"),
		];
	}
	const { reason, message } = located.error;
	return [
		row("stream-publisher", reason === "platform" ? "ok" : "warn", `${message}; screenshots in use`),
		row("stream-capture", "ok", "screenshots (live video would capture with adb screenrecord)"),
	];
}
