const SPS = 7;
const hex = (byte: number) => byte.toString(16).padStart(2, "0");

/** The WebCodecs codec string (`avc1.PPCCLL`) of an Annex-B access unit, from its SPS; undefined without one. */
export function avcCodecOf(annexB: Uint8Array): string | undefined {
	for (let i = 0; i + 6 < annexB.length; i++) {
		if (annexB[i] !== 0 || annexB[i + 1] !== 0 || annexB[i + 2] !== 1) continue;
		if (((annexB[i + 3] ?? 0) & 0x1f) !== SPS) continue;
		return `avc1.${hex(annexB[i + 4] ?? 0)}${hex(annexB[i + 5] ?? 0)}${hex(annexB[i + 6] ?? 0)}`;
	}
	return undefined;
}
