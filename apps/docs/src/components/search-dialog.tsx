import { useFetchSearch } from "fumadocs-core/search/client";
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
import { type ComponentProps, type ReactElement, useEffect, useRef } from "react";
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
	const searchState = useFetchSearch();
	const { search, isLoading, data } = searchState;
	const sent = useRef("");

	useEffect(() => {
		const text = search.trim();
		if (isLoading || text.length < MIN_QUERY || text === sent.current || data?.query !== search) return;

		const results = data.items.filter((item) => item.type === "page").length;
		const timer = setTimeout(() => {
			sent.current = text;
			track({ name: "search", query: text, results });
		}, SETTLE_MS);

		return () => clearTimeout(timer);
	}, [search, isLoading, data]);

	const onSelect: SelectHandler = (item) => {
		if (!("url" in item) || typeof item.url !== "string") return;
		// The list the dialog renders and arrow-keys through: each table row is its own entry.
		const rows = data?.items.flatMap((r) => (r.type === "table" ? r.rows : [r]));
		track({
			name: "search-select",
			query: search.trim(),
			url: item.url,
			kind: item.type,
			position: (rows?.findIndex((r) => r.id === item.id) ?? -1) + 1,
		});
	};

	return (
		<SearchDialog {...searchState} onSelect={onSelect} {...props}>
			<SearchDialogOverlay />
			<SearchDialogContent>
				<SearchDialogHeader>
					<SearchDialogIcon />
					<SearchDialogInput />
					<SearchDialogClose />
				</SearchDialogHeader>
				<SearchDialogList />
			</SearchDialogContent>
		</SearchDialog>
	);
}
