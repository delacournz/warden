# R4 visual: argent.swmansion.com (screenshots)

Lens: impeccable Assessment A (design specificity, cognitive load, heuristics), Persuade mode. Source: 10 desktop slices (1440x900), 8 mobile slices (390x844). Brand described in words only; no tokens or assets lifted.

## Desktop (1440) — slice-by-slice walk

- **00 hero.** Pale blue announcement strip with close X, then a large rounded grey "stage" panel (liquid-chrome / polished-metal photo, blurred, desaturated, with a chrome device edge peeking behind). Floating pill nav on the stage (logo with ingot mark, Cloud / E2E / Blog / Docs, GitHub pill "3.4k", black "Get started"). One big dark frosted card: "Created by" Software Mansion logo, centred headline, 3-line subhead. Below it two frosted cards side by side: left a demo video poster (presenter in a studio, outlined "Watch demo" pill), right a terminal chrome (three dots) with the install command, caption under. Cookie-consent modal (bright light-blue "Accept all") sits bottom right and clips the terminal card, covering the install command's right edge. Eye path: headline, subhead, then split between face/video and terminal; nav "Get started" is the only high-contrast button. Density: low-medium, airy, glass-on-metal.
- **01.** Sticky nav turns white pill. "Works with" centred, 8 monochrome-ish harness logos, single row, no labels (several unrecognisable without names). Then a near-black rounded section: "Let your agent take it from here" two-line centred, subhead, then alternating text/image rows begin ("Make it work" chip, "Simulator control").
- **02-03.** Dark section, 3 alternating zig-zag rows (image left/text right, flip, flip). Each row: pill chip (work / right / fast), h2, one dense paragraph. Media are dark screenshots of phone + terminal side by side, tiny and illegible at this size. The middle (Debugging) image renders as an empty dark box in this capture (lazy-load or video not loaded). Large dead space under each paragraph. Density: low; text blocks 5-6 lines.
- **04.** Section ends; light page. "FAQ" centred, narrow column (~900px), accordion: first item open with outlined border, rest grey filled rows with chevrons. 6 questions.
- **05.** Grey rounded section: "Argent helps you build better apps, faster with…" and 5 platform logos (React, Swift, Expo, Android, Flutter) in colour. Immediately followed by "Loved by developers": back to the liquid-chrome photo, two-column masonry of dark translucent tweet-cards with avatar, name, handle, text. Cards fade at top and bottom edges (scroll window).
- **06.** Testimonial masonry continues with faded mask at bottom (internal scroll/marquee, cropped). Then "Latest from the blog" on light grey panel; 3 outlined cards with 16:9 thumbnails (benchmark chart, agent-loop diagram on chrome, three phones with timers), tag chip, title, 2-line clamped excerpt, date / author / read time.
- **07.** "See all posts" text link. Then plain white "We are Software Mansion" agency blurb, black "Contact sales" button (agency lead-gen, off-topic to the install goal).
- **08-09.** Footer: three tinted rounded link-boxes (Argent, Argent E2E, Argent Cloud), each with a big "Compare" column (Argent vs agent-device, Detox, Maestro MCP, mobile-mcp, Appium, Xcode MCP, Android CLI, Codex plugins; Cloud vs BrowserStack, Sauce Labs, Perfecto, etc). ISO 27001 mark, socials, Software Mansion logo, trademark disclaimer. Heavy, but this is the one place competitors are named.

Page rhythm: stage hero (metal) / white / black / white / grey / metal / grey / white / footer. Rounded mega-panels with a 24px-ish inset from viewport edge, large radii throughout. Only two repeating section forms: centred-headline-over-logo-row (x2) and 3-up/zigzag.

## Mobile (390) — reflow, breakage, tap targets, legibility, hero above the fold?

- Reflow is clean: stage panel keeps inset and radius, nav collapses to a pill with hamburger, 8 harness logos wrap 5+3, platform logos wrap 4+1 (orphan Flutter), zig-zag becomes image-then-chip-then-h2-then-paragraph. No horizontal overflow seen.
- **Hero above the fold: headline and subhead yes; install command no.** First slice shows banner, nav, "Created by", h1, 6-line subhead, top of video card. The terminal card with `npx argent@latest init` is pushed to slice 01 under the video; the fold is dominated by the cookie modal (about 25% of the viewport, with a full-width "Accept all"). With the modal present the first mobile view has no CTA at all (the nav only has the hamburger; "Get started" is hidden inside the menu).
- Announcement text is shortened on mobile ("Cloud for Android: join the waitlist"), good adaptive copy.
- Tap targets: FAQ rows ~74px high, full-width, fine. Hamburger ~24px glyph in a larger pill, acceptable. Banner close X is small (~10px glyph, probably under 44px hit area). Floating "COOKIES" tab bottom right covers body text on every slice (overlaps paragraph text in slice 01).
- Legibility: body paragraphs ~16px, left-aligned, fine contrast on the dark section; product screenshots shrink to ~270px wide, so terminal text inside is unreadable (decorative only). Debugging and Profiling images show as blank dark boxes in this capture (lazy media). Testimonial text on the busy chrome photo is secondary-greyed and low contrast in its fade zones.
- Long page on mobile: feature rows each ~700px tall; the section reads as a long scroll with the same 3-part pattern.
- Truncated after 8 slices (ends mid blog cards); footer and Compare grid not verified on mobile.

## Brand read

