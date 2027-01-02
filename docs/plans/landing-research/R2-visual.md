# R2-visual: DeviceRouter (router.agent-device.dev), screenshot read

Lens: impeccable Assessment A (specificity, hierarchy, cognitive load, emotional journey, heuristics). Persuade mode. Brand described in words only.

## Desktop (1440) — slice-by-slice walk

Six slices, 900px each; slices are not perfectly contiguous (some content between slice edges is not shown).

- **00 Hero + provider strip.** Slim sticky nav (logo, 5 links centred-left, theme toggle, grey "Sign in", mint filled "Join waitlist"). Hero is left-weighted: mono eyebrow "EARLY ACCESS" with a green dot, two-line giant headline, 3-line grey sub, email field + mint button, then a small row "Get an iOS screenshot / 5 min · $0.50 max" with a pale-mint "Copy agent prompt" and underlined "Install & sign in". Right half: a black rounded square (the logo mark enlarged) with a soft glow, ringed by faint grey vendor tiles, tiny Apple/Android glyphs and hairline circuit-like traces on a dotted grid. Device: ambient hub-and-spoke illustration, very low contrast. Below: a logo strip (Limrun, Run Cloud, Revyl, Simlock "Your own pool", ADC, Expo) with a pause button (it auto-scrolls). Eye path: headline -> mint button -> black square -> logo strip. Density: low, ~60% whitespace.
- **01 How it works (routing) + concurrency.** Two alternating split blocks (text left/diagram right, then diagram left/text right). Routing card: mono "ROUTING SPLIT / Example" header, `device: "phone"` code line, Phone/Tablet/TV segmented control, robot-window icon -> black hub -> four provider chips with green curved lines fanning out; Expo highlighted (green outline, 40%), others grey 25/20/15; footer "Example spend this session $0.42". Concurrency card: per-provider rows of small square cells (light sage = available, deep green = in use, red = full/down), then a "Through DeviceRouter" row that is solid green end to end, with legend. Eye path: headline -> diagram -> the contrast between ragged provider rows and the solid router row (the payoff reads without text). Density: medium, each card carries one idea.
- **02 Spend + catalogue.** Spend: headline left, card right with three KPIs (128 / 342 / $6.84, each with small green delta) over a 14-day stacked bar chart in blue/orange/green with provider logos as legend; header says "Example". Coverage: eyebrow, headline, paragraph, then catalogue card with three stacked filter pill groups (All/iOS/Android; device types; 8 OS releases wrapping to two rows), big numerals 29 and 8, horizontal bars for Phones 18 / Tablets 10 / TVs 1 (slice 03 top). Density: highest on the page; the filter stack is a lot of chrome for a marketing block. The chart's blue/orange/green is the only multi-hue moment.
- **03 FAQ.** Mono "FAQ" eyebrow, "Questions, answered." headline, then a 3x4 grid of white rounded cards, each a question + short answer, inline mono code chips. Not an accordion: all answers visible. Heavy text block; no hierarchy between the 10-12 cards.
- **04 FAQ tail + closing CTA.** Centred headline "One API, 29 device profiles." (first and only centred layout), email + mint button, outlined "Copy CLI install command" with copy icon, small "Already have access? Sign in, then follow the quickstart." line. Pattern repeats hero's form; the left-aligned page ends centred.
- **05 Footer.** One row: copyright "by Callstack" left, 9 plain text links right. Slice is largely a scroll-overlap of 04.

Overall eye path: left-aligned headline column, right-hand widget, alternate. Six sections, one widget each.

## Mobile (390) — reflow, breakage, tap targets, legibility, hero above the fold?

Truncated at 8 slices (844px): hero, routing, concurrency/spend, catalogue, FAQ x3, closing CTA. Footer not captured.

- **Hero above the fold: yes, for the ask, no for the order.** The ambient illustration moves above the headline and takes ~290px; headline starts at ~y400. Email field, mint "Join waitlist", "Get an iOS screenshot 5 min · $0.50 max", "Copy agent prompt" and "Install & sign in" all still land inside 844px, and the logo strip peeks at the bottom. The decorative art costs the headline its first-glance position, though the headline still sits above the fold.
- **Nav collapses** to logo, theme toggle, "Sign in" and hamburger. The mint "Join waitlist" disappears from the sticky bar, so the primary conversion has no persistent mobile entry (only hero and closing form).
- **Reflow is clean.** No horizontal overflow seen. Routing diagram scales down intact (still legible, chips ~32px tall). Availability cells shrink to ~10px squares but keep row structure. KPI trio fits three-up. Chart legend wraps tight. Filter pills wrap to multiple lines (OS releases takes 3 rows, pushes the 29/8 stats well below).
- **Tap targets.** Email field and Join waitlist ~44px: good. "Install & sign in" is a text link on a ~20px line: small. Filter pills ~32px tall: under 44. Segmented Phone/Tablet/TV control ~28px: small. "Compare providers / Sign in for availability" inline links are ~20px.
- **Legibility.** Body copy ~16px, grey on near-white, readable. Mono labels (~11-12px, grey) and the "Example" tags are faint. Headline wraps well at ~40px; closing CTA breaks awkwardly ("One API, 29 / device profiles.").
- **Length.** FAQ is a single column of 10+ tall cards, a long scroll before the closing CTA; no accordion collapse.

