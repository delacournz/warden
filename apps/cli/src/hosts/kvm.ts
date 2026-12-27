import { accessSync, constants, existsSync } from "node:fs";

/** The Linux Android emulator needs KVM: without it a claim boots nothing. Both doctors check it on Linux. */

const KVM_DEVICE = "/dev/kvm";

export type KvmState = "ok" | "missing" | "denied";

export function kvmState(path: string = KVM_DEVICE): KvmState {
	if (!existsSync(path)) return "missing";
	try {
		accessSync(path, constants.R_OK | constants.W_OK);
		return "ok";
	} catch {
		return "denied";
	}
}

export function kvmReport(state: KvmState): { ok: boolean; detail: string } {
	switch (state) {
		case "ok":
			return { ok: true, detail: `${KVM_DEVICE} is readable and writable` };
		case "missing":
			return {
				ok: false,
				detail: `${KVM_DEVICE} is missing, so no Android emulator can run: this machine has no virtualisation (a virtual machine needs nested virtualisation)`,
			};
		case "denied":
			return {
				ok: false,
				detail: `this user cannot read and write ${KVM_DEVICE}, so no Android emulator can run: add the user to the kvm group (sudo usermod -aG kvm "$USER"), then log in again`,
			};
	}
}
