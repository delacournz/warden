package nz.co.delacour.warden.uiad;

import android.os.Build;
import android.view.View;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayDeque;

/**
 * Announcements and live-region changes the accessibility event stream carries, kept in a ring buffer so a host can
 * ask "what was announced since cursor N". No screen reader is needed: UiAutomation receives the events either way.
 * Fed from {@link Uia}'s event listener (this class never replaces it, so settle's event stream is untouched).
 */
final class A11yEvents {
	static final int CAPACITY = 200;
	/** `AccessibilityEvent.CONTENT_CHANGE_TYPE_TEXT` (API 19) */
	private static final int CONTENT_CHANGE_TEXT = 0x2;
	/** how far up from the changed node a live region is looked for */
	private static final int LIVE_REGION_DEPTH = 8;

	private static final class Entry {
		final long seq;
		final String kind;
		final String text;
		final long at;
		/** "polite" | "assertive" for a live-region change, null otherwise */
		final String politeness;

		Entry(long seq, String kind, String text, long at, String politeness) {
			this.seq = seq;
			this.kind = kind;
			this.text = text;
			this.at = at;
			this.politeness = politeness;
		}
	}

	/** Writes one node as the snapshot's node JSON (no children); supplied by {@link Uia}. */
	interface NodeWriter {
		String write(AccessibilityNodeInfo node);
	}

	private final ArrayDeque<Entry> buffer = new ArrayDeque<Entry>();
	private long cursor = 0;
	/** accessibility-focus moves (TalkBack or a `srFocus`), a ring of their own so the announcement stream stays as it was */
	private final ArrayDeque<Entry> focusBuffer = new ArrayDeque<Entry>();
	private long focusCursor = 0;
	private final NodeWriter writer;

	A11yEvents(NodeWriter writer) {
		this.writer = writer;
	}

	/** Look at one event; buffers it when it is an announcement or a live-region text change. */
	void onEvent(AccessibilityEvent event) {
		try {
			int type = event.getEventType();
			if (type == AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED) {
				focus(event);
			} else if (type == AccessibilityEvent.TYPE_ANNOUNCEMENT) {
				String text = join(event.getText());
				if (text.isEmpty() && event.getContentDescription() != null) text = event.getContentDescription().toString();
				add("announcement", text);
			} else if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED && (event.getContentChangeTypes() & CONTENT_CHANGE_TEXT) != 0) {
				liveRegion(event);
			}
		} catch (Throwable t) {
			Main.log("debug", "a11y event skipped: " + t);
		}
	}

	private void focus(AccessibilityEvent event) {
		AccessibilityNodeInfo source = event.getSource();
		if (source == null || writer == null) return;
		addFocus(writer.write(source));
	}

	synchronized void addFocus(String nodeJson) {
		focusCursor++;
		focusBuffer.addLast(new Entry(focusCursor, "focus", nodeJson, System.currentTimeMillis(), null));
		while (focusBuffer.size() > CAPACITY) focusBuffer.removeFirst();
	}

	/**
	 * `{events:[{node,at}], cursor, lost?}`: focus moves after `since`, each with the focused node as the snapshot
	 * writes it (no children), same cursor rules as {@link #json}.
	 */
	synchronized String focusJson(long since) {
		StringBuilder sb = new StringBuilder("{\"events\":[");
		boolean firstEvent = true;
		long oldest = focusBuffer.isEmpty() ? focusCursor + 1 : focusBuffer.peekFirst().seq;
		for (Entry e : focusBuffer) {
			if (e.seq <= since) continue;
			if (!firstEvent) sb.append(',');
			firstEvent = false;
			sb.append("{\"node\":").append(e.text).append(",\"at\":").append(e.at).append('}');
		}
		sb.append("],\"cursor\":").append(focusCursor);
		if (since + 1 < oldest && focusCursor > since) sb.append(",\"lost\":true");
		sb.append('}');
		return sb.toString();
	}

	private void liveRegion(AccessibilityEvent event) {
		AccessibilityNodeInfo source = event.getSource();
		if (source == null) return;
		AccessibilityNodeInfo node = source;
		boolean live = false;
		int mode = 0;
		for (int depth = 0; node != null && depth < LIVE_REGION_DEPTH; depth++) {
			mode = node.getLiveRegion();
			if (mode != 0) {
				live = true;
				break;
			}
			node = node.getParent();
		}
		if (!live) return;
		String text = firstNonEmpty(source.getText(), source.getContentDescription());
		if (text.isEmpty()) text = join(event.getText());
		if (text.isEmpty() && node != null) text = firstNonEmpty(node.getText(), node.getContentDescription());
		add("live-region", text, politenessOf(mode));
	}

	/** `ACCESSIBILITY_LIVE_REGION_POLITE` (1) / `ASSERTIVE` (2); any other mode has no politeness */
	private static String politenessOf(int liveRegion) {
		if (liveRegion == View.ACCESSIBILITY_LIVE_REGION_POLITE) return "polite";
		if (liveRegion == View.ACCESSIBILITY_LIVE_REGION_ASSERTIVE) return "assertive";
		return null;
	}

	private static String firstNonEmpty(CharSequence a, CharSequence b) {
		if (a != null && a.length() > 0) return a.toString();
		if (b != null && b.length() > 0) return b.toString();
		return "";
	}

	private static String join(java.util.List<CharSequence> parts) {
		StringBuilder sb = new StringBuilder();
		if (parts == null) return "";
		for (CharSequence part : parts) {
			if (part == null || part.length() == 0) continue;
			if (sb.length() > 0) sb.append(' ');
			sb.append(part);
		}
		return sb.toString();
	}

	synchronized void add(String kind, String text) {
		add(kind, text, null);
	}

	synchronized void add(String kind, String text, String politeness) {
		if (text == null || text.isEmpty()) return;
		cursor++;
		buffer.addLast(new Entry(cursor, kind, text, System.currentTimeMillis(), politeness));
		while (buffer.size() > CAPACITY) buffer.removeFirst();
	}

	/**
	 * `{events:[{kind,text,politeness?,at}], cursor, lost?}`: events after `since` (0 = from the start); `cursor` is the value to
	 * pass next time; `politeness` ("polite" | "assertive") is only on a live-region event whose region has one; `lost` is true when the ring overwrote events the caller never saw.
	 */
	synchronized String json(long since) {
		StringBuilder sb = new StringBuilder("{\"events\":[");
		boolean firstEvent = true;
		long oldest = buffer.isEmpty() ? cursor + 1 : buffer.peekFirst().seq;
		for (Entry e : buffer) {
			if (e.seq <= since) continue;
			if (!firstEvent) sb.append(',');
			firstEvent = false;
			sb.append("{\"kind\":");
			Json.str(sb, e.kind);
			sb.append(",\"text\":");
			Json.str(sb, e.text);
			if (e.politeness != null) {
				sb.append(",\"politeness\":");
				Json.str(sb, e.politeness);
			}
			sb.append(",\"at\":").append(e.at).append('}');
		}
		sb.append("],\"cursor\":").append(cursor);
		if (since + 1 < oldest && cursor > since) sb.append(",\"lost\":true");
		sb.append('}');
		return sb.toString();
	}
}
