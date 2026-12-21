import { Button } from "@delacournz/apogee/button";
import { Input } from "@delacournz/apogee/input";
import { Bicycle, Car, MapPin, PersonSimpleRun } from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import type { LocationScenario } from "../../core/api/conditions.types.ts";
import { LOCATION_PRESETS, parseLatLon } from "../interaction/location.ts";
import { isPending, locationSummary, samePlace } from "./conditions.ts";
import type { TileProps } from "./setting-tiles.tsx";
import { Chip, ExpandTile } from "./tiles.tsx";

const ROUTES: readonly { name: LocationScenario; label: string; icon: ReactNode }[] = [
	{ name: "city-run", label: "Run", icon: <PersonSimpleRun /> },
	{ name: "city-bike", label: "Bike", icon: <Bicycle /> },
	{ name: "freeway", label: "Drive", icon: <Car /> },
];

function Group({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-1.5">
			<span className="text-[11px] text-muted-foreground">{label}</span>
			<div className="flex flex-wrap gap-1.5">{children}</div>
		</div>
	);
}

/**
 * Location: play a moving route, drop the device at a place, or paste `lat, lon`. The chip of what the device is
 * simulating now is filled; Stop clears it (release would too).
 */
export function LocationTile({
	state,
	disabled,
	pending,
	send,
	open,
	onOpenChange,
}: TileProps & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [text, setText] = useState("");
	const [invalid, setInvalid] = useState(false);
	const errorId = useId();
	const location = state.location;
	const point = location?.kind === "point" ? location : null;

	const submit = (e: FormEvent) => {
		e.preventDefault();
		const at = parseLatLon(text);
		setInvalid(at === null);
		if (!at) return;
		send({ kind: "set", set: { area: "location", op: { kind: "point", lat: at.latitude, lon: at.longitude } } });
		setText("");
	};

	return (
		<ExpandTile
			icon={<MapPin weight={location ? "fill" : "regular"} />}
			title="Location"
			summary={locationSummary(location)}
			active={location !== undefined}
			changed={state.changed.includes("location")}
			open={open}
			onOpenChange={onOpenChange}
		>
			<div className={`flex flex-col gap-3 ${isPending(pending, "location") ? "tile-pending" : ""}`}>
				<Group label="Routes">
					{ROUTES.map((route) => (
						<Chip
							key={route.name}
							selected={location?.kind === "scenario" && location.name === route.name}
							disabled={disabled}
							onClick={() =>
								send({ kind: "set", set: { area: "location", op: { kind: "scenario", name: route.name } } })
							}
						>
							{route.icon}
							{route.label}
						</Chip>
					))}
				</Group>
				<Group label="Places">
					{LOCATION_PRESETS.map((place) => (
						<Chip
							key={place.name}
							selected={point !== null && samePlace(point, place)}
							disabled={disabled}
							onClick={() =>
								send({
									kind: "set",
									set: { area: "location", op: { kind: "point", lat: place.latitude, lon: place.longitude } },
								})
							}
						>
							{place.name}
						</Chip>
					))}
				</Group>
				<form className="flex flex-col gap-1" onSubmit={submit}>
					<div className="flex gap-1.5">
						<Input
							size="sm"
							aria-label="Coordinates"
							aria-invalid={invalid || undefined}
							aria-describedby={invalid ? errorId : undefined}
							placeholder="lat, lon"
							value={text}
							disabled={disabled}
							onChange={(e) => {
								setText(e.target.value);
								setInvalid(false);
							}}
							autoComplete="off"
							spellCheck={false}
							className="font-mono"
						/>
						<Button type="submit" size="sm" variant="secondary" disabled={disabled || text.trim() === ""}>
							Set
						</Button>
					</div>
					{invalid && (
						<span id={errorId} className="text-[11px] text-destructive-foreground">
							Enter a latitude and longitude, like -36.85, 174.76.
						</span>
					)}
				</form>
				{location && (
					<Button
						size="xs"
						variant="ghost"
						disabled={disabled}
						onClick={() => send({ kind: "set", set: { area: "location", op: { kind: "clear" } } })}
						className="self-start text-muted-foreground"
					>
						Stop simulating
					</Button>
				)}
			</div>
		</ExpandTile>
	);
}
