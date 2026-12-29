import type { InputFrame } from "@delacour/warden-embed/input-frame";
import { z } from "zod";
import { LIVE, type LiveHold, type LiveOpenResult } from "../../live-protocol";
import type { JsonValue, OrcaWorker, PanelRequest } from "../../orca-api";
import type { Offers } from "./offers";
import type { Asker, LiveViews } from "./views";

const viewId = z.string().min(1).max(64);
const openInput = z.object({ workspaceId: z.string(), leaseId: z.string(), viewId });
const takeInput = z.object({ workspaceId: z.string(), leaseId: z.string() });
const holdInput = z.object({ viewId });
const askInput = z.object({ viewId, what: z.enum(["keyframe", "shape"]) });
/** warden checks every frame against the device and answers for the ones it refuses. */
const isFrame = (value: unknown): value is InputFrame =>
	typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";
const framesInput = z.object({ viewId, frames: z.array(z.custom<InputFrame>(isFrame)).max(500) });

const BAD_OPEN: LiveOpenResult = {
	success: false,
	error: { code: "failed", message: "The panel sent a request this version cannot read. Reload the panel." },
};

const askerOf = ({ panel, signal }: PanelRequest): Asker => ({ panel: panel.id, signal });

/** Answers the live view's requests; one that cannot be read does nothing. */
export function handleLive(panels: OrcaWorker["panels"], views: LiveViews, offers: Offers): void {
	const on = <T, R>(name: string, schema: z.ZodType<T>, bad: R, run: (input: T, asker: Asker) => R | Promise<R>) =>
		panels.handle(name, (input: JsonValue | undefined, request) => {
			const parsed = schema.safeParse(input);
			return parsed.success ? run(parsed.data, askerOf(request)) : bad;
		});
	on<z.infer<typeof openInput>, LiveOpenResult>(LIVE.open, openInput, BAD_OPEN, views.open);
	on<z.infer<typeof takeInput>, boolean>(LIVE.take, takeInput, false, offers.take);
	on<z.infer<typeof holdInput>, LiveHold>(LIVE.hold, holdInput, { kind: "closed" }, (input, asker) =>
		views.hold(input.viewId, asker)
	);
	on(LIVE.input, framesInput, null, (input, asker) => {
		views.input(input.viewId, input.frames, asker);
		return null;
	});
	on(LIVE.ask, askInput, null, (input, asker) => {
		views.ask(input, asker);
		return null;
	});
	on(LIVE.close, holdInput, null, (input, asker) => {
		views.close(input.viewId, asker);
		return null;
	});
}
