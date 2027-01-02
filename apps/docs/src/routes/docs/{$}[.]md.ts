import { createFileRoute } from "@tanstack/react-router";
import { redirectSlugs } from "@/lib/redirects";
import { markdownHeaders } from "@/lib/seo";
import { decodeMarkdownUrl, encodeMarkdownUrl } from "@/lib/shared";
import { getLLMText, source } from "@/lib/source";

export const Route = createFileRoute("/docs/{$}.md")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				const slugs = decodeMarkdownUrl(params._splat?.split("/") ?? []);
				const page = source.getPage(slugs);
				if (!page) {
					const moved = redirectSlugs(slugs);
					// Relative: behind the host's proxy `request.url` is `http://`, and `Response.redirect` would leak it.
					if (moved) return new Response(null, { status: 301, headers: { Location: encodeMarkdownUrl(moved) } });
					return new Response("Not found\n", {
						status: 404,
						headers: { "Content-Type": "text/plain; charset=utf-8" },
					});
				}

				return new Response(await getLLMText(page), { headers: markdownHeaders(page.slugs) });
			},
		},
	},
});
