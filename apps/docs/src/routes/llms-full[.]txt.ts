import { createFileRoute } from "@tanstack/react-router";
import { inFullText } from "@/lib/llms";
import { getLLMText, source } from "@/lib/source";

export const Route = createFileRoute("/llms-full.txt")({
	server: {
		handlers: {
			GET: async () => {
				const scan = source
					.getPages()
					.filter((page) => inFullText(page.url))
					.map(getLLMText);
				const scanned = await Promise.all(scan);
				return new Response(scanned.join("\n\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
			},
		},
	},
});
