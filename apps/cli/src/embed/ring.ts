import type { AccessUnit } from "@delacour/warden-embed/protocol";

export type RingRead = {
	units: AccessUnit[];
	/** units between the reader's last one and the first of these */
	dropped: number;
	/** nothing here is decodable for this reader: ask the encoder for a keyframe */
	needsKey: boolean;
};

export type UnitRing = {
	push(unit: Omit<AccessUnit, "seq">): void;
	/** the newest unit's seq, 0 before the first key */
	head(): number;
	/** the units after `since` (0 = a new reader), up to `maxBytes` of data but never fewer than one */
	read(since: number, maxBytes: number): RingRead;
};

/** About 3 s at 60 fps: a reader further behind skips to a key instead of playing late. */
const MAX_UNITS = 180;
const MAX_BYTES = 16 * 1024 * 1024;

/**
 * The last few seconds of a stream. A reader either gets every unit after the one it has or starts again on a key, so
 * it never sees a gap inside a group of pictures. Units before the first key are not kept.
 */
export function createUnitRing(limits: { maxUnits?: number; maxBytes?: number } = {}): UnitRing {
	const maxUnits = limits.maxUnits ?? MAX_UNITS;
	const maxRingBytes = limits.maxBytes ?? MAX_BYTES;
	const units: AccessUnit[] = [];
	let bytes = 0;
	let seq = 0;

	const take = (from: number, maxBytes: number): AccessUnit[] => {
		const out: AccessUnit[] = [];
		let size = 0;
		for (let i = from; i < units.length; i++) {
			const unit = units[i] as AccessUnit;
			if (out.length > 0 && size + unit.data.length > maxBytes) break;
			out.push(unit);
			size += unit.data.length;
		}
		return out;
	};

	const newestKey = (): number => {
		let at = units.length - 1;
		while (at >= 0 && units[at]?.key !== true) at--;
		return at;
	};

	return {
		push(unit) {
			if (seq === 0 && !unit.key) return;
			units.push({ seq: ++seq, ...unit });
			bytes += unit.data.length;
			while (units.length > 1 && (units.length > maxUnits || bytes > maxRingBytes)) {
				bytes -= units.shift()?.data.length ?? 0;
			}
		},
		head: () => seq,
		read(since, maxBytes) {
			if (since >= seq) return { units: [], dropped: 0, needsKey: false };
			const oldest = units[0]?.seq ?? 0;
			if (since > 0 && since + 1 >= oldest) {
				return { units: take(since + 1 - oldest, maxBytes), dropped: 0, needsKey: false };
			}
			const key = newestKey();
			if (key < 0) return { units: [], dropped: 0, needsKey: true };
			const resumed = take(key, maxBytes);
			return { units: resumed, dropped: since > 0 ? (resumed[0]?.seq ?? 0) - since - 1 : 0, needsKey: false };
		},
	};
}