- **Palette feel:** cool and monochrome. Pale grey / silver / graphite with black and white as the structure, one soft sky-blue accent only in the banner, the consent modal, and links (not in the brand surfaces). The hero and testimonials use a liquid-chrome photograph as the single colour/texture idea, tying to "argent = silver" and the ingot logo. Logos supply the only saturated colour. Premium, cold, slightly luxury-hardware.
- **Type voices:** one family does everything: a friendly geometric humanist sans, medium weight, large and tightly set for headlines, regular for body. Mono only inside the terminal. No serif, no second display voice. Headlines are sentence case, centred, 2 lines max; sizes are clear (h1 ~60px, section h2 ~48px) but the h1 and h2 are close in weight and presence, so hierarchy among sections is flat.
- **Headline accent treatment:** none. No coloured or italic word; accent is carried by chips (grey pill labels "Make it work / right / fast") and the black pill buttons. Emphasis is by scale and placement only.
- **Grid:** centred single column for headings and logo rows; 2-col zig-zag for features; 2-col masonry for testimonials; 3-up for blog; footer as irregular boxes. Container width ~1000-1200px inside wider rounded panels. Consistent large radii and inset panels give a "cards on a canvas" feel.
- **Density:** low. Generous padding, much dead space (especially beside feature media and under feature paragraphs). Footer is the densest area.
- **Imagery:** real photography of polished chrome (ownable, matches the name), a human presenter in the demo poster, product screenshots as phone + terminal side-by-sides. Screenshots are small and low-legibility. The three blog thumbnails are the most conceptual pieces (benchmark bars, agent loop Observe/Decide/Act/Verify, three timed phones) and are better than anything in the main page body.
- **Specificity verdict: mixed, leaning generic structure over distinctive skin.** The chrome texture and ingot logo are ownable and tie to the name; the frosted-glass cards are polished. But section grammar (logo wall, 3 zig-zag features, FAQ accordion, tweet wall, agency blurb) is stock, and nothing visual shows the product concept (lease/isolate/drive a simulator, agent loop). The agent-loop diagram exists only as a blog thumbnail. Swap name and logo and the layout would fit any dev tool.

## First 10 seconds — what a mobile dev understands from the first desktop viewport alone

Gets: tool is called Argent, by Software Mansion, free to start via one `npx` command, it is for "agentic" control/debug/profile of iOS and Android apps, GitHub has 3.4k stars, there is a video. Does not get: what it looks like in use, who it replaces, whether it is MCP or CLI (subhead lists outcomes but not the mechanism), how it differs from other tools, that Android works today (banner talks about Android Cloud). The face on the video poster and the vague "Watch demo" invite a click but reveal nothing of the product. Install command is visible but partially covered by the cookie modal at this viewport. Message lands as "AI-for-mobile-dev toolkit, credible author"; not "what exactly".

## Patterns worth borrowing for structure (not look)

- Install command card in the hero beside a demo-video card (two entry doors: do it now or watch first). Put the command above the video on mobile, which argent does not.
- GitHub star count as a pill inside the nav next to the primary CTA: proof is reachable in every viewport.
- Persistent per-product "Compare" columns in the footer: one page per rival (Argent vs X), indexable, honest SEO and objection handling without bloating the home page.
- Blog cards with concept thumbnails (benchmark bars, loop diagram) as the evidence layer; for warden, lift this proof to the main body instead of the footer of the page.
- Chip-label plus h2 plus one paragraph per capability (verb arc "work / right / fast") as a quick-scan outline; pair with a legible, cropped product shot.

## Problems

- **P1: Product media is unreadable and incomplete.** Feature screenshots are small, dark-on-dark, and two of three show as blank boxes in capture; on mobile they are ~270px wide. The page never shows the product concept clearly, so the best "how it works" visual lives in a blog thumbnail.
- **P1: Mobile first screen has no CTA and no install command.** Cookie modal takes a quarter of the fold, the nav has no "Get started" on mobile, and the terminal card is pushed below the video. On desktop the same modal also covers the install command's right edge.
- **P2: Generic section grammar and low density.** Two logo-strip bands, large dead space beside features, tweet-wall in a cropped fade window (content truncated, hard to read), agency blurb and "Contact sales" before the footer with no closing install CTA. Peak-end: ends on agency lead-gen, not the product action.
- **P3: Flat typographic hierarchy and small a11y risks.** One family, near-identical h1/h2 presence; tiny close X; logo row without labels; low-contrast greyed tweet text over a busy photo; floating COOKIES tab overlaps content on every slice.

### Heuristic and cognitive load (Assessment A, visual state)

Heuristics (Persuade: 7 and 10 n/a): 1 Status 2 (no visible progress or live demo state), 2 Real world 3, 3 Control 3 (banner dismiss, cookie opt-out, FAQ), 4 Consistency 3, 5 Error prevention 2 (consent modal overlaps CTA), 6 Recognition 3 (unlabelled logos), 8 Minimalist 3, 9 Recovery 2. Total 21/32, ~66%. Cognitive load checklist failures: visual hierarchy (flat), single focus on mobile (modal + banner + hero), working memory (feature media unreadable). 3 failures: moderate.

## Run notes

- Headless Chromium; page needed `load` not `networkidle` (analytics/embeds keep the network busy).
- Motion not observable (stills only): the testimonial window looks like an auto-scrolling/masked marquee, nav changes from translucent-on-hero to white-on-scroll (seen in slices 00 vs 01), demo video and lazy media state unknown. Blank Debugging/Profiling media is probably lazy-load or video that had not painted, not necessarily a live bug.
- Cookie modal (consent) and floating COOKIES tab were captured over content; they distort the first-viewport read on both sizes.
- Mobile truncated after 8 slices (to blog cards); no mobile footer, no hover/focus/open-accordion states, no dark-mode check.
