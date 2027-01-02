---
name: warden
description: The familiar agent dev-tool landing, told in numbered sections with HTML explainers, in three voices: thick human words, squared technical accents that drop signal, thin machine mono; flat paper, one ink, one orange accent.
colors:
  ground: "#f5f4ef"
  surface: "#fdfcf9"
  fill: "#e9e7df"
  ink: "#0d0d0c"
  ink-2: "#64625b"
  hairline: "#d8d5cb"
  accent: "#ff4f1a"
  accent-text: "#b8360a"
  lease: "#1f7a40"
  lease-ink: "#ffffff"
  ground-dark: "#0f0f0e"
  surface-dark: "#171715"
  fill-dark: "#25241f"
  ink-dark: "#f3f1ea"
  ink-2-dark: "#9c998f"
  hairline-dark: "#302f2a"
  accent-dark: "#ff6a3d"
  accent-text-dark: "#ff8a63"
  lease-dark: "#30d158"
typography:
  display:
    fontFamily: "Mona Sans Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "hero clamp(2.6rem, 6.4vw, 5.4rem); section clamp(2.2rem, 4.6vw, 3.6rem); feature 1.9rem / 2.3rem at sm"
    fontWeight: 800
    lineHeight: "0.95 to 1.02"
    letterSpacing: "-0.035em"
    fontVariation: "'wdth' 125, 'wght' 800"
  accent:
    fontFamily: "Chakra Petch, Mona Sans Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.08em of the heading it sits in"
    fontWeight: 600
    lineHeight: 0
    letterSpacing: "0.005em"
  card-title:
    fontFamily: "Mona Sans Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 720
    lineHeight: 1.25
    letterSpacing: "-0.02em"
    fontVariation: "'wdth' 120, 'wght' 720"
  tagline:
    fontFamily: "Mona Sans Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.7rem / 2.1rem at sm"
    fontWeight: 560
    lineHeight: 1.15
    letterSpacing: "-0.02em"
    fontVariation: "'wdth' 110, 'wght' 560"
  body:
    fontFamily: "Mona Sans Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.625
  readout:
    fontFamily: "JetBrains Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 300
    letterSpacing: "normal"
    fontFeature: "tabular-nums"
  command:
    fontFamily: "JetBrains Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12.5px"
    fontWeight: 300
    lineHeight: 1.625
    fontFeature: "tabular-nums"
rounded:
  group: "6px"
  chip: "4px"
  pill: "9999px"
spacing:
  page-gutter: "16px"
  page-gutter-sm: "24px"
  section-gap: "112px"
  section-gap-sm: "144px"
  block-gap: "40px"
  row-y: "24px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    typography: "{typography.tagline}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
  button-primary-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.ink}"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
  sheet:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.group}"
  command-bar:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.command}"
    rounded: "{rounded.group}"
    padding: "6px 6px 6px 16px"
  manager-tab:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    padding: "4px 12px"
  manager-tab-selected:
    backgroundColor: "{colors.fill}"
    textColor: "{colors.ink}"
  inline-code:
    backgroundColor: "{colors.fill}"
    textColor: "{colors.ink}"
    rounded: "{rounded.chip}"
    padding: "2px 4px"
---

# Design System: warden

## Overview

**Creative North Star: "Thick Human, Thin Machine"**

The landing follows the familiar agent dev-tool frame, told as numbered sections: a centered hero with a pill, headline, one-sentence lede, the stack strip (one CLI, four jobs, each its command), install command, two buttons and the lease flow explainer; 01 anywhere (a simulator on another Mac, the host-link explainer, its points and the remote rows); the Lazer logo row; a centered "Works with" row of agent marks; 02 claim (the lease board and six mechanism rows); 03 drive (the drive-loop explainer); 04 verify (tabbed real-simulator clips and a perf row); 05 keep (the record clip or the spec beside its points); 06 run in parallel (the measured race); 07 compare (the matrix, bench and gaps: the only place other tools are named); 08 its own reach (four mechanism rows); the first prompt; FAQ; a closing install sheet. All copy is data in `src/lib/landing.data.ts`. What makes it warden's is three voices with fixed jobs, on flat paper with one ink and one orange. The human words are thick: Mona Sans at wdth 125 / wght 800 with tight tracking on every heading. The technical nouns and claim tails are squared off: Chakra Petch 600 in Foundry Orange, slimmer than the words around them, and in the hero they drop signal like a simulator screen. Whatever a machine prints is thin and rigid: JetBrains Mono 300 at 11-12.5px. The contrast between chunky human copy and thin technical type is the identity; neither voice borrows the other's weight.

