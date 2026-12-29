import type { AccessUnit } from "@delacour/warden-embed/protocol";
import type { FramesPost, UnitPart } from "../../live-protocol";

/** Orca takes 200 posts in 10 s from a plugin, every view together; the rest are for the device list. */
const GAP_MS = 60;
/** Orca drops a post over 256 KiB. */
const MAX_CHARS = 200_000;
/** A view this far behind goes on with the next keyframe: late pictures are worth less than none. */
const MAX_WAITING_CHARS = 1_600_000;

type Remark = Pick<FramesPost, "drawn" | "refused">;
type Waiting = { parts: UnitPart[]; chars: number; remark: Remark; skipping: boolean };

export type FramePoster = {
	unit(viewId: string, unit: AccessUnit): void;
	remark(viewId: string, remark: Remark): void;
	drop(viewId: string): void;
};

function partsOf(unit: AccessUnit): UnitPart[] {
	const of = Math.ceil(unit.data.length / MAX_CHARS);
	if (of <= 1) return [unit];
	return Array.from({ length: of }, (_, part) => ({
		...unit,
		data: unit.data.slice(part * MAX_CHARS, (part + 1) * MAX_CHARS),
		part,
		of,
	}));
}

const isDue = ({ parts, remark }: Waiting) =>
	parts.length > 0 || remark.drawn !== undefined || remark.refused !== undefined;

/** The first parts that fit one post, at least one. */
function takeBatch(waiting: Waiting): UnitPart[] {
	let chars = 0;
	const over = waiting.parts.findIndex((part, index) => {
		chars += part.data.length;
		return index > 0 && chars > MAX_CHARS;
	});
	const batch = waiting.parts.splice(0, over === -1 ? waiting.parts.length : over);
	waiting.chars -= batch.reduce((sum, part) => sum + part.data.length, 0);
	return batch;
}

/** Posts every view's units inside Orca's limits: at once after a pause, else batched, the views in turn. */
export function createFramePoster(deps: {
	post: (post: FramesPost) => void;
	/** The encoder has to send a keyframe: this view skips to it. */
	needKey: (viewId: string) => void;
	now: () => number;
	setTimer: (run: () => void, ms: number) => unknown;
}): FramePoster {
	const views = new Map<string, Waiting>();
	let nextAt = Number.NEGATIVE_INFINITY;
	let timed = false;

	const waitingFor = (viewId: string): Waiting => {
		const known = views.get(viewId);
		if (known) return known;
		const fresh: Waiting = { parts: [], chars: 0, remark: {}, skipping: false };
		views.set(viewId, fresh);
		return fresh;
	};

	function pump(): void {
		const due = [...views].find(([, waiting]) => isDue(waiting));
		if (!due) return;
		const wait = nextAt - deps.now();
		if (wait > 0) {
			if (timed) return;
			timed = true;
			deps.setTimer(() => {
				timed = false;
				pump();
			}, wait);
			return;
		}
		const [viewId, waiting] = due;
		nextAt = deps.now() + GAP_MS;
		deps.post({ viewId, units: takeBatch(waiting), ...waiting.remark });
		waiting.remark = {};
		// Last in line now.
		views.delete(viewId);
		views.set(viewId, waiting);
		pump();
	}

	return {
		unit(viewId, unit) {
			const waiting = waitingFor(viewId);
			if (waiting.skipping && !unit.key) return;
			waiting.skipping = false;
			waiting.parts.push(...partsOf(unit));
			waiting.chars += unit.data.length;
			if (waiting.chars > MAX_WAITING_CHARS) {
				views.set(viewId, { parts: [], chars: 0, remark: waiting.remark, skipping: true });
				deps.needKey(viewId);
			}
			pump();
		},
		remark(viewId, remark) {
			const waiting = waitingFor(viewId);
			waiting.remark = { ...waiting.remark, ...remark };
			pump();
		},
		drop: (viewId) => void views.delete(viewId),
	};
}
