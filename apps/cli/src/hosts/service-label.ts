/** The runner's background service by name. Its own module, so the window code can ask without loading the service code. */
export const SERVICE_LABEL = "nz.co.warden.host-uplink";

/** Holds {@link SERVICE_LABEL} in a systemd unit's environment, as launchd's own `XPC_SERVICE_NAME` does on a Mac. */
export const HOST_SERVICE_ENV = "WARDEN_HOST_SERVICE";

/**
 * Whether this process belongs to the background service, which starts it again after a non-zero exit. A command the
 * service runs for a member inherits its environment, so it answers true there too.
 */
export function runsAsService(env: Record<string, string | undefined>): boolean {
	return env.XPC_SERVICE_NAME === SERVICE_LABEL || env[HOST_SERVICE_ENV] === SERVICE_LABEL;
}
