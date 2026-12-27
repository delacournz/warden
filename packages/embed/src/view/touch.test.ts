import { expect, test } from "bun:test";
import type { InputFrame } from "../input-frame";
import { createTouch, type Placement, placementOf, type Shown } from "./touch";

/** A 390x844 device whose picture fills a 195x422 box, with 100 px of letterbox on each side. */
const portrait: Placement = {
	box: { left: 0, top: 0, width: 395, height: 422 },
	picture: { width: 591, height: 1280 },
	device: { width: 390, height: 844 },
	orientation: "portrait",
};

function setup(place: Placement | undefined) {
	const sent: InputFrame[] = [];
	let now = 0;
	const touch = createTouch({ place: () => place, send: (frame) => sent.push(frame), now: () => now });
	return { sent, touch, tick: (ms: number) => (now += ms) };
}

const points = (sent: InputFrame[]) =>
	sent.flatMap((f) => (f.type === "touch" ? [`${f.phase} ${f.x},${f.y}${f.gesture ? ` ${f.gesture}` : ""}`] : []));

test("a click is a tap at the device point under it, letterbox taken off", () => {
	const { sent, touch, tick } = setup(portrait);
	expect(touch.down(1, 197.5, 211)).toBe(true);
	tick(50);
	touch.up(1, 197.5, 211);
	expect(points(sent)).toEqual(["down 195,422", "move 195,422", "up 195,422 tap"]);
});

test("a press beside the picture is not a touch", () => {
	const { sent, touch } = setup(portrait);
	expect(touch.down(1, 20, 211)).toBe(false);
	touch.up(1, 20, 211);
	expect(sent).toEqual([]);
});

test("a drag that leaves the picture ends on its edge", () => {
	const { sent, touch, tick } = setup(portrait);
	touch.down(1, 197.5, 211);
	tick(20);
	touch.move(1, 197.5, 900);
	tick(20);
	touch.up(1, 197.5, 900);
	expect(points(sent)).toEqual(["down 195,422", "move 195,843", "move 195,843", "up 195,843 drag"]);
});

test("turned to landscape, the point is the portrait one the device expects", () => {
	const { sent, touch } = setup({
		...portrait,
		box: { left: 0, top: 0, width: 1280, height: 591 },
		orientation: "landscape",
	});
	touch.down(1, 0, 0);
	expect(points(sent)).toEqual(["down 389,0"]);
});

test("a second pointer is ignored while the first is down", () => {
	const { sent, touch } = setup(portrait);
	touch.down(1, 197.5, 211);
	expect(touch.down(2, 197.5, 100)).toBe(false);
	touch.up(2, 197.5, 100);
	expect(points(sent)).toEqual(["down 195,422"]);
});

test("a pointer the system took away lifts the finger where it last was", () => {
	const { sent, touch, tick } = setup(portrait);
	touch.down(1, 197.5, 211);
	tick(20);
	touch.move(1, 197.5, 100);
	touch.cancel(1);
	expect(points(sent).at(-1)).toBe("up 195,200 drag");
});

test("without a picture there is nothing to touch", () => {
	const { sent, touch } = setup(undefined);
	expect(touch.down(1, 10, 10)).toBe(false);
	expect(sent).toEqual([]);
});

/** A turned 400x800 phone filling an 800x400 box, pressed a quarter in from the left and near the top. */
function turnedPress(shown: Partial<Shown>): string[] {
	const place = placementOf({
		box: { left: 0, top: 0, width: 800, height: 400 },
		picture: { width: 400, height: 800 },
		device: { width: 400, height: 800 },
		platform: "ios",
		turned: true,
		...shown,
	});
	const { sent, touch } = setup(place);
	touch.down(1, 200, 40);
	return points(sent);
}

test("an iPhone app that turned with the phone gets the point as it draws itself", () => {
	expect(turnedPress({ drawn: "landscape" })).toEqual(["down 200,40"]);
});

test("a portrait-only app on a turned iPhone gets the upright point", () => {
	expect(turnedPress({ drawn: "portrait" })).toEqual(["down 360,200"]);
	expect(turnedPress({})).toEqual(["down 360,200"]);
});

test("a turned Android phone always gets the upright point", () => {
	expect(turnedPress({ platform: "android", drawn: "landscape" })).toEqual(["down 360,200"]);
});

test("a still that came sideways means the same as a picture the page turned", () => {
	const sideways = { picture: { width: 800, height: 400 }, turned: false };
	expect(turnedPress(sideways)).toEqual(["down 200,40"]);
	expect(turnedPress({ ...sideways, platform: "android" })).toEqual(["down 360,200"]);
});
