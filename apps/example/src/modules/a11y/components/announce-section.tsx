import { type ReactElement, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text";

/** How many announcements the burst button posts, back to back. */
export const BURST_SIZE = 3;

/** iOS: a queued (polite) announcement; Android has no queue option, so a plain one. */
function announcePolitely(message: string): void {
	if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
	else AccessibilityInfo.announceForAccessibility(message);
}

/**
 * A polite live-region counter with a button that bumps it, a button that announces "Saved" politely, a burst of
 * announcements in one press, and an assertive status line. Android reads `accessibilityLiveRegion`; React Native on
 * iOS has no live regions, so the bump and the status post announcements there: the count plainly, the status plainly
 * too (a plain announcement interrupts: assertive), "Saved" queued (polite).
 */
export function AnnounceSection(): ReactElement {
	const [count, setCount] = useState(0);
	const [status, setStatus] = useState("Status: ok");

	const increment = () => {
		const next = count + 1;
		setCount(next);
		if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(`Count: ${next}`);
	};

	const burst = () => {
		for (let i = 1; i <= BURST_SIZE; i++) AccessibilityInfo.announceForAccessibility(`Burst ${i}`);
	};

	const fail = () => {
		const next = "Error: name required";
		setStatus(next);
		if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(next);
	};

	return (
		<Card>
			<Card.Header>
				<Card.Title accessibilityRole="header">Announcements</Card.Title>
			</Card.Header>
			<Card.Content className="gap-3">
				<Text.Label accessibilityLiveRegion="polite" accessible testID="a11y-counter">
					{`Count: ${count}`}
				</Text.Label>
				<Button onPress={increment} size="lg" testID="a11y-increment" variant="outline">
					Increment
				</Button>
				<Button onPress={() => announcePolitely("Saved")} size="lg" testID="a11y-announce" variant="outline">
					Announce
				</Button>
				<Button onPress={burst} size="lg" testID="a11y-burst" variant="outline">
					Burst
				</Button>
				<Button onPress={fail} size="lg" testID="a11y-assertive" variant="outline">
					Assertive
				</Button>
				<Text.Label accessibilityLiveRegion="assertive" accessible testID="a11y-status">
					{status}
				</Text.Label>
			</Card.Content>
		</Card>
	);
}
