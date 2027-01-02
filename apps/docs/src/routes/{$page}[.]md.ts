import { createFileRoute } from "@tanstack/react-router";
import { pageMarkdown } from "@/lib/page-markdown";

/** `/index.md`, `/pricing.md`, `/privacy.md` and `/terms.md`: the pages outside the docs, as Markdown. */
export const Route = createFileRoute("/{$page}.md")({
	server: {
		handlers: {
			GET: ({ params }) => pageMarkdown(params.page),
		},
	},
});
