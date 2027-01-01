import { expect, test } from "bun:test";
import type { FramesPost } from "../../live-protocol";
import { createFramePoster } from "./frame-poster";

function setup() {
	let now = 0;
	const timers: { at: number; run: () => void }[] = [];
	const posts: (FramesPost & { at: number })[] = [];
	const keys: string[] = [];
	const poster = createFramePoster({
		post: (post) => posts.push({ ...post, at: now }),
		needKey: (viewId) => keys.push(viewId),
		now: () => now,
		setTimer: (run, ms) => timers.push({ at: now + ms, run }),
	});
	const until = (end: number) => {
		for (;;) {
			timers.sort((a, b) => a.at - b.at);
			const next = timers[0];
			if (!next || next.at > end) break;
			timers.shift();
			now = next.at;
			next.run();
		}
		now = end;
	};
	return { poster, posts, keys, until };
}

const unit = (seq: number, chars = 10, key = false) => ({ seq, key, ptsUs: seq, data: "x".repeat(chars) });
const seqs = (posts: FramesPost[]) => posts.flatMap((post) => post.units.map(({ seq }) => seq));

test("the first unit after a pause goes at once, the ones after it together", () => {
	const { poster, posts, until } = setup();
	poster.unit("a", unit(1));
	expect(posts).toHaveLength(1);
	for (const seq of [2, 3, 4]) poster.unit("a", unit(seq));
	expect(posts).toHaveLength(1);
	until(60);
	expect(posts[1]?.units.map(({ seq }) => seq)).toEqual([2, 3, 4]);
});

test("three 60 fps streams together stay under 17 posts a second, each in order and complete", () => {
	const { poster, posts, until } = setup();
	for (let frame = 0; frame < 600; frame++) {
		until((frame * 1000) / 60);
		for (const view of ["a", "b", "c"]) poster.unit(view, unit(frame + 1));
	}
	until(10_300);
	expect(posts.filter(({ at }) => at < 10_000).length).toBeLessThanOrEqual(170);
	for (const view of ["a", "b", "c"]) {
		expect(seqs(posts.filter(({ viewId }) => viewId === view))).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
	}
});

test("no post is over the size limit, and a unit too big for one comes in parts", () => {
	const { poster, posts, until } = setup();
	poster.unit("a", unit(1, 450_000, true));
	poster.unit("a", unit(2, 150_000));
	poster.unit("a", unit(3, 150_000));
	until(1_000);
	const parts = posts.flatMap(({ units }) => units);
	expect(parts.map(({ seq, part, of }) => [seq, part, of])).toEqual([
		[1, 0, 3],
		[1, 1, 3],
		[1, 2, 3],
		[2, undefined, undefined],
		[3, undefined, undefined],
	]);
	for (const { units } of posts) {
		expect(units.reduce((sum, { data }) => sum + data.length, 0)).toBeLessThanOrEqual(200_000);
	}
});

test("a view too far behind drops to the next keyframe and asks for one, never a single delta", () => {
	const { poster, posts, keys, until } = setup();
	poster.unit("a", unit(1, 10, true));
	for (let seq = 2; seq <= 12; seq++) poster.unit("a", unit(seq, 150_000));
	expect(keys).toEqual(["a"]);
	poster.unit("a", unit(13));
	poster.unit("a", unit(14, 10, true));
	poster.unit("a", unit(15));
	until(1_000);
	expect(seqs(posts)).toEqual([1, 14, 15]);
});

test("a remark goes without a picture, once; a dropped view posts nothing more", () => {
	const { poster, posts, until } = setup();
	poster.remark("a", { drawn: "landscape" });
	expect(posts).toEqual([{ viewId: "a", units: [], drawn: "landscape", at: 0 }]);
	poster.unit("a", unit(1));
	until(60);
	expect(posts[1]?.drawn).toBeUndefined();
	poster.unit("a", unit(2));
	poster.drop("a");
	until(1_000);
	expect(seqs(posts)).toEqual([1]);
});
