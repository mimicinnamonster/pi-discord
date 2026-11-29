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
	/**
	 * True when a newer user message arrived after this delegation started.
	 * Does not consume the record: several consumers may need the same decision.
	 */
	isStaleResult(channelId: string, toolCallId: string): boolean;
	/** Drop the record once the stale result has been handled. */
	forgetDelegationResult(channelId: string, toolCallId: string): void;
	/** Suppress the rest of a turn whose detached result arrived stale. */
	suppressTurn(channelId: string): void;
	isTurnSuppressed(channelId: string): boolean;
}

/** Bound bookkeeping for long-lived channels; oldest delegation wins are dropped. */
const MAX_TRACKED_DELEGATIONS = 1000;

export function createDelegationFreshnessTracker(): DelegationFreshnessTracker {
	const userSequences = new Map<string, number>();
	const startedAt = new Map<string, number>();
	const suppressedTurns = new Set<string>();

	function key(channelId: string, toolCallId: string): string {
		return `${channelId}\u0000${toolCallId}`;
	}

	return {
		noteUserMessage(channelId) {
			userSequences.set(channelId, (userSequences.get(channelId) ?? 0) + 1);
			// A newer user message starts the current turn; old stale output no
			// longer speaks for it.
			suppressedTurns.delete(channelId);
		},
		noteDelegationStart(channelId, toolCallId) {
			const id = key(channelId, toolCallId);
			if (!startedAt.has(id) && startedAt.size >= MAX_TRACKED_DELEGATIONS) {
				const oldest = startedAt.keys().next().value;
				if (oldest !== undefined) startedAt.delete(oldest);
			}
			startedAt.set(id, userSequences.get(channelId) ?? 0);
		},
		isStaleResult(channelId, toolCallId) {
			const atStart = startedAt.get(key(channelId, toolCallId));
			if (atStart === undefined) return false;
			return (userSequences.get(channelId) ?? 0) > atStart;
		},
		forgetDelegationResult(channelId, toolCallId) {
			startedAt.delete(key(channelId, toolCallId));
		},
		suppressTurn(channelId) {
			suppressedTurns.add(channelId);
		},
		isTurnSuppressed(channelId) {
			return suppressedTurns.has(channelId);
		},
	};
}
