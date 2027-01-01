/**
 * What Shut down would do to this device, as its machine says: stop it, stop and delete it (an ephemeral simulator), or
 * leave it on. `stops` is also what we assume when nothing was said (a hosted device, an older warden there).
 */
export type OnShutDown = { kind: "stops" } | { kind: "deletes" } | { kind: "stays"; reason: string };

/** What the close prompt says about ending the device, and the screen shown while that happens. */
export type CloseCopy = { body: string; action: string; busy: { title: string; hint: string } };

const STOP_BODY =
	"Keep the device running to reopen it with warden view, or shut it down and release the lease. Shutting down stops anything still using it";

export function closeCopy(onShutDown: OnShutDown): CloseCopy {
	switch (onShutDown.kind) {
		case "stops":
			return {
				body: `${STOP_BODY}.`,
				action: "Shut down device",
				busy: { title: "Shutting down", hint: "Stopping the device and releasing the lease." },
			};
		case "deletes":
			return {
				body: `${STOP_BODY} and deletes this simulator, with its installed apps and logins.`,
				action: "Shut down device",
				busy: { title: "Shutting down", hint: "Deleting the simulator and releasing the lease." },
			};
		case "stays":
			return {
				body: `Keep the lease to reopen the device with warden view, or release it. Warden won't shut this device down, so it stays on: ${onShutDown.reason}.`,
				action: "Release device",
				busy: { title: "Releasing", hint: "Releasing the lease. The device stays on." },
			};
	}
}