The docs (Fumadocs) wear the same tokens so the chrome is one world. Docs pages are quiet prose on the same paper.

**Key Characteristics:**
- Thick human voice (Mona Sans wide, heavy) for every heading; no condensed or light display cuts.
- Squared accent voice (Chakra Petch 600, orange) for the technical nouns and claim tails inside a heading.
- Thin machine voice (JetBrains Mono 300) for commands, ids and readouts.
- Familiar, centered section rhythm: heading + one plain sentence, then content.
- Flat everywhere: hairlines and tonal sheets, no shadows.
- One accent, used large (the headline's last words, the parallel bar, the lamp) and nowhere small.
- Mono is for commands, ids and readouts only, never for sentences.
- The hero's accent words glitch on their own clocks, drifting in and out of phase: short stepped bursts, idle in between, still under reduced motion.
- Light and dark are the same system on warm paper / warm ink.

## Colors

Warm paper and warm ink with a single saturated foundry orange. Dark mode keeps the same roles on near-black with a lifted accent. Values are the Tailwind `@theme` tokens in `src/styles/app.css`; dark values override under `.dark` (class toggle, not OS).

### Primary
- **Foundry Orange** (accent `#ff4f1a`, dark `#ff6a3d`): the hero's "agent" and "simulator.", every section heading's accent tail, the lamps on the lease board, the accelerated-run bar and time, the caret, text selection tint, the lamp in the warden mark, the closing period of the wordmark, and the primary button hover. About 3.2:1 on paper, so it is for large marks only.
- **Orange Text** (accent-text `#b8360a`, dark `#ff8a63`): the only orange allowed at small sizes (+hook tags, FAQ hover). Passes body contrast.
- **Accent Ink** (accent-ink `#0d0d0c`, both themes): text on a Foundry Orange fill. Its one use is the simulators-only banner on device-condition pages (`simulatorOnly: true` frontmatter): a full-width bar is a large mark, so it may carry the accent; the ink sentence on it reads at ≥ 6:1.

### Neutral
- **Paper** (ground `#f5f4ef`, dark `#0f0f0e`): page and docs background.
- **Sheet** (surface `#fdfcf9`, dark `#171715`): code plates, command bars, run chart, popovers, docs cards; one step off the ground.
- **Fill** (`#e9e7df`, dark `#25241f`): inline-code chips, selected tab, active sidebar row, bar tracks, hover.
- **Ink** (`#0d0d0c`, dark `#f3f1ea`): all primary text, primary button, focus ring.
- **Ink 2** (`#64625b`, dark `#9c998f`): ledes, captions, readouts, placeholder-weight text.
- **Hairline** (`#d8d5cb`, dark `#302f2a`): every rule, sheet border and table row divider.
- **Lease Green** (`#1f7a40`, dark `#30d158`): docs success state only (Fumadocs `--color-fd-success`); absent from the landing.

### Named Rules
**The One Orange Rule.** Orange appears on large marks or not at all; small text that needs orange uses accent-text. Per screen it is one display word plus its echoes, never a second hue.
**The Paper Rule.** Surfaces differ by one tonal step (ground, surface, fill) separated by hairlines. No gradients, no tinted backdrops.

## Typography

**Display / Body Font:** Mona Sans Variable (`@fontsource-variable/mona-sans/wdth.css`, wdth + wght axes) with ui-sans-serif, system-ui.
**Accent Font:** Chakra Petch (`@fontsource/chakra-petch`, static 500/600/700 latin) with Mona Sans as fallback.
**Label / Mono Font:** JetBrains Mono Variable (`@fontsource-variable/jetbrains-mono/wght.css`) with ui-monospace, SF Mono, Menlo.

**Character:** Three voices, each with one job. Mona Sans pushed to its full width and weight is the human: thick, wide, loud. Chakra Petch is the instrument: squared terminals and cut corners, set lighter than the words around it, so a technical noun reads as a part fitted into the sentence. JetBrains Mono at 300 is the machine: thin, rigid, fixed pitch; it prints what the terminal prints.

### Hierarchy
- **Display** (Mona Sans, wdth 125, wght 800, -0.035em): hero H1 `clamp(2.6rem,6.4vw,5.4rem)` at 0.95; section H2 `clamp(2.2rem,4.6vw,3.6rem)` at 0.98; closing H2 `clamp(2.2rem,5vw,4rem)`; race clocks 2.1rem; the 404. Every heading on the landing uses it.
- **Accent** (Chakra Petch 600, 1.08em of its heading, +0.005em, line-height 0): the `accent-voice` utility. The hero's "agent" and "simulator.", each section H2's accent tail, the 404's "4". Always Foundry Orange. It runs 8% larger because it sets narrower and shorter than Mona Sans; line-height 0 keeps the larger size from opening the line.
- **Row title** (wdth 115, wght 680, 1.125rem, -0.015em): mechanism-row titles, each a link to its docs page.
- **Section label** (JetBrains Mono 300, 12px, accent-text): `01 · anywhere` over each numbered H2. The numbers carry the page's story (anywhere, claim, drive, verify, keep, run in parallel, compare, reach), so they stay.
- **Buttons / FAQ** (wdth 110-112, wght 520-600): CTA labels and FAQ questions (1.125rem).
- **Body** (400, 1rem-1.25rem, 1.625, capped 42-68ch): ledes and feature points in Ink 2.
- **Readout** (JetBrains Mono 300, 11px, tabular-nums): feature labels, command chips, captions, figcaption tabs, footer, "+hook" tags.
- **Command** (JetBrains Mono 300, 12.5px, 1.625): command bars, terminal and code samples, docs code blocks and inline code.

Headings in docs prose use Mona Sans wdth 112, -0.025em, balanced wrapping.

### Named Rules
**The Thick/Thin Rule.** Human copy is thick (Mona Sans 800 wide); technical type is thin (Chakra Petch 600 for accents, JetBrains Mono 300 for machine text). Never thicken the technical voices to match the headline: no faux-bold strokes, no Chakra Petch 700 in a headline, no mono above 500. The weight gap is the point.
**The Fitted Part Rule.** Inside a heading, only the technical noun or the claim's last words change voice, and only to the accent. One accent run per heading line, never mid-word, never a third family.
**The Machine Voice Rule.** Mono only for things a machine prints or a human types: commands, ids, readouts, file names. Sentences stay sans.
**The Tabular Rule.** Numbers in readouts and results are tabular-nums.

## Layout

One container: `max-w-6xl`, 16px gutter (24px from `sm`), centered. Sections stack with 112px (144px from `sm`) above each and 44px between a centered heading block (max-w-3xl) and its content. The hero is centered (pill, H1 max-w-5xl, lede max-w-2xl, stack strip max-w-4xl as 2x2 then 4 across from `md`, install max-w-xl, buttons, then the lease flow at full width). Explainers and the compare sheet take the full container; their points sit under them in two columns from `lg`. Mechanism rows are one column, two from `md`. "Works with" is a 4-column grid on mobile, 8 in one row from `sm`. The page closes on a Sheet with the closing H2, install and two buttons. Responsive behaviour is reflow, not reduction: every section keeps all content on mobile, with no horizontal page scroll (code samples and the matrix scroll inside their sheet).

## Elevation & Depth

Flat, with no shadows anywhere (code blocks set `box-shadow: none`). Depth is one tonal step: Sheet on Paper, Fill for state, each outlined by a 1px hairline. Focus is a 2px Ink outline with 2px offset, not a glow.

### Named Rules
**The No-Shadow Rule.** Separation is hairline plus one tonal step. A new surface that wants a shadow wants a rule instead.

## Shapes

Quiet geometry: a 6px "group" radius for every sheet (code plates, command bars, run chart, video frame, docs tables and code blocks), 4px for inline code chips and the focus ring, full pill for buttons, tabs and the copy control. Bars in the run chart are square. The warden mark is a pair of square brackets (2.5px stroke in currentColor, butt caps, mitred corners, no radius) around a 6x6 square lamp in the accent, on a 24 grid: a leased scope, set like the code the name is, squared like the Chakra Petch accents. It is the only illustration and reads at favicon size; the favicon is the same two shapes, ink switching with the colour scheme.

## Components

### Buttons
- **Primary:** Ink pill, Paper text, 20px x 10px, wdth 110 wght 600. Hover swaps to Foundry Orange with Ink text.
- **Secondary:** transparent pill with a hairline border, Ink text, wght 520; hover darkens the border to Ink.
- **Copy control:** circular 32px (or a 28px pill with "copy" in a block tab), Ink 2 to Ink, Fill on hover; swaps to a check for 1.6s.

### Command bar and install tabs
A Sheet with hairline border and 6px radius holds `$ command` in 12.5px mono (the `$` is unselectable Ink 2) and a copy control. Above it, one tab per package manager (npm, bun, pnpm, yarn) as pills: selected is Fill + Ink, others Ink 2. Follows the ARIA tabs pattern with arrow keys; the choice is remembered per browser. The landing install line chains `&& warden install`.

### Code plate and copy block
A Sheet figure with a mono 11px tab (file or tool name) divided by a hairline, then 12.5px mono code. The agent prompt uses the same figure with sans text and a copy button in the tab.

### Stack strip
Four hairline cells in one Sheet under the hero lede, 2x2 on mobile and 4 across from `md`, under a mono `one CLI · four jobs` label: the job (sans, wdth 112 wght 620), its command as a mono 12.5px Fill chip, one Ink 2 line. Each cell links to its docs page and takes Fill on hover. A plain sentence under it says how leasing works ("No daemon, and no account for your own Macs: …").

### Mechanism rows
Hairline rows, one or two columns: the command as a mono 11.5px Fill chip on the left, the row title (a link to its docs page) and one or two Ink 2 sentences on the right. They replace the old card grids; no cards on the landing.

### Explainer
An HTML stage on a Sheet that shows how a mechanism works, played from a script of beats in `src/lib/landing.scripts.ts`: M1 lease flow (hero), M2 drive loop (03), M3 parallel race (06), M4 host link (01). A bar on top holds its own controls (mode pills, tabs) and a Pause/Play pill; a mono caption under a hairline says "Illustrative" unless the numbers are measured. Agent chips, the `warden.db` band, devices and terminals are DOM in the page's own tokens; wires are SVG paths measured from the laid-out boxes and re-measured on resize, with a 3.5px Orange dot running along each new one. Never video, canvas or GIF.

**The Explainer Motion Rule.** Every explainer: has a Pause control and freezes every CSS animation inside it when paused (WCAG 2.2.2); pauses off screen; rests on its last frame under reduced motion and in the server render; animates only transform and opacity; is one `role="img"` whose label tells the whole sequence, with its controls outside it; types only commands the warden skill teaches (`landing.test.ts` checks the scripts' final frames and every command).

### Compare sheet
One Sheet table, the capability column pinned on the left (9.5em on a phone, 13em from `sm`), one column per tool with its name linked to its site, and warden's column last on Fill. Each cell is a drawn 14px mark (1.5 stroke: tick stated, half-filled ring stated with a limit, dot not found on its site, dash missing in warden) plus what the tool's own page says, linked to that page; every mark carries hidden text, so meaning never rests on a glyph or colour. A legend and the check date sit under a hairline. It scrolls sideways inside its sheet on mobile and takes keyboard focus to do so. Under it: the bench bars (warden Orange, others Ink, scaled by `transform`), the losses sentence in Ink, and the gaps as hairline rows.

### Remote claims
The remote claims (`claim ios --host auto`, `claim android --remote`, `host enroll`) are shipped like any other: three plain rows under the points, each naming its full command, a tick (or half tick) in the compare sheet linked to its docs page, no tag. A row says which path needs `warden login`, and what the path can't do yet (`warden ui` on a hosted device).

### Section heading accent
A section H2 may end in its accent tail: the claim's last words ("around the app.") on its own balanced line in the Accent voice, Foundry Orange. One per section, never mid-sentence.

### Signal glitch
The hero's two technical nouns, "agent" and "simulator.", drop signal on their own clocks, like a simulator screen hiccuping mid-frame. `GlitchWord` keeps the real word as one selectable node and lays two `aria-hidden` copies over it: a tear copy in the word's colour on a Paper band, and a paler chroma copy (accent mixed 40% toward Ink) offset the other way. Each burst is stepped `clip-path: inset()` slices and `translateX` in em in the last ~11% of the word's period (`--glitch-period`): "agent" every 5 s (~500 ms bursts), the `offset` word "simulator." every 6.8 s (~750 ms) from a 4 s head start, so it opens the page at ~2 s and "agent" follows at ~4.5 s (`--glitch-delay`). The two periods drift, so the bursts land apart, close together or now and then at once, never as a fixed turn-taking beat. Only transform and clip-path animate, and the glitch box's line-height (0.84) matches the accent size, so the h1 never reflows. Reduced motion: no animation, no layers, the clean word. Use it on the hero only.

### Clip tabs
Pill tabs (Fill when selected, mono 12px) over a 16:9 Sheet holding a recorded clip that autoplays muted and loops; with reduced motion it rests on the poster with controls. Below it the caption (Ink 2, inline code chips) and a mono "Read more →". Arrow keys move between tabs.

### Lease board
A Sheet listing agents on one Mac, one hairline row each: agent (sans, wdth 112 wght 620) behind a lamp, worktree, device, Metro port and build (mono 12.5px, tabular). A leased row's lamp is a filled 8px Foundry Orange dot; a queued row is a hollow Ink 2 ring with the whole row in Ink 2. Mono column labels sit over the rows from `sm`; below it each row folds to agent and worktree over device, port and build. A mono caption says it is illustrative.

### Demo video
A recorded run in a 6px-rounded Sheet frame: muted loop autoplay, poster and controls under reduced motion, a mono caption carrying the exact figures. Docs pages only since the Dec 2026 landing rebuild.

### Logo row
"Used by engineers at" in mono 11px uppercase Ink 2 over the Lazer Technologies wordmark at 28px, 70% opacity, full on hover. Shown with written permission; no other logo without the same.

### Lists
Agents are a centered row of 36px marks over mono names, +hook in accent-text under the two hooked agents (marks invert in dark); the FAQ is hairline `details` rows with a drawn plus that scales to a minus (200ms).

### Docs chrome
Fumadocs tokens are re-pointed at these colors. The docs use the Notebook layout with five top tabs, one per `root: true` folder (Getting Started, Agents & Simulators, E2E Tests, Reference, Releases): a strip under the header hairline, each tab a lucide icon (16px) and a label in the nav's human voice, Ink 2 at rest, Ink on a 2px Foundry Orange lamp underline when current; below `lg` they become the sidebar's switcher. Sidebar active row is Fill with wght 550; prose links are Ink with an Ink 2 underline (3px offset); tables are one 6px Sheet group with hairline rows, and a row led by code or a **bold term** links to itself (`#gesture-pinch`, `#deep-link-ignored`; bold is how a prose table opts in, data tables stay plain), a linked-to row on Fill with a 2px lamp edge; the toggle is `.dark` on `<html>`.

### Social cards
1200x630, dark tokens only: one 12px-radius Sheet on Paper, the warden mark and name top-left, the landing card sets "Every agent gets its / own simulator." at 800 weight, 96px, the second line in the accent, URL in mono under a hairline. Docs cards are each page's own, in two columns: on the left the sidebar section in mono accent, the page title at 600 weight and its description in Ink 2; on the right a Paper pane under a hairline tab holding the page's first code block with something to show (shell lines behind an accent `$`), or its `##` / `###` outline behind an accent `#` on a page with no code. Built by `scripts/generate-og.ts`; `bun run og:cards` renders them all onto one contact sheet.

## Do's and Don'ts

### Do:
- **Do** set every heading in the thick display voice (wdth 125, wght 800) and build hierarchy by size.
- **Do** put the technical noun or claim tail of a heading in the Accent voice (Chakra Petch 600, Foundry Orange) with `accent-voice`, never an inline font family.
- **Do** keep orange to large marks; use accent-text `#b8360a` for any small orange.
- **Do** separate with 1px hairlines and one tonal step; keep every sheet at 6px radius.
- **Do** set commands, ids and readouts in JetBrains Mono 300 at 11px / 12.5px with tabular-nums.
- **Do** give every motion a reduced-motion state. The landing's motion is the hero glitch and the four explainers; no authored entrance motion on sections.
- **Do** keep claims in captions exact and dated (37 specs, 5 simulators, 3m25s vs 13m55s, Oct 2026).

### Don't:
- **Don't** add shadows, gradients, glow or backdrop blur.
- **Don't** add a dark terminal hero, condensed or light display cuts, giant-word beat sections, type-specimen sliders, or a second accent hue.
- **Don't** set sentences in mono or emphasize with italics; color emphasis belongs only to the Accent voice.
- **Don't** add a stroke or faux-bold to the accent words, or set them in mono; they stay slim and squared.
- **Don't** glitch anything outside the hero's two accent words, or animate layout properties in a glitch.
- **Don't** use Lease Green outside docs success states.
- **Don't** let orange carry small text or meaning on its own.
- **Don't** use card grids, a recorded video in the hero, or another tool's section titles and card order on the landing.
- **Don't** name another tool outside 07 compare.
