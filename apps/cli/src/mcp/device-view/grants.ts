import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir } from "@delacour/warden-core/private-fs";
import { wardenHome } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";

type Env = Record<string, string | undefined>;

/** Who called `device_view`: an agent session, or a host that names none, whose reach is this server process. */
export type ViewCaller = { kind: "session"; owner: Owner } | { kind: "process" };

/** A lease a server process took for a caller without a session, and whom it took it for. */
export type ClaimedLease = { leaseId: string; owner: Owner };

/**
 * What a view's token stands for. `lease` opens that one lease, as the owner checked when it was minted. `list` only
 * lists its caller's devices (each then gets a `lease` token of its own): it is what a session with none, or several,
 * gets. `claimed` = what the server that minted it had claimed, for a caller without a session.
 */
export type ViewGrant =
	| { scope: "lease"; leaseId: string; caller: ViewCaller; owner: Owner; mintedAt: number }
	| { scope: "list"; caller: ViewCaller; claimed?: ClaimedLease[]; mintedAt: number };

export type Grants = {
	/** a new token for `grant` */
	mint(grant: ViewGrant): Result<string>;
	resolve(token: string): ViewGrant | undefined;
};

/** A grant whose lease ended still resolves this long: its view then says "ended", not "unknown". */
const KEEP_MS = 24 * 3_600_000;

const digestOf = (token: string) => createHash("sha256").update(token).digest("hex");

/** A name for a token's view that is safe to write down. */
export const grantIdOf = (token: string) => digestOf(token).slice(0, 16);

/** `sameOwner` judges the owner: the shape is all that is checked. */
const ownerSchema = z.looseObject({ kind: z.enum(["agent", "user", "ci", "host"]) });
const callerSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("session"), owner: ownerSchema }),
	z.object({ kind: z.literal("process") }),
]);
const common = { caller: callerSchema, mintedAt: z.number() };
const claimedSchema = z.array(z.object({ leaseId: z.string().min(1), owner: ownerSchema }));
const grantSchema = z.discriminatedUnion("scope", [
	z.object({ scope: z.literal("lease"), leaseId: z.string().min(1), owner: ownerSchema, ...common }),
	z.object({ scope: z.literal("list"), claimed: claimedSchema.optional(), ...common }),
]);

function readGrant(path: string): ViewGrant | undefined {
	try {
		const parsed = grantSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
		return parsed.success ? (parsed.data as unknown as ViewGrant) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The tokens `device_view` hands to views, kept in `$WARDEN_HOME/embed/views/` under their hash, so another `warden mcp`
 * of the same home answers the view too. Hosts need that: Claude's desktop app runs two servers, and sends the model's
 * calls to one and the view's to the other. A token reaches only what it was minted for, whoever presents it.
 */
export function createGrants(deps: { env: Env; now: () => number; leaseExists: (leaseId: string) => boolean }): Grants {
	const { env, now, leaseExists } = deps;
	const dir = join(wardenHome(env), "embed", "views");

	const spent = (grant: ViewGrant) =>
		now() - grant.mintedAt > KEEP_MS && !(grant.scope === "lease" && leaseExists(grant.leaseId));

	const sweep = (): void => {
		try {
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".json")) continue;
				const grant = readGrant(join(dir, file));
				if (grant === undefined || spent(grant)) rmSync(join(dir, file), { force: true });
			}
		} catch {
			// no directory yet: nothing to sweep
		}
	};

	const save = (digest: string, grant: ViewGrant): Result<void> => {
		const made = ensurePrivateDir(dir);
		if (!made.success) return made;
		try {
			const tmp = join(dir, `${digest}.tmp`);
			writeFileSync(tmp, JSON.stringify(grant), { mode: 0o600 });
			renameSync(tmp, join(dir, `${digest}.json`));
			return ok(undefined);
		} catch (error) {
			return err(error);
		}
	};

	return {
		mint(grant) {
			sweep();
			const token = randomBytes(32).toString("base64url");
			const saved = save(digestOf(token), grant);
			return saved.success ? ok(token) : saved;
		},
		resolve: (token) => readGrant(join(dir, `${digestOf(token)}.json`)),
	};
}
