# R3 visual: agent-device.dev (screenshots)

Source: 10 desktop slices (1440x900) and 8 mobile slices (390x844). Lens: impeccable critique Assessment A + cognitive load + heuristics (lens only, no detector). Mode: Persuade. No hex or tokens recorded; brand is described in words. Quotes under 15 words, analysis only.

## Desktop (1440) — slice-by-slice walk

| Slice | On screen | Visual device | Eye path / density |
|---|---|---|---|
| 00 | Lilac promo ribbon with dismiss; sticky nav (inverted mono wordmark chip, "by Callstack" tag, 3 links, star count, search with shortcut); centred two-line hero; install box + GitHub + npm chips; two text links; tab bar (Build / Verify / Profile); chat card "YOU" then stacked command rows | Near-black page, thin vertical page rails, sparse pixel stars, a dithered pixel-art arch framing the transcript | Headline (white then lilac second line) > install chip > tabs > transcript. Hero is centred, airy above the tabs, then dense. First viewport ends mid-transcript |
| 01 | Bottom of transcript, pixel-art arch base with a block (device plinth), platform marquee (HarmonyOS, tvOS, Android TV... clipped at edges), "Used by teams at" logo row, section 01 label, big two-tone headline + 2 paragraphs in 2 columns | Dither gradients, mono caps, edge-faded marquee | Ticker is low contrast and scanned, logos read first. Gap between transcript end and marquee is large and empty |
| 02 | Section 02 "The loop": headline left, one-sentence intro, 3x2 card grid of six steps with arrows | Loop drawn as a snake (right across top, down, left across bottom). Cards 03/04/06 get a lilac top border and a mono "agent-device" tag; cards 01/02/05 are plain. Dither blocks sit behind the connectors | Reads left to right then wraps back. The highlighted cards show where the product sits. Arrows are tiny. Cards have dead space (short copy, tall boxes) |
| 03 | Section 03: headline left, paragraph, Expensify quote-box with lilac left rule, text CTA; right a "Pull request / verified on the device" evidence table (screenshot, video, replay file names + flag) | Table floats inside a dithered lilac glow; mono labels, right-aligned flags | Headline > evidence table (peak). Two-column 50/50, generous padding |
| 04 | Bottom of section 04: numbered `.ad` script listing in an editor-like window with syntax colour, CI command strip under it; right copy, "Start from" link card, text CTA. Section 05 label + headline | Code window with line numbers; same dither frame | Code left, copy right. Mirror of 03 (alternating sides) |
| 05 | Section 06 "Who uses it": one-line headline, then a four-row table (logo+name / one sentence / outbound link stack) | Hairline-ruled rows, mono link list, logos white | Pure list, scan down rows. No imagery beyond logos. Row heights uneven |
| 06 | End of adopters ("All 16 teams" link); section 07 "Run anywhere": headline + intro, then four numbered rows (title + sentence left, one command right) | Hairline rows, lilac index numbers, mono commands in dim grey | Reads as a spec sheet. Low contrast commands, small |
| 07 | Section 08 "Watch and learn": headline, 3x2 grid of real video thumbnails (speaker photos, talk titles, event names) | Only photographic imagery on the page; each card has a lilac mono eyebrow | Strong break from the dark/mono texture. Thumbnails vary in style (dark, white, green), so grid is visually uneven |
| 08 | Video row 2 labels, section 09 FAQ as a 3x2 grid (no accordion: all answers open), "Read more" link pair | Hairline grid, inline mono code chips | Whole FAQ visible at once: dense but easy to scan |
| 09 | Read-more list, full-width solid lilac "Get started" bar, giant mono wordmark across the page, footer link row | Solid colour bar is the only filled block; wordmark set in the mono voice at poster scale | Flat single-word CTA, but the colour bar and wordmark make a clear end beat |

Skipped content: slices do not overlap fully, so a few transitions (hero tail to marquee, section 04 header, adopters tail) are only partly seen. Page height is about 10 viewports at 1440.

Density summary: tight, regular, technical. One idea per section, alternating text/artifact. Section labels `[01] WHY` style work as a rail-and-ruler system, so the page reads like a spec document.

## Mobile (390) — reflow, breakage, tap targets, legibility

- **Hero above the fold: yes, mostly.** Ribbon, nav, headline, sub-line, install box, two chips, two text links and the tab bar all fit in 844px; the first chat card starts at the bottom edge. Headline wraps to 3 lines, fine.
- Nav collapses to wordmark + "MENU" + stars + search icon. Search icon target looks about 32px, under 44px. "MENU" is text, readable but small.
- Install, GitHub and npm chips stack neatly; "Read the docs" and "Run in the cloud" sit side by side as small text links (about 11px caps, tight spacing, weak targets).
- Transcript: tabs become a full-width segmented bar. Command rows become stacked cards (label above command) and wrap cleanly. Then **a large empty band (about 500px) follows the last row** (slice 01): reserved height or a not-yet-triggered animation. Reads as a broken gap on mobile.
- Platform marquee not seen on mobile (may be hidden, or skipped by slice spacing). Logo strip reflows to a clean 2-column grid (3 rows). Good.
- Loop: six cards stack vertically with down arrows, which reads better than desktop. The pixel dither behind the arrows adds noise and the last arrow runs into the next section.
- Evidence table keeps its structure but the "Pull request / Verified on the device" header wraps to 2 lines; the table is inset in a mostly empty dither box (poor use of the width).
- Code window (`.ad` script) wraps long lines mid-token (line 02 and 05/06 break), tab bar of the window is truncated ("checkout-fo..."). Still legible but not a faithful listing.
- Profile card: "MEMO-DEFEATED" chip wraps to 2 lines and crowds the component name. Body text is small mono (about 11-12px) grey on near-black; contrast is low.
- Section labels wrap (`FROM PRODUCTION BACK TO THE AGENT` goes to 2 lines). Body copy is about 15-16px with comfortable line length. Headlines hold the two-tone treatment at about 28px.
- Truncated after 8 slices: adopters table, cloud steps, videos, FAQ, CTA bar, wordmark not verified on mobile.

