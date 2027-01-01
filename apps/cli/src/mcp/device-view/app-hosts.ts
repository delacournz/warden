/**
 * The one place for what a single host app wants beyond the MCP Apps standard: its own namespaced `_meta` keys on the
 * page and on `device_view`. All of them are sent to every host, since the tools are listed before the host says who
 * it is, and a host skips keys it does not know. Nothing else in the device view may name a host.
 */
export type AppHost = {
	id: string;
	resourceMeta?: Readonly<Record<string, unknown>>;
	toolMeta?: Readonly<Record<string, unknown>>;
};

/** None yet: the standard keys are all that the hosts have been shown to need. */
export const APP_HOSTS: readonly AppHost[] = [];

/** `standard` with every host's keys beside it; a host never replaces a standard key. */
export function withHostMeta(
	hosts: readonly AppHost[],
	kind: "resourceMeta" | "toolMeta",
	standard: Record<string, unknown>
): Record<string, unknown> {
	return Object.assign({}, ...hosts.map((host) => host[kind] ?? {}), standard);
}
