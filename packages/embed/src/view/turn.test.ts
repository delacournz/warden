import { expect, test } from "bun:test";
import { createTurn } from "./turn";

const started = () => {
	const turn = createTurn();
	turn.restart();
	return turn;
};

test("a stream that starts on a turned phone is shown turned", () => {
	const turn = started();
	turn.read("landscape");
	expect(turn.orientation).toBe("landscape");
});

test("a phone that turns while the view is open turns the view, and back", () => {
	const turn = started();
	turn.read("portrait");
	turn.read("landscape");
	expect(turn).toMatchObject({ orientation: "landscape", drawn: "landscape" });
	turn.read("portrait");
	expect(turn).toMatchObject({ orientation: "portrait", drawn: "portrait" });
});

test("a portrait-only app stays on the phone the user turned", () => {
	const turn = started();
	turn.read("portrait");
	expect(turn.press()).toBe("landscape");
	turn.read("portrait");
	turn.read("portrait");
	expect(turn).toMatchObject({ orientation: "landscape", drawn: "portrait" });
});

test("Rotate pressed before the first answer wins over it", () => {
	const turn = started();
	turn.press();
	turn.press();
	turn.read("landscape");
	expect(turn.orientation).toBe("portrait");
});

test("an answer from before Rotate was pressed does not turn the view back", () => {
	const turn = started();
	turn.read("landscape");
	expect(turn.press()).toBe("portrait");
	turn.read("landscape");
	expect(turn.orientation).toBe("portrait");
	turn.read("portrait");
	expect(turn.orientation).toBe("portrait");
});
