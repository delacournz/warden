import type { InputFrame } from "./input-frame";
import type { MultiTouchActions, TouchActions } from "./touch-session";

/** Touch session actions as the input frames `warden stream` takes. */
export function createFrameActions(send: (frame: InputFrame) => void): TouchActions & MultiTouchActions {
	return {
		touchDown: ({ x, y }) => send({ type: "touch", phase: "down", x, y }),
		touchMove: ({ x, y }) => send({ type: "touch", phase: "move", x, y }),
		touchUp: ({ x, y, durationMs, gesture }) => send({ type: "touch", phase: "up", x, y, durationMs, gesture }),
		multiTouchDown: ({ touches }) => send({ type: "multiTouch", phase: "down", touches }),
		multiTouchMove: ({ touches }) => send({ type: "multiTouch", phase: "move", touches }),
		multiTouchUp: ({ touches, gesture }) => send({ type: "multiTouch", phase: "up", touches, gesture }),
	};
}
