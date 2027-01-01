import type { LiveOffer } from "../../live-protocol";
import type { DeviceInput } from "../../protocol";

/** Pages are asked while they are on screen, so one that wants the device answers within a frame or two. */
const ANSWER_MS = 2_000;

export type Offers = {
	/**
	 * Offers a started device to the pages. Resolves to whether one took it. `claim` runs as one does and has the last
	 * word: false when something else came up since.
	 */
	make(offer: LiveOffer, claim: () => boolean): Promise<boolean>;
	/** A page asks for the device: only the first one, in time, gets it. */
	take(device: DeviceInput): boolean;
};

const keyOf = ({ workspaceId, leaseId }: DeviceInput) => `${leaseId} ${workspaceId}`;

/** Started devices on offer to a page's live view. Asked for and not just sent: a page out of sight must not get one. */
export function createOffers(deps: {
	post: (offer: LiveOffer) => void;
	setTimer: (run: () => void, ms: number) => unknown;
	clearTimer: (timer: unknown) => void;
}): Offers {
	const pending = new Map<string, () => boolean>();
	return {
		make(offer, claim) {
			const { promise, resolve } = Promise.withResolvers<boolean>();
			const settle = (taken: boolean) => {
				pending.delete(keyOf(offer));
				deps.clearTimer(timer);
				resolve(taken);
				return taken;
			};
			const timer = deps.setTimer(() => settle(false), ANSWER_MS);
			pending.set(keyOf(offer), () => settle(claim()));
			deps.post(offer);
			return promise;
		},
		take: (device) => pending.get(keyOf(device))?.() ?? false,
	};
}
