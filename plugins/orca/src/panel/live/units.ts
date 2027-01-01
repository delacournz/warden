import type { AccessUnit } from "@delacour/warden-embed/protocol";
import type { UnitPart } from "../../live-protocol";

/** Puts units that came in parts together again. One with a part missing is left out: the player sees the gap. */
export function createUnitJoiner(): (parts: readonly UnitPart[]) => AccessUnit[] {
	let held: { seq: number; data: string[] } | undefined;
	return (parts) =>
		parts.flatMap(({ part, of, ...unit }): AccessUnit[] => {
			if (part === undefined || of === undefined) return [unit];
			if (part === 0) held = { seq: unit.seq, data: [] };
			if (held?.seq !== unit.seq || held.data.length !== part) return [];
			held.data.push(unit.data);
			return part === of - 1 ? [{ ...unit, data: held.data.join("") }] : [];
		});
}
