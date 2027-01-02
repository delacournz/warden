import { ANYWHERE, DRIVE, LEASE_FLOW, PARALLEL } from "./landing.data";

/**
 * The landing's explainers as pure scripts: a state, and a list of beats that each wait, then change it. A player
 * (`components/landing/explainer.tsx`) plays the beats on a timer; the still frame (server render, reduced motion, the
 * tests) is every beat applied at once. Nothing here touches the DOM, so the tests can read the last frame.
 */

/** One step: wait `wait` ms, then apply. `pulse` names a wire to send a dot along once applied. */
export type Beat<S> = { wait: number; apply: (state: S) => S; pulse?: string };

/** Every beat applied in order: the frame the explainer rests on. */
export function stillFrame<S>(initial: S, beats: readonly Beat<S>[]): S {
	return beats.reduce((state, beat) => beat.apply(state), initial);
}

const TYPE_MS = 16;

/** One beat per character, so a command types out. */
function typed<S>(text: string, set: (state: S, partial: string) => S): Beat<S>[] {
	return [...text].map((_, i) => ({ wait: TYPE_MS, apply: (state: S) => set(state, text.slice(0, i + 1)) }));
}

export type FlowChip = { command: string; result: string; state: "idle" | "on" | "queued" };
export type FlowRow = {
	id: string;
	agent: string;
	worktree: string;
	state: "leased" | "queued" | "released";
	host: boolean;
};
export type FlowDevice = {
	id: string;
	name: string;
	machine: "local" | "host";
	state: "free" | "booting" | "leased" | "drive";
	/** Index of the agent holding it. */
	holder: number | null;
};
export type FlowState = {
	chips: FlowChip[];
	rows: FlowRow[];
	devices: FlowDevice[];
	tx: { text: string; hot: boolean };
	/** Which agent's chip is wired to which device. */
	links: { agent: number; device: string }[];
	/** Step of the first agent's taps on its phone, -1 before it drives. */
	tap: number;
};

const IDLE_TX = "one claim at a time";

function flowInitial(): FlowState {
	return {
		chips: LEASE_FLOW.agents.map(() => ({ command: "", result: "", state: "idle" })),
		rows: [],
		devices: [
			...LEASE_FLOW.local.devices.map((name, i) => ({
				id: `d${i}`,
				name,
				machine: "local" as const,
				state: "free" as const,
				holder: null,
			})),
			...LEASE_FLOW.host.devices.map((name, i) => ({
				id: `h${i}`,
				name,
				machine: "host" as const,
				state: "free" as const,
				holder: null,
			})),
		],
		tx: { text: IDLE_TX, hot: false },
		links: [],
		tap: -1,
	};
}

const setChip = (state: FlowState, i: number, chip: Partial<FlowChip>): FlowState => ({
	...state,
	chips: state.chips.map((c, k) => (k === i ? { ...c, ...chip } : c)),
});

const setDevice = (state: FlowState, id: string, device: Partial<FlowDevice>): FlowState => ({
	...state,
	devices: state.devices.map((d) => (d.id === id ? { ...d, ...device } : d)),
});

/** Agent `i` is leased device `id`: its chip lights, a row lands in the db, a wire joins them. */
function lease(state: FlowState, i: number, id: string, host: boolean): FlowState {
	const agent = LEASE_FLOW.agents[i];
	const device = state.devices.find((d) => d.id === id);
	if (!agent || !device) return state;
	const chipped = setChip(state, i, { state: "on", result: `leased ${device.name}${host ? " · ssh" : ""}` });
	const held = setDevice(chipped, id, { state: i === 0 ? "drive" : "leased", holder: i });
	return {
		...held,
		rows: [
			{ id: host ? "H-1" : `L-${i + 1}`, agent: agent.agent, worktree: agent.worktree, state: "leased", host },
			...held.rows.filter((r) => !(r.state === "queued" && r.agent === agent.agent && r.worktree === agent.worktree)),
		],
		links: [...held.links, { agent: i, device: id }],
	};
}

/**
 * Three claims, one at a time through `BEGIN IMMEDIATE`, each with `--max 2`. On one Mac the last queues,
 * Codex releases with `warden ui close --release`, and the queued claim takes the freed simulator. With a host, the
 * last claims there over ssh with `--host`.
 */
