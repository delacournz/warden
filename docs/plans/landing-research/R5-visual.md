# R5-visual: e2e.com (screenshot read)

Lens: impeccable Assessment A, Cognitive Load, Heuristics Scoring Guide. Persuade mode (landing page). Evidence: 12 desktop slices (1440x900) and 8 mobile slices (390x844), all read. No detector, no browsing. Brand described in words only; no values or assets lifted.

## Desktop (1440) — slice-by-slice walk

Page frame: thin top bar (wordmark left in a pixel/scanline face; bracketed mono nav "[ docs ] [ resources ] [ community ] [ enterprise ]" centred; Discord icon button and "star on github 15.2k" outlined button right). Bar is sticky on every slice. A cookie card (reject outline, accept filled blue) is pinned bottom-left on every slice and covers content.

- 00 Hero. Black field. Green mono eyebrow ("//open source · built for agents"). Two-line headline, lowercase, very large, tight-tracked, second line right-aligned (staggered). Install pill "$ npx e2e init" (white pill, blue copy square) right-aligned under it. Lower half: a big blue horizontal-scanline "skyline" (stepped blocks of thin lines) filling the width. Eye path: eyebrow, headline L1, headline L2 (jumps right), install pill, then drops to the scanline art. Density: very low. Install command is visible in the first viewport. No code, no screenshot, no logo row.
- 01 Manifesto. Gray-to-white scroll-reveal paragraph ("building software got fast. verification did not. e2e verifies each change as you build it..."), staggered left/right lines, caught mid-reveal (dim). A small blue scanline glyph (a pixel "e"-like figure) floats right. Density: minimal; mostly black space.
- 02-04 "//why e2e". Headline "you choose every possible layer" left, muted two-line sub right (baseline-aligned). Under it a full-width vertical-tick rule that fills blue to green as you scroll (progress device). Then four columns separated by hairline rules: "[001] open source / [002] any platform / [003] agentic + deterministic / [004] model agnostic", each a short heading plus two-line gray body. Items light up one by one (reveal state visible in 03). Exactly 4 items, chunked. No icons. Density: low.
- 05-06 "it works with workflows you already have". Centred headline plus two-line sub. Below, a fake IDE window (explorer tree, three file tabs, breadcrumb, minimap, terminal tabs "next dev - node" / "my-app - zsh", status bar "main · local / typescript") against a loud blue scanline backdrop. Code types in line by line (slice 05 shows line 6 then a fading line 7; slice 06 complete). Full snippet: describe/test with app, agent, screen; mix of `agent.act('add two items...')` lines (highlighted green-tinted rows) and `expect(screen.getByRole...)` lines. Syntax colours: warm orange keywords, purple methods, green strings, blue describe. The window spans almost the full width (~1150px) and takes about 1.5 viewports; terminal pane below the code is empty.
- 07 Close of IDE (status bar), then centred outlined "find your first example ↗" (the only secondary CTA in this zone). Then a hard cut to a saturated royal-blue band.
- 07-09 "//community" band (blue field). "used every day. built in the open." headline left; install pill plus "star on github 15.2k" outlined button right (the install CTA repeats). Huge scanline-lettered number ("6,127,130" style, drawn as horizontal-striped digits) captioned "npm downloads last month" with "last month" in green; beneath it a growth bar chart of ~25 bars (striped fill, last bar green, labels "a month ago" / "now"). Then three stat columns under hairlines: "11.3M npm downloads since first release / 15k github stars / 138 external contributors", numbers in the same striped glyphs (thin; low contrast on blue). Then the scanline skyline art returns, inverting from blue to black.
- 09-10 Testimonials. Masonry of dark cards (3 columns, offset heights): real names/handles with photos (Expo account, Guillermo Rauch, Jean-Michel Lemieux; more clipped), quote in large sans, avatar row below. Truncated with a bottom fade and "see more" outlined button. Brand-name recognition is the proof device.
- 10-11 "//for enterprise" (centred headline "open source, adopt it for years"). Then two side-by-side panels styled as app windows: left "your-repo" file tree (tests/*.e2e.ts) with status bar "e2e · open source"; right "your infrastructure" table (resource / where it runs / owner: cloud, ci, model, api key, data, all "you"). Captions beneath: "nothing locks you in", "bring your own everything". This is a comparison-like block, but of ownership, not versus tools.
- Not seen (truncated after slice 11 of a ~16k page): the rest of enterprise, any "how e2e differs" block, docs index, footer, pricing.

Overall eye path: headline, install, art, manifesto, 4-up, code window, stats, testimonials, ownership panels. Pacing alternates big empty black beats with dense windows; peak is the animated IDE window and the blue stats band.

## Mobile (390)

- Reflow: clean. Nav collapses to Discord icon, github "15.2k" icon button, hamburger. Headline stacks to four lines and keeps the staggered right alignment. Install pill fits and stays above the fold. 4-up collapses to a single column with numbered labels. Stats stack with hairlines. Testimonial cards single column.
- Hero above the fold: yes. Eyebrow, headline, install command, and the top of the scanline art all land within 844px, but the cookie card covers the bottom ~110px and the art.
- Breakage: (1) code window is cropped, not reflowed: filename tab row and import/describe lines cut off at the right edge ("@e2e-dev/" and "test car..."), no horizontal scroll cue; the file explorer is dropped. The key proof (the agent.act mix) is hard to read at this width. (2) Large empty black voids between sections (slice 01 is almost entirely empty; slices 02-03 half empty). (3) Install pill in the community band is clipped under the cookie card, and the huge striped number is cut at the top in slice 05. (4) Dim-then-reveal text caught mid-fade is low contrast in stills.
- Tap targets: nav icon buttons about 32-34px tall (under the 44px guideline); cookie buttons about 30px; "see more" and "find your first example" about 46px, fine; install copy square about 40px.
- Legibility: body gray on black is lowish contrast; striped display numerals on blue are decorative-thin and weak at small size; green mono eyebrows tiny (~12px) but readable.

## Brand read

- Palette feel: near-black ground, one electric royal blue as the only chroma, a mint green as the "live/active" accent (eyebrows, indices, progress end, "now" bar). White for headlines; mid-gray for body. Mostly dark with one saturated blue slab for contrast. Disciplined, two-hue.
- Type voices: three. (1) tight, lowercase, geometric grotesk at display scale for headlines; (2) monospace for eyebrows, nav, indices, buttons, code; (3) a custom horizontal-scanline "raster" face for the wordmark and big numerals. Everything lowercase.
- Headline accent treatment: no coloured word. Accent comes from position (staggered L/R alignment of lines), scroll-driven brightness reveal (gray to white), and the mono green "//eyebrow" above each H2. Eyebrows use a code-comment idiom ("//why e2e").
- Grid: left-aligned to a roughly 60px margin and a 1320px wide content area; 4-column hairline-divided row; asymmetric headline-left / sub-right pairs; centred only in the IDE and enterprise zones.
- Density: low overall, generous black space; high only inside the IDE window and testimonials.
- Imagery: no photography except testimonial avatars. Raster scanline motif (skyline blocks, glyphs, bars, tick rule) is the single illustration system. Product UI shown as a stylised fake IDE, not a real screenshot of a test run or device.
- Specificity verdict: strongly specific. The scanline/raster language (a "scan" metaphor for verification) plus code-comment eyebrows and a real-looking repo tree could not be reused by an unrelated product. The words are generic-ish ("every possible layer") but the visual system is ownable. Detector-free judgment.

Heuristics (Persuade; 7 and 10 n/a): 1 status 3 (scroll progress, typing, "now" bar), 2 real-world match 3, 3 control 2 (cookie card pinned over content, no way to dismiss besides choice), 4 consistency 4, 5 error prevention 3, 6 recognition 3, 8 minimalism 3, 9 recovery 2. 23/32 renormalised about 28.8/40 (Good). Cognitive load checklist: failures on single focus (cookie card plus install CTA repeated) and progressive disclosure partial; about 1-2 failures, low load.

## First 10 seconds

From the first desktop viewport alone: it is "e2e", open source, "built for agents", a "verification layer for the agentic coding era", and you install it with `npx e2e init`. 15.2k stars is visible in the nav. What a mobile dev would NOT learn: that it tests mobile apps, that it uses an AI agent vs scripted locators, what a test looks like, or what it outputs. The word "mobile" and any phone/simulator appear nowhere in the hero; "web, iOS, Android" only arrives in the 4-up at about 2 viewports down. Hero is a mood and a command, not an explanation; the code sample is 5 viewports down.

## Patterns worth borrowing for structure (not look)

- Code sample as a product-in-context window: full repo explorer, file tabs, breadcrumb, terminal tabs and a status bar framing a real-looking test file, with the agent-driven lines visually marked from the exact-locator lines. Shows "mixed deterministic + agent" without a paragraph. Warden analogue: a spec plus a terminal pane showing a lease and a run.
- Ownership comparison as paired "app window" panels (your repo tree / your infrastructure table with owner column), not a vs-competitors table; two-column caption beneath. Reframes lock-in as a visual fact. Competitor comparison itself was not visible in the captured slices.
- Install command repeated at hero and again at the community/stats close, next to a star CTA; a copy button integrated into the pill.
- Numbered, hairline-divided 4-up ("[001]..[004]") for value props: chunked to 4, scannable, one line each.
- Proof via hard numbers (monthly downloads with growth bars, total downloads, stars, contributors) and named-person testimonials with an expand ("see more") instead of a wall.

## Problems

- P1: Hero never says what it tests; mobile/iOS/Android appear only deep in the page and the demo is a generic web-style checkout test. A mobile dev cannot tell in 10 seconds this serves them. (Warden gap to exploit: lead with a device.)
- P2: Mobile code window is cropped, not reflowed, and the explorer is dropped, so the main proof is partly unreadable at 390; long empty voids and a cookie card that covers the install CTA and art on every slice hurt the above-the-fold.
- P3: Contrast and tap-size polish: gray body on black, thin striped numerals on blue, nav/cookie targets under 44px; scroll-reveal text starts very dim, so static views and reduced-motion users may see washed-out copy.

## Run notes

- Headless Chromium, single pass, viewport slices top to bottom. Motion not observable: typing, scroll-reveal brightness, the filling tick rule and any scanline animation are caught mid-state; read as "animated", not as final.
- Truncated: desktop after 12 slices of about a 16k px page (stops in the enterprise section); mobile after 8 (stops at enterprise eyebrow). Comparison, docs index, footer and any pricing not seen.
- Cookie card overlays every slice and hides about 90px bottom-left; no interaction attempted (no accept/reject).
- Hover, focus, dropdown menus ([ resources ], [ community ]) and the mobile hamburger menu were not seen.
