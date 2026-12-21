# R1 visual: Callstack Simlock landing (screenshot-verified)

Source: 9 desktop slices (1440x900) and 8 mobile slices (390x844) of https://incubator.callstack.com/simlock/. Lens: impeccable Assessment A + Heuristics Scoring Guide + Cognitive Load Assessment, applied as a lens only. Persuade mode. Brand described in words; no values, no lifted assets or copy (quotes under 15 words, analysis only).

## Desktop (1440) — slice-by-slice walk

Frame: a fixed-width centred column (~1200px) bounded by hairline vertical rails, with the near-black page showing outside it. Every section is a horizontal band cut by hairlines. A sticky top bar (logo chip + "by Callstack" tag, four mono caps links, dark "Get started" button) stays through every slice.

- **00 (hero top).** Centred three-line headline in a tight, heavy grotesque; the last line is the orange tail. Centred grey subcopy (3 lines), one solid orange CTA, then a two-segment toggle ("One machine" / "A fleet of them") with a one-line explainer. The toggle's active half shows an orange fill sweeping across it (a timer/progress fill that overlaps the label text; auto-advancing). Below the hairline the hero visual begins: a bordered terminal card on the left, a "your-mac" device box on the right joined by a dashed connector, over a dithered orange-brown halftone texture. Eye path: headline, orange tail, orange button, toggle, down into the diagram. Dense, but vertical and single-axis. Whitespace generous around the headline.
- **01 (hero bottom, ticker, step intro, steps).** Three stacked terminal cards (CLI, agent-device, HTTP), each with a mono command and a coloured result word (granted / streaming / booting). The device box holds three pixel-art phone outlines, one with a LIVE chip, labelled with the agent holding each (claude code, codex). A marquee ticker of mono caps labels (emulators, physical phones, OS workers) clips at the edges, then a `[01] HOW IT WORKS` section tag bar. Section headline is left-aligned, two lines, orange second line; the right half of the band is empty. Then a 3-column step grid (number, title, 2-line copy, one command pinned to the bottom).
- **02 (code tabs, fleet).** Four tab strip (CLI / MCP / HTTP API / Client) with an orange underline on the active tab. Under it a centred fake-terminal window (traffic-light-style controls, orange filename chip, numbered lines, only 3 of 9 lines used) floating over a large halftone field; a footer strip with a one-line description and a right-aligned "Set up CLI" link. Then `[02] FLEET`: headline left, a smaller terminal right (two-column split, the only side-by-side headline/visual pairing).
- **03 (console).** `[03] CONSOLE` tag bar, headline left with a very empty right half, copy, text link. Then a browser-window mockup (fake URL bar, `gw.example` host) inset in the column with halftone corners: sidebar nav, four stat tiles, workers table with square slot indicators, a "Screen" panel.
- **04 (console bottom, four mini cards).** Same mockup now shows a live lease row (agent, device, countdown bar, 15:00), a phone-shaped screen panel with a Stop button, an activity log with two event rows, a "Connected" status. Compared with slice 03 (0 leases held, empty table) the state changed: the mockup animates a scripted lease lifecycle. Below it a 4-up card row with orange pixel icons (Workers, Leases, Waiting, Inbox), hairline-separated.
- **05 (what you get).** `[04]` tag bar, 3-line headline (orange tail across the last two lines), then a 4x2 hairline card grid: pixel icon, title, 3-4 lines, mono "Read more" link. Uniform cells; no card is emphasised. The densest, most repetitive block.
- **06 (safe by default, FAQ).** `[05]` single-line headline (orange tail), a 4-column row of pixel-icon blocks with no links (quiet beat; not purely text-only, icons are present). `[06] FAQ`: a 3x2 grid of Q+A cells, all answers open (no accordion), inline code chips inside answers.
- **07 (FAQ end, CTA band, wordmark).** A full-width solid orange band with a single "Get started" label centred; then a wordmark set at the full column width in orange as the closing graphic.
- **08 (footer).** Same wordmark, then a hairline footer row: copyright left, six mono caps links right (docs, llms.txt, npm, GitHub, MIT, Callstack).

Rhythm: tag bar, big headline, copy, one visual, repeat. Visual devices in order: terminal cards, pixel-phone diagram, step grid, tabbed terminal over halftone, terminal pair, UI mockup, icon-card grid, text columns, FAQ grid, solid colour band, giant wordmark. Whitespace: the right half of the 01/03/04 headline bands is deliberately blank; density concentrates in terminals and the card grid.

## Mobile (390) — what reflows, what breaks

- **Hero above the fold: yes.** The first 844px holds the full headline (3 lines, orange tail), 4-line subcopy, orange CTA, the toggle, the explainer, and the first two terminal cards peeking. Sticky bar shrinks to logo + dark "Get started" button.
- **Nav collapses by deletion.** The four links (Docs, CLI, HTTP API, GitHub) vanish with no menu button. Docs and GitHub are unreachable from the bar on mobile (only via footer/CTA); an IA gap, not a bug in layout.
- **Reflow is clean for blocks.** Terminal cards stack full-width; the device box becomes a three-phone row; the 3 steps stack as bordered rows; headline and subcopy sizes stay readable (headline ~28-30px class, body ~15px).
- **Code clips.** Fake-terminal and gateway blocks truncate on the right (`--device` and `--role` cut mid-token, long lines run off the box) with no visible scroll affordance. Step command lines wrap and break mid-flag instead.
- **Tabs fit.** The 4-tab strip fits at 390 without scrolling; targets are wide (about 93px) and ~40px tall.
- **Console mockup stacks well** (stat tiles 2x2, table compresses, sidebar becomes a top "Overview / Connected" row) but gets very tall: an empty "Leases" panel and a large empty phone with "Select a lease." take a full screen of empty state at the 0-leases snapshot. Pure scroll cost.
- **Feature cards go single-column**, one per ~220px, repeated "Read more" links; it is a very long scroll (screenshots truncated at 8 slices, so the safe/FAQ/CTA/footer region was not observed on mobile).
- **Tap targets.** CTA buttons about 40-48px tall: OK. Mono caps text links ("Read more", "Set up CLI", "Set up a gateway") are about 14-16px tall text only with no padding: below 44px. Footer not seen.
- **Legibility.** Grey-on-black body is readable at size; mono labels at ~11px caps are small and low contrast (tag bars, "Waiting", table headers).

