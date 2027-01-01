/**
 * One check of `warden host doctor`, as its `--json` prints it. `warning`: passed, but worth a look (never fails the
 * doctor). `hint`: what to do about it; `detail` says it too.
 */
export type HostCheck = { name: string; ok: boolean; detail: string; warning?: true; hint?: string };

export const warning = (name: string, detail: string, hint?: string): HostCheck => ({
	name,
	ok: true,
	warning: true,
	detail,
	...(hint ? { hint } : {}),
});

export const failure = (name: string, detail: string, hint?: string): HostCheck => ({
	name,
	ok: false,
	detail,
	...(hint ? { hint } : {}),
});
