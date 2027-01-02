import {
	AlertDialog,
	AlertDialogClose,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogPopup,
	AlertDialogTitle,
} from "@delacournz/apogee/alert-dialog";
import { Badge } from "@delacournz/apogee/badge";
import { Button } from "@delacournz/apogee/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@delacournz/apogee/empty";
import { Spinner } from "@delacournz/apogee/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@delacournz/apogee/table";
import { AndroidLogo, AppleLogo } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { Platform } from "../../core/api/device.api.ts";
import { onViewFailed, releaseSession, startSession, viewSession } from "./dashboard.api.ts";
import { NewSessionDialog } from "./new-session-dialog.tsx";
import type { Place } from "./places.ts";
import { formatAge, type Session } from "./sessions.ts";
import { type SessionsState, useSessions } from "./use-sessions.hook.ts";

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function PlatformIcon({ platform }: { platform: Platform }) {
	const Icon = platform === "ios" ? AppleLogo : AndroidLogo;
	return <Icon className="size-4 shrink-0 text-muted-foreground" weight="fill" aria-label={platform} />;
}

type RowProps = {
	session: Session;
	busy: boolean;
	onView: (s: Session) => void;
	onRelease: (s: Session) => void;
};

/** One lease: device, who holds it, state, age; View opens its window, Release ends it (asks when not ours). */
function SessionRow({ session, busy, onView, onRelease }: RowProps) {
	return (
		<TableRow>
			<TableCell>
				<div className="flex items-center gap-2">
					<PlatformIcon platform={session.platform} />
					<span className="font-medium">{session.device}</span>
					{session.host ? <Badge variant="outline">{session.host}</Badge> : null}
					{session.hosted ? <Badge variant="outline">Warden cloud</Badge> : null}
				</div>
			</TableCell>
			<TableCell className="text-muted-foreground">{session.owner}</TableCell>
			<TableCell className="text-muted-foreground">{session.label ?? ""}</TableCell>
			<TableCell>
				<Badge variant={session.alive ? "success" : "warning"}>{session.alive ? "alive" : "stale"}</Badge>
			</TableCell>
			<TableCell className="tabular-nums text-muted-foreground">{formatAge(session.ageMs)}</TableCell>
			<TableCell>
				<div className="flex justify-end gap-2">
					<Button size="sm" variant="outline" disabled={busy} onClick={() => onView(session)}>
						View
					</Button>
					<Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => onRelease(session)}>
						Release
					</Button>
				</div>
			</TableCell>
		</TableRow>
	);
}

/** What fills the window below the header, per loading state. */
function Body({
	state,
	busy,
	onView,
	onRelease,
}: {
	state: SessionsState;
	busy: string | null;
	onView: (s: Session) => void;
	onRelease: (s: Session) => void;
}) {
	if (state.kind === "loading") {
		return (
			<div className="flex flex-1 items-center justify-center">
				<Spinner />
			</div>
		);
	}
	if (state.kind === "no-cli") {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyTitle>warden isn't set up for this app yet</EmptyTitle>
					<EmptyDescription>
						{state.os === "windows"
							? "Install the warden CLI in WSL, then run warden desktop once in that shell."
							: "Install the warden CLI, then run warden desktop once in a terminal."}
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}
	if (state.kind === "error") {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyTitle>Could not list sessions</EmptyTitle>
					<EmptyDescription>{state.message}</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}
	if (state.sessions.length === 0) {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyTitle>No device sessions</EmptyTitle>
					<EmptyDescription>
						Start one here, or claim one in a terminal (warden claim ios) and it shows up here.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Device</TableHead>
					<TableHead>Held by</TableHead>
					<TableHead>Label</TableHead>
					<TableHead>State</TableHead>
					<TableHead>Age</TableHead>
					<TableHead />
				</TableRow>
			</TableHeader>
			<TableBody>
				{state.sessions.map((s) => (
					<SessionRow key={s.id} session={s} busy={busy === s.id} onView={onView} onRelease={onRelease} />
				))}
			</TableBody>
		</Table>
	);
}

