---
name: demo-video
description: Make a short product demo video of warden (or the example app) driven on a real simulator, with a typing terminal beside the phone. Use when asked for a demo video, a feature clip for the docs or X, a re-record after a UI change, or to add/edit a `*.demo.ts` definition. Covers the definition format, `bun run demo`, the record -> contact sheet -> render loop, honesty rules, X export specs and docs embedding.
---

# demo-video

`bun run demo <feature>/<clip>` records a take on a leased iOS simulator, then renders 1920x1080: title left, a terminal typing each real `warden` command, the phone right. Definitions: `apps/example/demos/<feature>/<clip>.demo.ts` (copy `biometrics/faceid.demo.ts`; fields are typed in `scripts/demo/demo.types.ts`). Assets: `apps/docs/public/demos/<feature>/<clip>.{mp4,jpg}`. Prereqs: `brew install ffmpeg uv`, Xcode, `bun install` (fonts). Internal: no changeset.

## When

- A feature whose effect is visible in seconds. Not for logs, perf numbers or tables.
- After a UI or behaviour change: re-record, never edit the mp4.
- One story per clip, 10-25 s, 3-6 captioned steps.

## Loop

```bash
bun run demo <feature>/<clip> --record-only           # claim, record, release
bun run demo <feature>/<clip> --render-only --sheet   # mp4 + jpg + <work>/sheet.jpg
```

Work dir `$TMPDIR/warden-demo/<feature>/<clip>` (not committed; a failed take leaves `failure-snapshot.txt`).

1. Record.
2. Read `sheet.jpg` (1 tile/s, pts burned in). Each output line must land when the phone visibly reacts; no unrelated alert, keyboard, red box or wrong status bar; last frame shows the end state.
3. Closer look: `ffmpeg -ss 7 -i take.mp4 -frames:v 1 f.png`, then Read it.
4. Fix timing/steps in the definition and `--render-only`; re-record only if the take itself was wrong. One record per round of fixes.
5. Commit mp4 + jpg.

## Honesty

- Every printed command ran against the real app. `shown` may only trim flags (e.g. `--timeout`), never change meaning.
- Output text is what the phone did, not what the command printed. A press with no visible effect is not captioned: `hidden: true`, or lengthen the previous `pauseAfterMs`.
- Permission alerts only appear on a fresh install and the claim reuses a warm build: caption one only if the take shows it.
- No app-side bypass or mocked prompt; the title's claim must be true on the take. Real simulator, never composite fake frames.
- `maskSecrets` covers printed lines only: check the phone for tokens, emails, device names.
- Reel captions (`facts`) come from the take (TUI rows, `dev.json`); re-read them after every re-record, they change.

## X export

1920x1080, H.264 High, yuv420p, 30 fps, faststart, no audio, <= 2:20, <= 2 MB. Check:

```bash
ffprobe -v error -show_entries stream=codec_name,profile,width,height,r_frame_rate -show_entries format=duration,size <clip>.mp4
```

## Docs embed

`<DemoClip src="/demos/<feature>/<clip>" label="..." />` (src without extension; label matches the caption); add a sentence naming the commands. A raw `<video>` fails `apps/docs/src/lib/source.test.ts`. Reels use `<DemoReel>` (`src`, `command`, `facts`, `label`).

## Other pipelines

Same honesty rules; fields in `scripts/demo/demo.types.ts`, recipes in each script's header.

- `bun run demo:dev dev/hero`: the real `warden dev` dashboard in a PTY beside its sim. Pass a distinct `WARDEN_SESSION_ID` to the dev child (done in `dev-take.ts`): otherwise `warden dev` adopts a lease held by the caller's session and the take can drive another agent's simulator. The first take on a fingerprint is a local build (minutes): record once to warm the cache, then re-record. After a take `git diff apps/example/src` must be empty (the edit is reverted in `finally`).
- `bun run demo:batch e2e/parallel`, `demo:lanes dev/worktrees`, `demo:dev golden/clone|debug/failure`: terminal-heavy clips. One at a time; release by label after each. `--record` only captures devices present at start, so ask for no more sims than are booted (max 2 here). `debug/failure` writes a throwaway spec `apps/example/e2e/debug-demo.e2e.ts` removed by a trap: check `git status` after a killed take.