## Brand read — palette feel, type voices, headline accent treatment, grid, density, imagery, specificity verdict

- **Palette feel.** Cool, near-white pale-grey ground; near-black ink; one bright minty-green for primary actions; deep forest green for state ("in use", deltas, selection, routing lines); a brick red reserved for "full or down"; chart adds saturated blue and orange. Reads as fintech/infra dashboard: calm, trustworthy, a little clinical. Green means three things (CTA, in-use, positive delta), slightly overloaded.
- **Type voices.** Three: a large, tight-tracked grotesque for display headlines (very dense letter spacing, light-to-regular weight); a neutral grotesque for body/UI; a monospace for eyebrows, card headers, code and legends. Clear roles, consistent.
- **Headline accent treatment.** R2.md inferred a roman/italic split on the closing words. NOT observed: all headlines are a single upright style, one weight, with tight tracking. The accent device is the mono eyebrow plus the green dot, not an italic.
- **Grid.** ~1200px content column inside 1440, 120px side margins; hairline rules separate sections; alternating 5/7 text-diagram splits; FAQ on a 3-column card grid; closing CTA centred. Generous vertical rhythm (~150px gaps).
- **Density.** Low to medium; widgets are information-dense inside airy sections. Catalogue and FAQ are the dense points.
- **Imagery.** No photography, no device screenshots, no video. All "imagery" is product-schematic UI cards (routing graph, availability grid, dashboard, catalogue) plus one faint ambient hub illustration. Third-party logos carry the only brand colour apart from the mint.
- **Specificity verdict: strong but with a gap.** The routing split and availability-cell diagrams could only belong to a router/marketplace; the "Through DeviceRouter" solid row is the best idea on the page. Weakness: everything is labelled "Example", and there is no real output (a phone screen, a session, a screenshot) anywhere, even though the product exists to deliver device screens.

## First 10 seconds — what a mobile dev understands from the first desktop viewport alone

Gets: one endpoint, for simulators, for AI agents, even on Linux, cheapest rate, no markup; early access (so a waitlist); first run is a 5-minute, $0.50-capped iOS screenshot; there is a prompt to copy for the agent; a vendor roster (Limrun, Run Cloud, Revyl, Simlock, ADC, Expo) means it brokers clouds. Does not get: what the agent actually sees or does, what "router" routes between, how it differs from using one cloud directly, what `agent-device` is, how remote works beyond the word "endpoint". The black-square illustration is decorative, not explanatory. A dev reads "OpenRouter for simulators" inferentially only; the diagram that makes it concrete is one scroll below the fold.

## Patterns worth borrowing for structure (not look)

- **Routing as a left-to-right fan-out diagram.** Source (agent icon) -> hub -> N provider chips, with line weight and one highlighted branch showing which path won, plus a request snippet and a running cost beneath. Direct structural fit for "agent -> warden -> local sim / remote host over ssh": same diagram, hosts instead of providers, no price.
- **Availability as a per-target cell strip.** One row of small cells per host (available / in use / full or down), then one composite row that is solid. Shows capacity and failover state in a glance; maps to warden `capacity`/`queue`/lease states per host without needing words.
- **Proof-card with hard limits next to the primary CTA.** "Get an iOS screenshot, 5 min, $0.50 max" under the form, with a copyable agent prompt: the first action is bounded and the artefact is named. Warden analogue: "claim, snapshot, release" with a TTL.
- **Alternating text/widget sections, one idea each, labelled "Example".** Honest labelling of illustrative data keeps trust; pair it with one real recorded output to beat this page.
- **Mono eyebrow + headline + one card per section** as a repeatable section shell that is cheap to build and scans fast.

## Problems

- **P1: No real artefact anywhere.** All proof is schematic and tagged "Example"; no device screen, session capture or terminal output, though the promise is "agent gets a simulator". The first viewport shows a decorative black square instead of the product's output.
- **P2: Competing primary actions, and the persistent one drops on mobile.** Join waitlist (mint, twice in hero zone), Copy agent prompt (mint-tint), Install & sign in (link), Sign in (nav) all appear before approval; on mobile the sticky mint button is removed. Also mobile puts decoration above the headline.
- **P3: Density and small targets in the lower half.** Three stacked filter pill groups on a marketing page (8-option OS row), 10+ non-collapsing FAQ cards (long mobile scroll), 28-32px segmented/pill controls and 20px inline links under the 44px target; mono labels and "Example" tags are low-contrast. Green carries CTA, state and delta meanings.

## Run notes

Headless Chromium viewport slices (desktop 1440x900, six slices; mobile 390x844, truncated after 8 slices, footer not captured). Static frames only: motion not observable (logo strip marquee with pause button, routing line highlights, hero glow, chart and segmented-control interactions unverified). Slices are not perfectly contiguous. Hover/focus, dark mode (theme toggle present), real tap targets and contrast ratios were estimated visually, not measured. Palette and type described in words only, no values recorded.