export function flowScript(hosted: boolean): Beat<FlowState>[] {
	const beats: Beat<FlowState>[] = [];
	const last = LEASE_FLOW.agents.length - 1;
	const slots = LEASE_FLOW.local.devices.length;
	LEASE_FLOW.agents.forEach((agent, i) => {
		const toHost = i === last && hosted;
		const command = toHost ? LEASE_FLOW.hostCommand : agent.command;
		beats.push({ wait: i === 0 ? 300 : 500, apply: (s) => s });
		beats.push(...typed<FlowState>(command, (s, partial) => setChip(s, i, { command: partial })));
		beats.push({ wait: 0, apply: (s) => setChip(s, i, { state: "on" }), pulse: `in-${i}` });
		beats.push({ wait: 600, apply: (s) => ({ ...s, tx: { text: `BEGIN IMMEDIATE · ${agent.agent}`, hot: true } }) });
		if (i < slots || toHost) {
			const id = toHost ? "h0" : `d${i}`;
			beats.push({
				wait: 0,
				apply: (s) => setChip(setDevice(s, id, { state: "booting" }), i, { result: "booting…" }),
			});
			beats.push({ wait: 700, apply: (s) => lease(s, i, id, toHost), pulse: `out-${i}` });
		} else {
			beats.push({
				wait: 0,
				apply: (s) => ({
					...setChip(s, i, { state: "queued", result: "queued · both are leased" }),
					rows: [{ id: "—", agent: agent.agent, worktree: agent.worktree, state: "queued", host: false }, ...s.rows],
				}),
			});
		}
		beats.push({ wait: 350, apply: (s) => ({ ...s, tx: { text: "COMMIT", hot: false } }) });
	});
	for (let k = 0; k < 3; k++) beats.push({ wait: 500, apply: (s) => ({ ...s, tap: k }) });
	if (!hosted) {
		const codex = 1;
		beats.push({ wait: 800, apply: (s) => s });
		beats.push(...typed<FlowState>(LEASE_FLOW.releaseCommand, (s, partial) => setChip(s, codex, { command: partial })));
		beats.push({
			wait: 0,
			apply: (s) => ({
				...setDevice(setChip(s, codex, { state: "idle", result: "released" }), "d1", { state: "free", holder: null }),
				rows: s.rows.map((r) => (r.id === "L-2" ? { ...r, state: "released" } : r)),
				links: s.links.filter((l) => l.agent !== codex),
			}),
		});
		const next = LEASE_FLOW.agents[last]?.agent ?? "";
		beats.push({ wait: 900, apply: (s) => ({ ...s, tx: { text: `BEGIN IMMEDIATE · ${next}`, hot: true } }) });
		beats.push({ wait: 0, apply: (s) => setDevice(s, "d1", { state: "booting" }) });
		beats.push({ wait: 500, apply: (s) => lease(s, last, "d1", false), pulse: `out-${last}` });
		beats.push({ wait: 300, apply: (s) => ({ ...s, tx: { text: "COMMIT", hot: false } }) });
	}
	return beats;
}

export const flowStart = flowInitial;

export function flowFinal(hosted: boolean): FlowState {
	return stillFrame(flowInitial(), flowScript(hosted));
}

export type DriveLine = { kind: "comment" | "prompt" | "output"; text: string };
export type DriveState = {
	lines: DriveLine[];
	refs: boolean;
	field: string;
	highlight: "field" | "button" | null;
	todos: string[];
};

const DRIVE_LINES: readonly DriveLine[] = DRIVE.sample.split("\n").map((text) => ({
	kind: text.startsWith("#") ? "comment" : text.startsWith("$") ? "prompt" : "output",
	text,
}));

export function driveStart(): DriveState {
	return { lines: [], refs: false, field: DRIVE.phone.field, highlight: null, todos: [DRIVE.phone.first] };
}

/** The sample types out line by line; the phone answers each command it can see. */
export function driveScript(): Beat<DriveState>[] {
	const beats: Beat<DriveState>[] = [];
	for (const line of DRIVE_LINES) {
		beats.push({
			wait: line.kind === "output" ? 250 : 650,
			apply: (s) => {
				const next = { ...s, lines: [...s.lines, line] };
				if (line.text.includes("snapshot")) return { ...next, refs: true };
				if (line.text.includes(" fill ")) return { ...next, highlight: "field", field: DRIVE.phone.added };
				if (line.text.includes(" press ")) return { ...next, highlight: "button" };
				return next;
			},
		});
		if (line.text.includes(" press ")) {
			beats.push({
				wait: 400,
				apply: (s) => ({ ...s, highlight: null, field: DRIVE.phone.field, todos: [...s.todos, DRIVE.phone.added] }),
			});
		}
	}
	return beats;
}

export function driveFinal(): DriveState {
	return stillFrame(driveStart(), driveScript());
}

export type HostState = { lines: string[]; viewer: string[]; running: boolean; active: number };

export function hostStart(): HostState {
	return { lines: [], viewer: [ANYWHERE.waiting], running: false, active: 0 };
}

/** The laptop types its four commands; the studio box shows the device once the claim lands, then the viewer. */
export function hostScript(): Beat<HostState>[] {
	const beats: Beat<HostState>[] = ANYWHERE.lines.map((line, i) => ({
		wait: 900,
		apply: (s: HostState): HostState => {
			const lines = [...s.lines, line];
			if (i === 2) return { ...s, lines, running: true };
			if (i === 3) return { ...s, lines, viewer: ANYWHERE.viewer.slice(0, 1) };
			if (i === 4) return { ...s, lines, viewer: [...ANYWHERE.viewer] };
			return { ...s, lines };
		},
	}));
	for (let k = 1; k <= 6; k++) beats.push({ wait: 500, apply: (s) => ({ ...s, active: k % 5 }) });
	beats.push({ wait: 0, apply: (s) => ({ ...s, running: false, active: 0 }) });
	return beats;
}

export function hostFinal(): HostState {
	return stillFrame(hostStart(), hostScript());
}

export type RaceFrame = { lanes: number[]; serial: number; parallelClock: string; serialClock: string };

const clock = (seconds: number): string => {
	const s = Math.floor(seconds);
	return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

/**
 * The race `seconds` into the measured runs: specs dealt round-robin across the parallel lanes as the five-device run
 * finishes them, one by one down the serial lane. Each clock stops at its run's measured time.
 */
export function raceAt(seconds: number): RaceFrame {
	const { specs, devices, parallelSeconds, serialSeconds } = PARALLEL.run;
	const done = Math.min(specs, Math.floor((seconds / parallelSeconds) * specs));
	return {
		lanes: Array.from({ length: devices }, (_, lane) => Math.floor((done + devices - 1 - lane) / devices)),
		serial: Math.min(specs, Math.floor((seconds / serialSeconds) * specs)),
		parallelClock: clock(Math.min(seconds, parallelSeconds)),
		serialClock: clock(Math.min(seconds, serialSeconds)),
	};
}
