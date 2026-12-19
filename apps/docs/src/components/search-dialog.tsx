import { useDocsSearch } from "fumadocs-core/search/client";
import { fetchClient } from "fumadocs-core/search/client/fetch";
import {
	SearchDialog,
	SearchDialogClose,
	SearchDialogContent,
	SearchDialogHeader,
	SearchDialogIcon,
	SearchDialogInput,
	SearchDialogList,
	SearchDialogOverlay,
	type SharedProps,
} from "fumadocs-ui/components/dialog/search";
import { type ComponentProps, type ReactElement, useEffect, useMemo, useRef } from "react";
import { track } from "@/lib/analytics/track";

/** Fumadocs does not export its list item type; it is what `onSelect` receives. */
type SelectHandler = NonNullable<ComponentProps<typeof SearchDialog>["onSelect"]>;

/** How long the reader stops typing before a query counts as one search. */
const SETTLE_MS = 800;
const MIN_QUERY = 2;

/**
 * Fumadocs' default search dialog, rebuilt from its own parts so the query is
 * in reach: the default keeps it in internal state, and passing
 * `onSearchChange` through its props replaces its setter rather than
 * observing it.
 *
 * One `search` event per query the reader settles on, not per keystroke: the
 * dialog already queries as they type, and "c", "cl", "cla" are not three
 * searches. It carries the query text and how many pages matched, so a query
 * that finds nothing is the one worth reading.
 *
 * Picking a result (click or Enter) sends `search-select` with the query, the
 * result's URL, its kind (page, heading, text) and its position in the list,
 * so a query whose answer sits at position 6 shows up.
 */
export function TrackedSearchDialog(props: SharedProps): ReactElement {
	const client = useMemo(() => fetchClient(), []);
	const { search, setSearch, query } = useDocsSearch({ client });
	const sent = useRef("");

	useEffect(() => {
		const text = search.trim();
		if (query.isLoading || text.length < MIN_QUERY || text === sent.current) return;

		const results = query.data === "empty" || !query.data ? 0 : query.data.filter((r) => r.type === "page").length;
		const timer = setTimeout(() => {
			sent.current = text;
			track({ name: "search", query: text, results });
		}, SETTLE_MS);

		return () => clearTimeout(timer);
	}, [search, query.isLoading, query.data]);

	const items = query.data !== "empty" ? query.data : null;
	const onSelect: SelectHandler = (item) => {
		if (!("url" in item) || typeof item.url !== "string") return;
		track({
			name: "search-select",
			query: search.trim(),
			url: item.url,
			kind: item.type,
			position: (items?.findIndex((r) => r.id === item.id) ?? -1) + 1,
		});
	};

	return (
		<SearchDialog isLoading={query.isLoading} onSearchChange={setSearch} onSelect={onSelect} search={search} {...props}>
			<SearchDialogOverlay />
			<SearchDialogContent>
				<SearchDialogHeader>
					<SearchDialogIcon />
					<SearchDialogInput />
					<SearchDialogClose />
				</SearchDialogHeader>
				<SearchDialogList items={items} />
			</SearchDialogContent>
		</SearchDialog>
	);
}