## Brand read

- **Palette feel:** all-dark, near-black ground, cool-neutral greys for body, one hot saturated orange used for exactly four jobs: headline tails, the primary CTA and the logo chip, result/status words in terminals, pixel icons. A dimmed brown-orange of the same hue carries the halftone fields. Light text is pure-ish white for headlines, grey for body. Accent strategy: a single-accent commit with strict job discipline; the full-orange CTA band and wordmark are the loud moments. Reads warm accent on cool-dark: "industrial terminal".
- **Type voices:** three. (1) Tight-tracked, heavy neo-grotesque for headlines and the wordmark, large with strong weight contrast against light grey body; headline tails are the same face and weight, switched to the accent colour (not italic, not serif). (2) Same grotesque, regular, for body and card titles. (3) Monospace for everything instrumental: nav, tag bars (`[01] HOW IT WORKS`), buttons, links (all caps, wide tracking), code, chips. Mono-caps as UI chrome is the distinctive voice; the headline face is a standard sans.
- **Grid:** one fixed centred column with visible hairline rails and horizontal dividers; 3-col steps, 4-col cards, 3x2 FAQ; headline-left blank-right. A "blueprint/spec sheet" structure. Hairlines do the separation work (no shadows, no filled cards).
- **Density:** medium-high in terminals/cards, low around headlines. Terminals and the mockup carry density; sections breathe.
- **Imagery:** no photography or illustration. Three custom assets: pixel-art phone outlines and pixel icons (consistent 8-bit grid, orange), dithered halftone gradient fields, and product-UI/terminal mockups. All made from the product's own vocabulary.
- **Specificity verdict:** authored. Pixel-phone device box with agent-labelled slots, LIVE chip, numbered terminal windows with real result words, a scripted console mockup, and a giant wordmark could not be swapped onto another product. Category-interchangeable parts: the 4x2 icon card grid, the 3-step grid, the "Read more" links; but the pixel/halftone treatment keeps even those from reading generic.

## First 10 seconds (desktop viewport only)

A mobile dev learns: it is a developer tool that gives coding agents (named in subcopy) iOS and Android simulators, starts on one Mac, scales to many, and is free/open source. The headline names "simulator cloud" and the Mac; the toggle and terminal cards hint at CLI/HTTP/agent-device. They do not learn from the first screen: what a "lease" is (visible but unexplained below the fold), that agents otherwise collide on a simulator (the problem is never stated), or any proof (no stars, no logos, no numbers). The headline's tail ("manages itself") is vague; the useful nouns sit in the grey subcopy. The CTA is clear, and nothing promises what clicking yields (docs vs install).

## Patterns worth borrowing for structure (not look)

- Hero = claim + one CTA + a two-state toggle that swaps the diagram beneath (solo vs scale), so one viewport serves two audiences without a second page.
- Product shown as terminal cards with a coloured RESULT word per command and a labelled-agent device diagram (who holds which device) instead of a screenshot.
- Section scaffold: numbered mono tag bar, one two-beat headline, 1-2 sentence copy, one visual, one text link; repeated six times for predictable scanning.
- A scripted, animating product mockup (lease granted, countdown, event log) as the "see it" beat; state changes show the product thinking.
- Quiet trust row (4 short blocks, no links, no CTA) between two dense blocks, then FAQ fully open in a grid, then a single solid CTA band and a closing wordmark.

## Problems

- **P1: mobile nav deletes the links with no replacement.** At 390 the bar keeps only logo and CTA; Docs, CLI, HTTP API, GitHub are unreachable until the footer. Fix for warden: keep a menu or a 2-link bar.
- **P2: mobile code blocks clip and long scroll.** Terminal text truncates at the right edge with no scroll cue; the console mockup and the 8-card grid each cost multiple screens of near-identical content. Mono-caps link/label text is under 44px and about 11px, low contrast.
- **P3: no proof in the first viewport and the problem is unstated.** No stars, count, logo or clip beside the claim; the "agents fight over one simulator" pain never appears on the page; tail "manages itself" is abstract. Also the toggle's active-state fill overlaps its label (cosmetic).

## Run notes

- Screenshots are headless Chromium viewport slices; sticky header repeats in every slice and slices overlap slightly. Motion cannot be observed directly. Evidence of animation is indirect only: the toggle fill sweep caught mid-way, the ticker clipped at the edges, and the console mockup showing different state in two slices (0 leases, then a held lease with countdown). Reduced-motion behaviour unknown.
- Mobile is truncated after 8 slices (reaches the feature card grid); safe-by-default, FAQ, CTA band, wordmark and footer unobserved at 390.
- Hover, focus, tab-switch and toggle-switch states were not captured; the fleet state of the hero and the other three code tabs were not seen.
- Colour judged by eye in words only; no values recorded; no browsing, fetching or detector run.
