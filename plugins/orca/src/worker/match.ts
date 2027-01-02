import type { MatchedBy } from "../protocol";
import type { AgentLease } from "./leases";

export type WorkspaceScope = {
	path: string;
	/** Every workspace's path: the deepest one that holds a folder owns it. */
	allPaths: readonly string[];
	/** Session ids of the agents in this workspace. */
	sessionIds: readonly string[];
};

export type MatchedLease = AgentLease & { matchedBy: MatchedBy };

const holds = (parent: string, child: string) =>
	child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * The leases that belong to a workspace. An owner with a session id counts only by that id, so another session's
 * device stays hidden even when it was claimed in this folder; the folder decides only for owners without one.
 */
export function matchLeases(
	leases: readonly AgentLease[],
	scope: WorkspaceScope,
	realpath: (path: string) => string
): MatchedLease[] {
	const own = realpath(scope.path);
	const paths = scope.allPaths.map(realpath);

	const matchOf = ({ owner }: AgentLease): MatchedBy | undefined => {
		switch (owner.kind) {
			case "session":
				return scope.sessionIds.includes(owner.sessionId) ? "session" : undefined;
			case "folder": {
				const cwd = realpath(owner.cwd);
				if (!holds(own, cwd)) return undefined;
				return paths.some((path) => path.length > own.length && holds(path, cwd)) ? undefined : "cwd";
			}
			case "other":
				return undefined;
		}
	};

	return leases.flatMap((lease) => {
		const matchedBy = matchOf(lease);
		return matchedBy ? [{ ...lease, matchedBy }] : [];
	});
}
