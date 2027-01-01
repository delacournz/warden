# @delacour/warden-docs

The public site (Fumadocs + TanStack Start). Pages are `content/docs/**/*.mdx`; the sidebar is each folder's `meta.json`. Readers are developers and AI agents, who get the same pages as Markdown (`/llms.txt`, `<page>.md`).

## Truth

- The code on this branch is the source. Read the source line before you write a command, flag, default, exit code, limit or price. Never take one from another page or from an installed `warden`.
- A fact that lives in code and in docs changes in one commit: the page, `skills/warden/`, `src/lib/llms.ts`, and `public/schemas/` when a JSON shape moves.
- Prices and plan numbers live in `src/lib/pricing.ts`. Pages link to `/pricing` or import from it.
- Output blocks come from a real run, a snapshot or a test fixture.
- Quote an error message exactly as the CLI prints it, so a reader can search for it.

## Page shapes

Pick one per page.

**Task page** (how to do one thing):

1. Frontmatter `title`, `description`. The description is the one-line summary.
2. Opening sentence: what the command does and when to reach for it.
3. `**Result:**` one line stating what the reader has at the end.
4. `## Before you start`: a table of requirement and what it is for. Leave it out when there is none.
5. Numbered steps. Each ends with `**Check:**` and the output to expect.
6. `## Troubleshooting`: a table of message, cause, fix.
7. `## Next`: two or three links.

**Concept page** (what a thing is): one sentence defining it, why it exists, how it behaves, `## What it does not do`, `## Next`.

**Reference page**: synopsis, flag table with a Default column, exit codes, JSON `kind`, examples. One table row per flag; long explanation goes under the table.

## Voice

- Address the reader as "you". Steps start with a verb.
- One idea per sentence. Split a sentence that needs a semicolon.
- Define a term where it first appears on the page and link `/docs/getting-started/glossary`.
- Say what warden does not do in plain words ("iOS simulators need an Apple silicon Mac").
- Use one name per thing: Warden Mac, runner, host, relay, hosted device, golden image. The glossary is the list.
- Code fences carry a language. A file's contents get `title="path/to/file"`.
- Comments go above the MDX block or in frontmatter, never inside JSX markup.

## Tests that read the docs

Run `bun test` here after any content change.

| Test | Fails when |
|---|---|
| `src/lib/doc-links.test.ts` | a `/docs/...` link or `#anchor` in a page, or a docs URL the CLI or skill prints, does not resolve |
| `src/lib/cli-reference.test.ts` | a command or flag in `apps/cli/src/__snapshots__/help.test.ts.snap` is missing from `content/docs/reference/cli.mdx` |
| `src/lib/landing.test.ts` | landing copy names a command, flag, number or file the code does not have |
| `src/lib/llms.test.ts` | the `llms.txt` header drops a command or fact it pins |
| `src/lib/pricing.test.ts`, `privacy.test.ts`, `terms.test.ts` | a price, data claim or term drifts from its source |
| `src/lib/sidebar-title.test.ts`, `e2e-titles.test.ts` | a title or description is too long |
| `apps/cli/src/skill-coverage.test.ts` | the skill misses a command, option or MCP tool |

A moved or renamed page gets an entry in `src/lib/redirects.ts`. `content/docs/releases/index.md` is generated: change `scripts/generate-release-notes.ts`.

## Prices

`src/lib/pricing.snapshot.json` is a copy of the server repo's `packages/billing-catalog/public-prices.json`, and `pricing.test.ts` fails when `pricing.ts` disagrees with it. A price or plan change starts in the server repo: run `bun run prices` there, copy the file here, then change `pricing.ts` until the test passes. Ship the two together.
