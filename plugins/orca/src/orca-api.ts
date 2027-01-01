/**
 * The parts of Orca's plugin API this plugin uses, written out by hand: Orca's own typings are generated into a
 * git-ignored folder, so a type check must not need them. Host API 1.10.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Disposable = { dispose(): void };

export type WorkspaceContext = { workspaceId?: string; branch: string; displayName: string } | null;
export type OrcaWorkspace = { id: string; name: string; path: string; hostId: string | null };
export type OrcaAgent = { sessionId?: string | null };

type HostMethods = {
	"workspace.readContext": { params: Record<string, never>; result: WorkspaceContext };
	"workspace.list": { params: Record<string, never>; result: { workspaces: OrcaWorkspace[]; truncated: boolean } };
	"agents.list": { params: { workspaceId?: string }; result: { agents: OrcaAgent[] } };
	"statusBar.update": {
		params: { id: string; text?: string; tooltip?: string; visible?: boolean };
		result: { ok: true };
	};
};

type HostCall = <K extends keyof HostMethods>(
	method: K,
	params: HostMethods[K]["params"]
) => Promise<HostMethods[K]["result"]>;

type OrcaEvents = { "workspace.changed": { context: WorkspaceContext } };
type OnEvent = <E extends keyof OrcaEvents>(event: E, handler: (payload: OrcaEvents[E]) => void) => Disposable;

/** Which page asks. `signal` aborts when it closes or the request times out. */
export type PanelRequest = { panel: { id: string }; signal: AbortSignal };

/** What `activate(orca)` receives. */
export type OrcaWorker = {
	host: { call: HostCall };
	events: { on: OnEvent };
	panels: {
		handle(name: string, handler: (input: JsonValue | undefined, context: PanelRequest) => unknown): Disposable;
		/** To every open page of this plugin, or to one. */
		post(event: string, payload?: JsonValue, options?: { panel?: string }): void;
	};
	storage: { get(key: string): Promise<JsonValue | null>; set(key: string, value: JsonValue): Promise<void> };
	settings: {
		get(): Promise<Record<string, JsonValue>>;
		onDidChange(listener: (change: { key: string }) => void): Disposable;
	};
	log(message: string): void;
};

/** `window.orca` in the panel's frame. */
export type OrcaFrame = {
	on: OnEvent;
	plugin: {
		request(name: string, input?: JsonValue, options?: { timeoutMs?: number }): Promise<unknown>;
		on(event: string, handler: (payload: JsonValue) => void): Disposable;
	};
};
