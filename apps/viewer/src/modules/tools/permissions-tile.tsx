import { Button } from "@delacournz/apogee/button";
import { ArrowCounterClockwise, Check, ShieldCheck, X } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { PermissionName, PermissionState } from "../../core/api/conditions.types.ts";
import { isPending, permissionsFor } from "./conditions.ts";
import type { TileProps } from "./setting-tiles.tsx";
import { ExpandTile } from "./tiles.tsx";

const CHOICES: readonly { state: PermissionState; verb: string; icon: ReactNode }[] = [
	{ state: "granted", verb: "Allow", icon: <Check weight="bold" /> },
	{ state: "denied", verb: "Deny", icon: <X weight="bold" /> },
	{ state: "unset", verb: "Reset", icon: <ArrowCounterClockwise weight="bold" /> },
];

function summaryOf(bundleId: string | undefined, set: number): string {
	if (!bundleId) return "No app open";
	return set === 0 ? bundleId : `${set} set · ${bundleId}`;
}

/**
 * Permissions of the app the agent last opened: per row, allow / deny / reset (the app asks again). A grant or
 * denial is filled; the untouched default only tinted, so the rows someone changed stand out. Without an app there is
 * nothing to apply them to, so the rows wait with a hint.
 */
export function PermissionsTile({
	state,
	platform,
	disabled,
	pending,
	send,
	open,
	onOpenChange,
}: TileProps & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { bundleId, permissions } = state;
	const set = Object.values(permissions).filter((s) => s !== "unset").length;
	const off = disabled || !bundleId;
	const choose = (name: PermissionName, value: PermissionState) =>
		send({ kind: "set", set: { area: "permissions", grants: { [name]: value }, ...(bundleId ? { bundleId } : {}) } });

	return (
		<ExpandTile
			icon={<ShieldCheck weight={set > 0 ? "fill" : "regular"} />}
			title="Permissions"
			summary={summaryOf(bundleId, set)}
			active={set > 0}
			changed={state.changed.includes("permissions")}
			open={open}
			onOpenChange={onOpenChange}
		>
			{!bundleId && (
				<p className="mb-2 text-[11px] text-muted-foreground">
					Open an app on the device first (<code className="font-mono">warden ui open</code>), then set its permissions
					here.
				</p>
			)}
			<ul className="flex flex-col">
				{permissionsFor(platform).map(({ name, label }) => {
					const current = permissions[name] ?? "unset";
					return (
						<li
							key={name}
							className={`flex h-8 items-center gap-2 ${isPending(pending, `permissions.${name}`) ? "tile-pending" : ""}`}
						>
							<span className="min-w-0 flex-1 truncate text-xs text-foreground/90">{label}</span>
							<div className="flex gap-0.5 rounded-full bg-white/6 p-0.5">
								{CHOICES.map((choice) => {
									const selected = current === choice.state;
									return (
										<button
											key={choice.state}
											type="button"
											aria-pressed={selected}
											aria-label={`${choice.verb} ${label}`}
											title={`${choice.verb} ${label}`}
											disabled={off}
											onClick={() => {
												if (!selected) choose(name, choice.state);
											}}
											className={`flex size-6 items-center justify-center rounded-full outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none [&_svg]:size-3 ${
												!selected
													? "text-muted-foreground hover:bg-white/10 hover:text-foreground"
													: choice.state === "unset"
														? "bg-white/12 text-foreground"
														: "bg-foreground text-background"
											}`}
										>
											{choice.icon}
										</button>
									);
								})}
							</div>
						</li>
					);
				})}
			</ul>
			{set > 0 && bundleId && (
				<Button
					size="xs"
					variant="ghost"
					disabled={disabled}
					onClick={() => send({ kind: "resetPermissions", bundleId })}
					className="mt-1 text-muted-foreground"
				>
					Reset this app's permissions
				</Button>
			)}
		</ExpandTile>
	);
}
