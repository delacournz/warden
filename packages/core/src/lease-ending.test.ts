import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearLeaseEnding, LEASE_ENDING_MS, leaseEnding, markLeaseEnding } from "./lease-ending";
import { openStore, type Store } from "./store";

let dir: string;
let store: Store;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-lease-ending-"));
	store = openStore(join(dir, "warden.db"));
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function lease(): string {
	return store.insertLease(
		{ resource: { kind: "port", port: 4000 }, owner: { kind: "agent", sessionId: "s", cwd: "/" }, ttlMs: 60_000 },
		0
	).id;
}

describe("a lease being released", () => {
	test("is ending from the mark until it is cleared", () => {
		const id = lease();
		expect(leaseEnding(store, id, 10)).toBe(false);
		markLeaseEnding(store, id, 10);
		expect(leaseEnding(store, id, 11)).toBe(true);
		clearLeaseEnding(store, id);
		expect(leaseEnding(store, id, 12)).toBe(false);
	});

	test("a release that died half way stops counting after LEASE_ENDING_MS", () => {
		const id = lease();
		markLeaseEnding(store, id, 10);
		expect(leaseEnding(store, id, 10 + LEASE_ENDING_MS)).toBe(false);
	});

	test("deleting the lease deletes its mark", () => {
		const id = lease();
		markLeaseEnding(store, id, 10);
		store.deleteLeases([id]);
		expect(leaseEnding(store, id, 11)).toBe(false);
	});
});