## Brand read

- **Palette feel:** near-black ground, white headlines, one saturated lilac/violet accent used for the headline second half, section indices, eyebrows, chips, borders on key cards, and the final solid bar. Greys for body. Monochrome plus one accent; no second colour. Reads as a terminal at night, a little arcade.
- **Type voices:** three. (1) A tight, large grotesque sans for headlines, tight tracking. (2) A monospace for the wordmark, nav, eyebrows, labels, buttons (all caps, wide tracking), commands. (3) A quieter sans for body. The wordmark as an inverted mono chip is the logo. The giant footer wordmark in mono pushes the identity.
- **Headline accent treatment:** every H2 is two-tone: white lead-in, lilac payoff clause, split mid-sentence on a line break ("It checks its own work. / Before you see it."). Consistent and recognisable, but used on every section (including the 3-word adopters line), so it stops signalling emphasis.
- **Grid:** centred 1200px column with visible hairline page rails and hairline-ruled section bars (`[0N] LABEL`). Hairlines everywhere, square corners, no shadows, no rounded cards. 2-col 50/50 alternation, 3-up grids for loop, videos and FAQ.
- **Density:** high on content, generous on padding. Many small mono labels; the page is text-heavy and technical.
- **Imagery:** a custom pixel-art / dither motif (arch around the hero, glows behind artifacts, connectors in the loop) is the only illustration. Brand-owned and consistent. Plus real photographic talk thumbnails (not brand-controlled). No product screenshots or device frames of an actual app anywhere: the phone is never shown.
- **Specificity verdict:** mixed, leaning authored. The pixel-dither + mono chip wordmark + lilac accent are a recognisable world, and the artifacts (transcript, evidence list, `.ad` listing, profile readout) are product-specific. The skeleton (hero, logos, why, loop, cases, grid FAQ, CTA bar) is stock dev-tool SaaS. Biggest miss: no picture of a device or app despite being a device tool.

## First 10 seconds — what a mobile dev understands from the first desktop viewport alone

- Gets: it's an open-source tool for agents, installed with one npm line, "device layer", works with mobile, web, TV, desktop, local or cloud; 5.8K stars, 6M+/mo npm; paid cloud exists (ribbon).
- Gets from the transcript: a prompt ("implement onboarding, run on iOS and Android, attach screenshots") followed by `open`, `screenshot`, `close` commands. So: the agent drives the simulator with CLI commands and returns screenshots.
- Does not get: how it sees the app (no refs/snapshot visible yet), what a "device layer" is in practice, who it is for beyond agents, what is paid vs free. The first viewport ends with the transcript cut off, no result image (the screenshot the agent attached is never shown), and no logo proof until the 2nd screen.
- Primary action: ambiguous. Install box, two chips and two links all compete; the copy-install box is the strongest.

## Patterns worth borrowing for structure (not look)

- **Agent transcript as hero artifact:** a human prompt in a card, then literal commands as stacked rows, with tabs for 3 jobs (Build / Verify / Profile). Borrow the structure: one real prompt, real commands, tabbed jobs. Improve: show the output (screenshot, result) at the end of each tab, which this hero omits.
- **Loop diagram with the product's steps marked:** six numbered nodes, product-owned steps get an accent border and a tag, the others are neutral. Shows "where we fit" at a glance. Borrow it, and make the connectors bigger. On mobile it collapses cleanly into a vertical list.
- **Evidence panel as proof object:** a small "PR / verified on the device" table of file names + the flag that produced each. Concrete, scannable, ties a feature to an artifact.
- **Numbered section rail** (`[01] LABEL` ruler bars) gives long-page orientation and a spec-sheet voice at low cost.
- **Spec-sheet rows for deployment** (step, sentence, one command on the right) and **open FAQ grid** (no accordion) keep information visible without interaction.

## Problems

- **P1** Hero overloaded and ends before payoff: install, 2 chips, 2 links, 3 tabs, ribbon all in one viewport, and the transcript is cut mid-list with no result image. No device or app is ever shown. On mobile a ~500px empty band follows the transcript.
- **P2** Low-contrast small mono text in the places that carry the proof: commands in the "Run anywhere" rows, profile readout, link stacks, marquee. Mobile code windows hard-wrap mid-token and truncate their tab titles.
- **P2** Two-tone H2 on every section dilutes the accent; sections 06-08 read as stock list/grid blocks (adopters table, uneven video thumbnails in unrelated styles) and the dither art adds noise behind the loop connectors. Close is a flat "Get started" bar after a long page, though the giant wordmark helps.
- **P3** Tap targets under 44px (search icon, text-link CTAs, mobile "Read the docs"); platform strip speed/pause control unverified.

Heuristic read from visuals (Persuade, 7 and 10 n/a): status 3, match 3, control 3, consistency 4, error prevention 2 (hero choices), recognition 3, aesthetic/minimal 3 (consistent but dense), error recovery 3. Roughly 24/32, a little above the text-only estimate on consistency and aesthetics.

## Run notes

Headless Chromium, fixed viewport slices stepped down the page; sticky nav repeats in every slice. Motion not observable: the marquee, hero typing/tab animation, and any scroll reveals could not be judged, so the empty mobile band may be an unplayed animation. Mobile truncated after 8 slices (hero to section 05); the lower half is unverified at 390. Slices do not overlap fully, so some section boundaries were not seen. Hover, focus and the mobile menu were not captured.
