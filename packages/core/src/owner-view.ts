import { HOST_OWNER_ENV, parseHostOwner } from "./hosts/registry";
import { ownerKey, ownerKeyTag } from "./store";
import { describeOwner, type HostOwner, type Lease, type Owner, ownerLocation, sameOwner } from "./types";

/**
 * Who reads a message that may name a lease owner. `local`: the person at this Mac (the host admin), who sees every
 * owner as it is. `remote`: a laptop reaching this Mac through `__host-serve` (`WARDEN_HOST_OWNER` set), who sees
 * itself as itself and every other owner only as `other <ownerTag>`, the hash `ls --json` shows. `caller` is absent
 * when the value does not parse: then nobody is shown raw (fail closed).
 */
export type OwnerView = { kind: "local" } | { kind: "remote"; caller?: HostOwner };

export const LOCAL_VIEW: OwnerView = { kind: "local" };

export function ownerViewOf(env: Record<string, string | undefined>): OwnerView {
	const raw = env[HOST_OWNER_ENV];
	if (raw === undefined || raw === "") return LOCAL_VIEW;
	const caller = parseHostOwner(raw);
	return caller ? { kind: "remote", caller } : { kind: "remote" };
}

/**
 * The view of a known caller: a host owner is a remote caller (it only exists under `__host-serve`), anyone else is
 * local. For code that has the caller's owner but not the env (build locks, device leases).
 */
export function ownerViewFor(caller: Owner): OwnerView {
	return caller.kind === "host" ? { kind: "remote", caller } : LOCAL_VIEW;
}

/** Whether `view` may see `owner` as it is. */
export function seesOwner(owner: Owner, view: OwnerView): boolean {
	return view.kind === "local" || (view.caller !== undefined && sameOwner(owner, view.caller));
}

/** `describeOwner` for `view`: another owner, to a remote caller, is `other <hash>`. */
export function describeOwnerFor(owner: Owner, view: OwnerView): string {
	return seesOwner(owner, view) ? describeOwner(owner) : `other ${ownerKeyTag(ownerKey(owner))}`;
}

/** `ownerLocation` for `view`: another owner's repo/worktree/cwd is never shown to a remote caller. */
export function ownerLocationFor(owner: Owner, view: OwnerView): string | undefined {
	return seesOwner(owner, view) ? ownerLocation(owner) : undefined;
}

/** An owner key (from a row that holds only the key) for `view`: another owner's, to a remote caller, is hashed. */
export function ownerKeyFor(key: string, view: OwnerView): string {
	if (view.kind === "local") return key;
	return view.caller !== undefined && ownerKey(view.caller) === key ? key : `other ${ownerKeyTag(key)}`;
}

/** Another owner as a remote caller sees it: the hash `ownerTag` gives. */
export type OtherOwner = { kind: "other"; id: string };

/** A lease as `view` sees it (`ls --json`, `port ls --json`, `port release --json`). */
export type ViewedLease = Omit<Lease, "owner" | "pid"> & { owner: Owner | OtherOwner; pid?: number; mine?: boolean };

/**
 * Locally: the lease as stored. To a remote caller: `mine` on every lease, and another owner's lease loses its owner
 * (→ `OtherOwner`) and its pid.
 */
export function viewLease(lease: Lease, view: OwnerView): ViewedLease {
	if (view.kind === "local") return lease;
	if (seesOwner(lease.owner, view)) return { ...lease, mine: true };
	const { pid: _pid, owner, ...rest } = lease;
	return { ...rest, owner: { kind: "other", id: ownerKeyTag(ownerKey(owner)) }, mine: false };
}

/** The OWNER column of a viewed lease. */
export function describeViewed(owner: Owner | OtherOwner): string {
	return owner.kind === "other" ? `other ${owner.id}` : describeOwner(owner);
}

/** The WHERE column of a viewed lease. */
export function locationOfViewed(owner: Owner | OtherOwner): string | undefined {
	return owner.kind === "other" ? undefined : ownerLocation(owner);
}
