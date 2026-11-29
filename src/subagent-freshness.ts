/**
 * Minimal staleness tracking for delegated work.
 *
 * A detached subagent keeps running when the parent turn is interrupted. If a
 * newer user message reached the session after the subagent was spawned, its
 * result describes an older state of the conversation and must not be presented
 * as current without reconciliation by the parent.
 */

export interface DelegationFreshnessTracker {
	noteUserMessage(channelId: string): void;
	noteDelegationStart(channelId: string, toolCallId: string): void;
	/** True when a newer user message arrived after this delegation started. */
	isStaleResult(channelId: string, toolCallId: string): boolean;
}

export function createDelegationFreshnessTracker(): DelegationFreshnessTracker {
	const userSequences = new Map<string, number>();
	const startedAt = new Map<string, number>();

	function key(channelId: string, toolCallId: string): string {
		return `${channelId}\u0000${toolCallId}`;
	}

	return {
		noteUserMessage(channelId) {
			userSequences.set(channelId, (userSequences.get(channelId) ?? 0) + 1);
		},
		noteDelegationStart(channelId, toolCallId) {
			startedAt.set(key(channelId, toolCallId), userSequences.get(channelId) ?? 0);
		},
		isStaleResult(channelId, toolCallId) {
			const id = key(channelId, toolCallId);
			const atStart = startedAt.get(id);
			startedAt.delete(id);
			if (atStart === undefined) return false;
			return (userSequences.get(channelId) ?? 0) > atStart;
		},
	};
}
