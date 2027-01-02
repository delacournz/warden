import { Button } from "@delacournz/apogee/button";
import {
	Dialog,
	DialogClose,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPopup,
	DialogTitle,
} from "@delacournz/apogee/dialog";
import { Radio, RadioGroup } from "@delacournz/apogee/radio-group";
import { Spinner } from "@delacournz/apogee/spinner";
import { useEffect, useId, useState } from "react";
import type { Platform } from "../../core/api/device.api.ts";
import { listPlaces } from "./dashboard.api.ts";
import { firstUsable, type Os, type Place, type PlaceOption, type Places, parsePlaces, placesFor } from "./places.ts";

const DEVICE: Record<Platform, string> = { ios: "iOS simulator", android: "Android emulator" };

/** One choice: the whole card is the radio's label. */
function OptionCard({
	value,
	title,
	detail,
	disabled,
}: {
	value: string;
	title: string;
	detail: string;
	disabled?: boolean;
}) {
	const id = useId();
	return (
		<label
			htmlFor={id}
			className="flex items-start gap-3 rounded-lg border p-3 has-data-checked:border-primary has-data-checked:bg-accent/50 has-data-disabled:opacity-60"
		>
			<Radio id={id} value={value} disabled={disabled} className="mt-0.5" />
			<span className="flex min-w-0 flex-col gap-0.5">
				<span className="font-medium text-sm">{title}</span>
				<span className="text-muted-foreground text-xs">{detail}</span>
			</span>
		</label>
	);
}

function Group({ title, options, empty }: { title: string; options: PlaceOption[]; empty?: string }) {
	const id = useId();
	return (
		<section aria-labelledby={id} className="flex flex-col gap-2">
			<h3 id={id} className="font-medium text-muted-foreground text-xs">
				{title}
			</h3>
			{options.map((o) => (
				<OptionCard
					key={o.id}
					value={o.id}
					title={o.title}
					detail={o.disabled ?? o.detail}
					disabled={o.disabled !== undefined}
				/>
			))}
			{options.length === 0 && empty ? <p className="text-muted-foreground text-xs">{empty}</p> : null}
		</section>
	);
}

type FormProps = {
	platform: Platform;
	places: Places;
	loading: boolean;
	onStart: (place: Place) => void;
};

const REMOTE = "remote";

/**
 * Two questions: this machine or somewhere else, then (somewhere else) which runner or warden's cloud. A machine that
 * cannot run the platform is asked only the second.
 */
function PlaceForm({ platform, places, loading, onStart }: FormProps) {
	const [side, setSide] = useState<string>(places.local ? places.local.id : REMOTE);
	const [picked, setPicked] = useState<string | null>(null);
	const remote = [...places.runners, ...places.cloud];
	const chosen = remote.find((o) => o.id === picked && o.disabled === undefined) ?? firstUsable(places.runners);
	const choice = side === REMOTE ? chosen : places.local;
	return (
		<>
			<DialogPanel className="flex flex-col gap-4">
				{places.local ? (
					<RadioGroup value={side} onValueChange={(v) => setSide(String(v))} aria-label="Local or remote">
						<OptionCard value={places.local.id} title={places.local.title} detail={places.local.detail} />
						<OptionCard value={REMOTE} title="Remote" detail="On a self-hosted runner, or in Warden's cloud." />
					</RadioGroup>
				) : null}
				{side === REMOTE && loading ? (
					<div className="flex items-center gap-2 text-muted-foreground text-sm">
						<Spinner />
						Looking for your runners…
					</div>
				) : null}
				{side === REMOTE && !loading ? (
					<RadioGroup
						value={chosen?.id ?? null}
						onValueChange={(v) => setPicked(String(v))}
						aria-label={`Where to run the ${DEVICE[platform]}`}
						className="gap-4"
					>
						<Group
							title="Self-hosted runners"
							options={places.runners}
							empty={
								places.runnersUnavailable ?? "None yet. Add a machine with warden host enroll, or warden host add."
							}
						/>
						<Group title="Warden cloud" options={places.cloud} />
					</RadioGroup>
				) : null}
			</DialogPanel>
			<DialogFooter>
				<DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
				<Button
					disabled={choice === undefined || (side === REMOTE && loading)}
					onClick={() => (choice ? onStart(choice.place) : undefined)}
				>
					Start session
				</Button>
			</DialogFooter>
		</>
	);
}

type Props = {
	/** the platform asked for; null = closed */
	platform: Platform | null;
	os: Os;
	onClose: () => void;
	onStart: (platform: Platform, place: Place) => void;
};

/**
 * New session: where the device runs. What costs money is never picked for the user: a Warden Mac or a hosted
 * emulator is used only when they select it (or "Any free runner", which says so).
 */
export function NewSessionDialog({ platform, os, onClose, onStart }: Props) {
	const [doc, setDoc] = useState<unknown>(null);
	const [loading, setLoading] = useState(true);
	const [failed, setFailed] = useState<string | null>(null);
	const open = platform !== null;

	useEffect(() => {
		if (!open) return;
		let stale = false;
		setLoading(true);
		setFailed(null);
		listPlaces()
			.then(
				(d) => (stale ? undefined : setDoc(d)),
				(e: unknown) => (stale ? undefined : setFailed(e instanceof Error ? e.message : String(e)))
			)
			.finally(() => (stale ? undefined : setLoading(false)));
		return () => {
			stale = true;
		};
	}, [open]);

	const iosElsewhere = platform === "ios" && os !== "macos";
	return (
		<Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
			<DialogPopup>
				{platform ? (
					<>
						<DialogHeader>
							<DialogTitle>New {DEVICE[platform]}</DialogTitle>
							<DialogDescription>
								{iosElsewhere ? "iOS simulators need a Mac. Which one should it run on?" : "Where should it run?"}
							</DialogDescription>
							{failed ? (
								<p role="alert" className="text-destructive text-sm">
									Could not list your runners: {failed}
								</p>
							) : null}
						</DialogHeader>
						<PlaceForm
							key={platform}
							platform={platform}
							places={placesFor(platform, os, parsePlaces(doc))}
							loading={loading}
							onStart={(place) => onStart(platform, place)}
						/>
					</>
				) : null}
			</DialogPopup>
		</Dialog>
	);
}
