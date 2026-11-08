import type { HostFault, NetworkCondition } from "@delacour/warden-core/conditions/conditions.types";
import type { ConditionsUpdate } from "@delacour/warden-core/netproxy/control";
import { getProxyStatus, setProxyConditions } from "@delacour/warden-core/netproxy/control";
import { handlePath, readHandleFile } from "@delacour/warden-core/netproxy/handle-file";
import { type HostRemap, terminatorFor } from "@delacour/warden-core/netproxy/hosts";
import { ensureLeaseProxy, type LeaseProxyDeps, releaseLeaseProxy } from "@delacour/warden-core/netproxy/lease-proxy";
import { hostMatches, type ProxyConditions, shapingFromCondition } from "@delacour/warden-core/netproxy/shaping";
import type { Store } from "@delacour/warden-core/store";
import type { Lease } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";

/** Where a lease's shaping proxy listens (always loopback on the host). */
export type ProxyAddress = { host: string; port: number };

/**
 * What a driver needs from the lease's shaping proxy (COND-4). The drivers never touch the lease store: whoever
 * opens the driver builds this (`leaseNetworkProxy`) or passes a fake in tests.
 */
export type NetworkProxyPort = {
	/** Hosts the proxy sends to a local target (the suite's `hosts`). A non-empty map means the device must be routed through the proxy, with or without a condition or fault. */
	hosts?: HostRemap | undefined;
	/** The live proxy's address, `undefined` when this lease has none. */
	current(): Promise<ProxyAddress | undefined>;
	/** Start the proxy (or reuse the live one) with `conditions` applied; records `condition` as the lease's network condition. */
	ensure(condition: NetworkCondition, conditions: ProxyConditions): AsyncResult<ProxyAddress>;
	/** Reconfigure the live proxy without dropping connections. Fails when there is none. */
	update(update: ConditionsUpdate): AsyncResult<void>;
	/** Stop the proxy and free its port. */
	stop(): Promise<void>;
};

/** `NetworkProxyPort` for one lease over the real store and the detached `netproxy` process. */
export function leaseNetworkProxy(
	deps: LeaseProxyDeps,
	lease: Pick<Lease, "id" | "owner" | "ttlMs">,
	hosts?: HostRemap
): NetworkProxyPort {
	const handle = () => readHandleFile(handlePath(lease.id, deps.env));
	const live = async () => {
		const file = handle();
		return file && (await getProxyStatus(file)).success ? file : undefined;
	};
	return {
		...(hosts === undefined ? {} : { hosts }),
		async current() {
			const file = await live();
			return file ? { host: file.host, port: file.port } : undefined;
		},
		async ensure(condition, conditions) {
			const started = await ensureLeaseProxy(deps, lease, {
				condition,
				conditions,
				...(hosts === undefined ? {} : { hosts }),
			});
			return started.success ? ok({ host: started.data.handle.host, port: started.data.handle.port }) : started;
		},
		async update(update) {
			const file = await live();
			if (!file) return err("no live network proxy for this lease");
			const applied = await setProxyConditions(file, update);
			return applied.success ? ok(undefined) : applied;
		},
		async stop() {
			await releaseLeaseProxy(deps, lease.id);
		},
	};
}

/** The proxy parameters for `condition` plus the faults to keep. Offline is `refuse`: connections close at accept. */
export function proxyConditionsFor(condition: NetworkCondition, faults: readonly HostFault[]): ProxyConditions {
	return { params: shapingFromCondition(condition), faults };
}

/**
 * Faults the proxy cannot honour as written. An HTTPS request is a CONNECT tunnel the proxy reads inside only for a
 * host it decrypts (a suite `hosts` entry that terminates TLS on 443); for any other host a `status` fault reaches an
 * https:// request as a reset, not a status code.
 */
export function faultNotes(faults: readonly HostFault[], hosts: Readonly<HostRemap> = {}): string[] {
	const terminates = terminatorFor(hosts);
	const decrypted = Object.keys(hosts).filter((key) => !key.includes("*") && terminates(key, 443));
	return faults
		.filter((f) => f.action.kind === "status")
		.filter((f) => !decrypted.some((host) => hostMatches(f.match, host)))
		.map(
			(f) =>
				`status ${f.action.kind === "status" ? f.action.code : ""} for ${f.match} answers plain http:// and https:// hosts the proxy decrypts (a suite \`hosts\` entry); other https:// requests to it are reset`
		);
}

export type LazyLeaseProxyOptions = {
	leaseId: string;
	env: Record<string, string | undefined>;
	now: () => number;
	/** opens the lease store; called only when the proxy has to be started or stopped */
	openStore: () => Result<Store>;
	/** argv that runs the proxy process (`WARDEN_NETPROXY_COMMAND`); default: `bun netproxy.main.ts` from source */
	command?: readonly string[] | undefined;
	/** the suite's resolved `hosts`: the proxy is started with them, and the drivers route the device through it while there are any */
	hosts?: HostRemap | undefined;
	/** test seams passed through to `ensureLeaseProxy` (spawn, pid liveness, port range…) */
	proxyDeps?: Partial<Omit<LeaseProxyDeps, "store" | "env" | "now" | "command">>;
};

/**
 * `NetworkProxyPort` for a spec's lease that touches nothing until a network condition needs it: the store is not
 * opened (nor the lease read) before `ensure`, so a spec that never shapes the network costs no store access or
 * proxy. `current` / `update` / `stop` work from the lease's handle file and stay off the store while there is none.
 */
export function lazyLeaseNetworkProxy(o: LazyLeaseProxyOptions): NetworkProxyPort {
	let inner: NetworkProxyPort | undefined;
	const need = (): Result<NetworkProxyPort> => {
		if (inner) return ok(inner);
		const store = o.openStore();
		if (!store.success) return store;
		const lease = store.data.getLease(o.leaseId);
		if (!lease) return err(`lease ${o.leaseId} is not in the warden store; its network cannot be shaped`);
		inner = leaseNetworkProxy(
			{
				...o.proxyDeps,
				store: store.data,
				env: o.env,
				now: o.now,
				...(o.command === undefined ? {} : { command: o.command }),
			},
			lease,
			o.hosts
		);
		return ok(inner);
	};
	const hasHandle = () => readHandleFile(handlePath(o.leaseId, o.env)) !== undefined;
	return {
		...(o.hosts === undefined ? {} : { hosts: o.hosts }),
		async current() {
			if (inner) return inner.current();
			const file = readHandleFile(handlePath(o.leaseId, o.env));
			return file && (await getProxyStatus(file)).success ? { host: file.host, port: file.port } : undefined;
		},
		async ensure(condition, conditions) {
			const ready = need();
			return ready.success ? ready.data.ensure(condition, conditions) : ready;
		},
		async update(update) {
			const file = readHandleFile(handlePath(o.leaseId, o.env));
			if (!file || !(await getProxyStatus(file)).success) return err("no live network proxy for this lease");
			const applied = await setProxyConditions(file, update);
			return applied.success ? ok(undefined) : applied;
		},
		async stop() {
			if (!inner && !hasHandle()) return;
			const ready = need();
			if (ready.success) await ready.data.stop();
		},
	};
}
