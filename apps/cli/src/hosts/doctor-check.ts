/** One line of `warden host doctor`. `warning`: passed, but worth a look. */
export type DoctorCheck = { name: string; ok: boolean; detail: string; warning?: true };

export const warning = (name: string, detail: string): DoctorCheck => ({ name, ok: true, warning: true, detail });
