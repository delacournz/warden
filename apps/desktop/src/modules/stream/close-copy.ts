/** What the close prompt says about ending the device, and the screen shown while that happens. */
export type CloseCopy = { body: string; action: string; busy: { title: string; hint: string } };

/** `staysRunning`: why warden won't stop this device (`stays-running`); null when nothing said so. */
export function closeCopy(staysRunning: string | null): CloseCopy {
	if (staysRunning === null) {
		return {
			body: "Keep the device running to reopen it with warden view, or shut it down and release the lease. Shutting down stops anything still using it.",
			action: "Shut down device",
			busy: { title: "Shutting down", hint: "Stopping the device and releasing the lease." },
		};
	}
	return {
		body: `Keep the lease to reopen the device with warden view, or release it. Warden won't shut this device down, so it stays on: ${staysRunning}.`,
		action: "Release device",
		busy: { title: "Releasing", hint: "Releasing the lease. The device stays on." },
	};
}
