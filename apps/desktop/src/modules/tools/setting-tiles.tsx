import { Slider } from "@delacournz/apogee/slider";
import { CircleHalf, CircleHalfTilt, Drop, Ear, TextAa, Wind } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import type { Appearance, DeviceConditions } from "../../core/api/conditions.types.ts";
import type { Platform } from "../../core/api/device.api.ts";
import {
	isPending,
	type ToggleKey,
	type ToolsIntent,
	textSizeIndex,
	textSizeLabel,
	textSizeSteps,
	toggleOn,
	toggleOp,
	togglesFor,
} from "./conditions.ts";
import { ChangedDot, IconWell, ToggleTile } from "./tiles.tsx";

/** What every tile is handed: the device's state (in-flight sets laid over it) and a way to ask for a change. */
export type TileProps = {
	state: DeviceConditions;
	platform: Platform;
	disabled: boolean;
	pending: readonly string[];
	send: (intent: ToolsIntent) => void;
};

const TOGGLE_ICON: Record<ToggleKey, ReactNode> = {
	contrast: <CircleHalf weight="fill" />,
	highContrastText: <CircleHalf weight="fill" />,
	reduceMotion: <Wind />,
	reduceTransparency: <Drop />,
	screenReader: <Ear />,
	colorInversion: <CircleHalfTilt weight="fill" />,
};

const SWATCH: Record<Appearance, { label: string; body: string; bar: string }> = {
	light: { label: "Light", body: "bg-neutral-100", bar: "bg-neutral-300" },
	dark: { label: "Dark", body: "bg-neutral-900 ring-1 ring-white/15 ring-inset", bar: "bg-neutral-700" },
};

/**
 * The 2×2 Appearance tile: two phone swatches, the device's current one ringed and pressed. No ring when the
 * device could not report its appearance.
 */
export function AppearanceTile({ state, disabled, pending, send }: TileProps) {
	const current = state.appearance;
	const changed = state.changed.includes("appearance");
	const busy = isPending(pending, "appearance");
	return (
		<div
			className={`glass-tile col-span-2 row-span-2 flex flex-col rounded-[18px] p-2.5 ${busy ? "tile-pending" : ""}`}
		>
			<span className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90">
				Appearance
				{changed && <ChangedDot />}
			</span>
			<div className="flex flex-1 items-end justify-center gap-3">
				{(["light", "dark"] as const).map((value) => {
					const swatch = SWATCH[value];
					const selected = current === value;
					return (
						<button
							key={value}
							type="button"
							aria-pressed={selected}
							aria-label={`${swatch.label} appearance`}
							disabled={disabled}
							onClick={() => {
								if (!selected) send({ kind: "set", set: { area: "appearance", value } });
							}}
							className="group flex flex-col items-center gap-1.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
						>
							<span
								aria-hidden
								className={`flex h-12 w-7 flex-col items-center rounded-[8px] pt-1.5 outline-offset-2 ${swatch.body} ${selected ? "outline-2 outline-foreground" : "group-hover:outline-1 group-hover:outline-white/30"}`}
							>
								<span className={`h-1 w-3 rounded-full ${swatch.bar}`} />
							</span>
							<span className={`text-[10px] ${selected ? "text-foreground" : "text-muted-foreground"}`}>
								{swatch.label}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

/** The platform's accessibility switches as 2×1 tiles (four on each platform, so the grid stays even). */
export function A11yToggles({ state, platform, disabled, pending, send }: TileProps) {
	return togglesFor(platform).map(({ key, label }) => (
		<ToggleTile
			key={key}
			label={label}
			icon={TOGGLE_ICON[key]}
			on={toggleOn(state.a11y, key)}
			pending={isPending(pending, `a11y.${key}`)}
			disabled={disabled}
			onToggle={(on) => send({ kind: "set", set: { area: "a11y", op: toggleOp(key, on) } })}
		/>
	));
}

const first = (value: number | readonly number[]): number => (typeof value === "number" ? value : (value[0] ?? 0));

/**
 * The full-width Text Size tile: the platform's stops on a slider. Dragging only moves the label; the size is
 * sent once, on release, so the device never relayouts per step.
 */
export function TextSizeTile({ state, platform, disabled, pending, send }: TileProps) {
	const steps = textSizeSteps(platform);
	const index = textSizeIndex(platform, state.a11y.textSize);
	const [drag, setDrag] = useState<number | null>(null);
	const shown = drag ?? index;
	const size = steps[shown] ?? steps[index];
	const isDefault = index === textSizeIndex(platform, undefined);
	const changed = state.a11y.textSize !== undefined && !isDefault;
	return (
		<div
			className={`glass-tile col-span-4 flex flex-col gap-2 rounded-[18px] p-2.5 ${isPending(pending, "a11y.textSize") ? "tile-pending" : ""}`}
		>
			<div className="flex items-center gap-2.5">
				<IconWell on={!isDefault} size="sm">
					<TextAa />
				</IconWell>
				<span className="flex flex-1 items-center gap-1.5 text-xs font-medium">
					Text Size
					{changed && <ChangedDot />}
				</span>
				<span className="text-[11px] text-muted-foreground tabular-nums">
					{size === undefined ? "" : textSizeLabel(size)}
				</span>
			</div>
			<div className="flex items-center gap-2 px-0.5">
				<span aria-hidden className="text-[10px] text-muted-foreground">
					A
				</span>
				<Slider
					aria-label="Text size"
					min={0}
					max={steps.length - 1}
					step={1}
					value={shown}
					disabled={disabled}
					onValueChange={(value: number | readonly number[]) => setDrag(first(value))}
					onValueCommitted={(value: number | readonly number[]) => {
						setDrag(null);
						const next = steps[first(value)];
						if (next !== undefined && first(value) !== index)
							send({ kind: "set", set: { area: "a11y", op: { textSize: next } } });
					}}
					className="min-w-0 flex-1 [&_[data-slot=slider-control]]:min-w-0"
				/>
				<span aria-hidden className="text-sm text-muted-foreground">
					A
				</span>
			</div>
		</div>
	);
}
