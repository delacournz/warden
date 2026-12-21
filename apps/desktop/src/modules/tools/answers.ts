import type { DeviceConditions } from "../../core/api/conditions.types.ts";

/**
 * Every `conditions` line as it arrives, for whoever tracks frames in flight (`useToolsBridge`). React state keeps only
 * the last of several lines that land before a render, so settling from state would leave an earlier answer's set
 * laid over the device; this hands each line on, in order.
 */
export type Answers = {
	publish(conditions: DeviceConditions): void;
	/** returns the unsubscribe */
	subscribe(listener: (conditions: DeviceConditions) => void): () => void;
};

export function createAnswers(): Answers {
	const listeners = new Set<(conditions: DeviceConditions) => void>();
	return {
		publish(conditions) {
			for (const listener of listeners) listener(conditions);
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