/**
 * The Warden dashboard (window `dashboard`): every device lease on this machine, live, whoever took it. New
 * session asks where to run it (`NewSessionDialog`), claims the device and opens its window (closing that window asks to keep it running or shut it down); View opens any lease's window;
 * Release ends a lease, asking first when this app did not take it.
 */
export function Dashboard() {
	const { state, refresh } = useSessions();
	const [busy, setBusy] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [confirm, setConfirm] = useState<Session | null>(null);
	const [asking, setAsking] = useState<Platform | null>(null);
	const [progress, setProgress] = useState<string | null>(null);

	useEffect(() => {
		const off = onViewFailed(setNotice);
		return () => void off.then((stop) => stop());
	}, []);

	const run = async (key: string, work: () => Promise<unknown>) => {
		setBusy(key);
		setNotice(null);
		try {
			await work();
		} catch (e) {
			setNotice(errorText(e));
		} finally {
			setBusy(null);
			refresh();
		}
	};

	const start = async (platform: Platform, place: Place) => {
		setAsking(null);
		setProgress("Starting the session…");
		await run(`new-${platform}`, () => startSession(platform, place, setProgress));
		setProgress(null);
	};
	const view = (s: Session) => void run(s.id, () => viewSession(s));
	const release = (s: Session) => run(s.id, () => releaseSession(s.id));
	const askRelease = (s: Session) => (s.mine ? void release(s) : setConfirm(s));
	const canStart = state.kind === "ready";
	const count = state.kind === "ready" ? state.sessions.length : 0;

	return (
		<div className="flex h-screen flex-col bg-background text-foreground">
			<header className="flex items-center justify-between gap-4 border-b px-6 py-4">
				<div>
					<h1 className="font-semibold text-lg">Warden</h1>
					<p className="text-muted-foreground text-sm">
						{state.kind === "ready"
							? `${count} device session${count === 1 ? "" : "s"} on this machine`
							: "Device sessions"}
					</p>
				</div>
				<div className="flex gap-2">
					<Button disabled={!canStart || busy !== null} loading={busy === "new-ios"} onClick={() => setAsking("ios")}>
						<AppleLogo weight="fill" />
						New iOS session
					</Button>
					<Button
						variant="outline"
						disabled={!canStart || busy !== null}
						loading={busy === "new-android"}
						onClick={() => setAsking("android")}
					>
						<AndroidLogo weight="fill" />
						New Android session
					</Button>
				</div>
			</header>
			{progress ? (
				<p role="status" className="flex items-center gap-2 border-b px-6 py-2 text-muted-foreground text-sm">
					<Spinner />
					<span className="truncate">{progress}</span>
				</p>
			) : null}
			{notice ? (
				<p role="alert" className="border-b bg-destructive/10 px-6 py-2 text-destructive text-sm">
					{notice}
				</p>
			) : null}
			<main className="flex flex-1 flex-col overflow-auto px-6 py-4">
				<Body state={state} busy={busy} onView={view} onRelease={askRelease} />
			</main>
			<NewSessionDialog
				platform={asking}
				os={state.kind === "ready" ? state.os : "macos"}
				onClose={() => setAsking(null)}
				onStart={(platform, place) => void start(platform, place)}
			/>
			<AlertDialog open={confirm !== null} onOpenChange={(open) => (open ? undefined : setConfirm(null))}>
				<AlertDialogPopup>
					<AlertDialogHeader>
						<AlertDialogTitle>Release {confirm?.device}?</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm?.owner} holds this lease, not this app. Releasing it can break whatever is using the device.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogClose render={<Button variant="ghost" />}>Cancel</AlertDialogClose>
						<Button
							variant="destructive"
							onClick={() => {
								const target = confirm;
								setConfirm(null);
								if (target) void release(target);
							}}
						>
							Release
						</Button>
					</AlertDialogFooter>
				</AlertDialogPopup>
			</AlertDialog>
		</div>
	);
}
