import { HOST_OWNER_ENV, parseHostOwner } from "./hosts/registry";
import { ownerKey, ownerKeyTag } from "./store";
import { describeOwner, type HostOwner, type Lease, type Owner, ownerLocation, sameOwner } from "./types";

/**
 * Who reads a message that may name a lease owner. `local`: the person at this Mac (the host admin), who sees every
 * owner as it is. `remote`: a laptop reaching this Mac through `__host-serve` (`WARDEN_HOST_OWNER` set), who sees
 * itself as itself and every other owner only as `other <ownerTag>`, the hash `ls --json` shows. `caller` is absent
 * when the value does not parse: then nobody is shown raw (fail closed). `salts` keys those hashes (the store).
 */
export type OwnerView = { kind: "local" } | { kind: "remote"; caller?: HostOwner; salts: TagSalts };

/** Where a remote view gets the secret its `other <hash>` tags are keyed with: the store, read only when a tag is made. */
export type TagSalts = { ownerTagSalt(): string };

export const LOCAL_VIEW: OwnerView = { kind: "local" };

export function ownerViewOf(env: Record<string, string | undefined>, salts: TagSalts): OwnerView {
	const raw = env[HOST_OWNER_ENV];
	if (raw === undefined || raw === "") return LOCAL_VIEW;
	const caller = parseHostOwner(raw);
	return caller ? { kind: "remote", caller, salts } : { kind: "remote", salts };
}

/**
 * The view of a known caller: a host owner is a remote caller (it only exists under `__host-serve`), anyone else is
 * local. For code that has the caller's owner but not the env (build locks, device leases).
 */
export function ownerViewFor(caller: Owner, salts: TagSalts): OwnerView {
	return caller.kind === "host" ? { kind: "remote", caller, salts } : LOCAL_VIEW;
}

/** Whether `view` may see `owner` as it is. */
export function seesOwner(owner: Owner, view: OwnerView): boolean {
	return view.kind === "local" || (view.caller !== undefined && sameOwner(owner, view.caller));
}

/** `describeOwner` for `view`: another owner, to a remote caller, is `other <hash>`. */
export function describeOwnerFor(owner: Owner, view: OwnerView): string {
	if (view.kind === "local" || seesOwner(owner, view)) return describeOwner(owner);
	return `other ${ownerKeyTag(ownerKey(owner), view.salts.ownerTagSalt())}`;
}

/** `ownerLocation` for `view`: another owner's repo/worktree/cwd is never shown to a remote caller. */
export function ownerLocationFor(owner: Owner, view: OwnerView): string | undefined {
	return seesOwner(owner, view) ? ownerLocation(owner) : undefined;
}

/** An owner key (from a row that holds only the key) for `view`: another owner's, to a remote caller, is hashed. */
export function ownerKeyFor(key: string, view: OwnerView): string {
	if (view.kind === "local") return key;
	if (view.caller !== undefined && ownerKey(view.caller) === key) return key;
	return `other ${ownerKeyTag(key, view.salts.ownerTagSalt())}`;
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
	const { pidFromEarlierBoot: _, ...shown } = lease;
	if (view.kind === "local") return shown;
	if (seesOwner(lease.owner, view)) return { ...shown, mine: true };
	const { pid: _pid, owner, ...rest } = shown;
	return {
		...rest,
		owner: { kind: "other", id: ownerKeyTag(ownerKey(owner), view.salts.ownerTagSalt()) },
		mine: false,
	};
}

/** The OWNER column of a viewed lease. */
export function describeViewed(owner: Owner | OtherOwner): string {
	return owner.kind === "other" ? `other ${owner.id}` : describeOwner(owner);
}

/** The WHERE column of a viewed lease. */
export function locationOfViewed(owner: Owner | OtherOwner): string | undefined {
	return owner.kind === "other" ? undefined : ownerLocation(owner);
}
