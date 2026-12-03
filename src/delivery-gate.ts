/**
 * Per-channel delivery serialization.
 *
 * Two prompts in the same Discord channel must not branch or append to the pi
 * session tree concurrently: `branch()` moves the leaf pointer, so a second
 * prompt arriving mid-turn would branch from the first turn's pre-turn tip and
 * leave the first turn's remaining entries on a stale path.
 *
 * The gate is bounded on the interrupt path: a wedged run must not block the
 * next user message forever. When acquisition times out the caller parks the
 * message for replay instead of delivering it into a contended session.
 */

export type InternalSendOutcome =
	| { kind: "settled" }
	| { kind: "busy" }
	| { kind: "rejected"; error: unknown };

/**
 * Resolve a gated internal send to the outcome callers act on.
 *
 * Only a settled send means the prompt reached the session. A contended slot
 * or a rejected send must stay retryable, so neither counts as acceptance.
 */
export async function resolveInternalSend<T>(
	outcome: Promise<{ acquired: true; value: T } | { acquired: false }>
): Promise<InternalSendOutcome> {
	try {
		const result = await outcome;
		return result.acquired ? { kind: "settled" } : { kind: "busy" };
	} catch (error) {
		return { kind: "rejected", error };
	}
}

/** Whether a channel's slot is held, and for how long, for recovery logging. */
export interface ChannelDeliveryGateSnapshot {
	busy: boolean;
	/** Milliseconds the current holder has owned the slot; 0 when idle. */
	heldForMs: number;
}

export interface ChannelDeliveryGate {
	/**
	 * Wait at most `timeoutMs`; when the slot cannot be acquired in time the
	 * result is `{ acquired: false }` and `work` is not called. The slot is held
	 * until `work` settles, so callers whose work can wedge must bound it
	 * themselves (and cancel the underlying operation on timeout).
	 */
	tryRun<T>(
		channelId: string,
		timeoutMs: number,
		work: () => Promise<T>
	): Promise<{ acquired: true; value: T } | { acquired: false }>;

	/**
	 * Drop a channel's slot without waiting for its holder to release.
	 *
	 * Recovery-only escape hatch. When the holder belongs to a session that has
	 * been disposed, it can never release on its own: its release runs in a
	 * `finally` that is waiting on the settle path the disposal abandoned, and
	 * that path waits on an `agent_end` drain that a detached subagent run can
	 * hold open indefinitely. Without this the channel stays dead after a
	 * recovery - every new prompt parks and every replay fails - even though
	 * nothing the bot can reach still owns the slot.
	 *
	 * Safe against that abandoned holder: `release` is idempotent, and cleanup
	 * only deletes the tail entry it installed, so a late release cannot evict
	 * the slot a newer holder is using.
	 */
	reset(channelId: string): void;

	/** Current holder state, for the recovery snapshot. */
	snapshot(channelId: string): ChannelDeliveryGateSnapshot;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	timer.unref?.();
}

export function createChannelDeliveryGate(): ChannelDeliveryGate {
	const tails = new Map<string, Promise<void>>();
	/**
	 * When each channel's slot was actually handed to a holder, keyed by a token
	 * that identifies the holder. The token, not the timestamp, is the identity:
	 * two holders can claim in the same millisecond.
	 */
	const busySince = new Map<string, { token: object; since: number }>();

	function nextSlot(channelId: string): {
		previous: Promise<void>;
		chained: Promise<void>;
		release: () => void;
	} {
		const previous = tails.get(channelId) ?? Promise.resolve();
		let release!: () => void;
		const tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = previous.then(() => tail);
		tails.set(channelId, chained);
		return { previous, chained, release };
	}

	function cleanup(channelId: string, chained: Promise<void>): void {
		if (tails.get(channelId) === chained) tails.delete(channelId);
	}

	return {
		async tryRun(channelId, timeoutMs, work) {
			const slot = nextSlot(channelId);
			const acquired = await Promise.race([
				slot.previous.then(() => true),
				new Promise<boolean>((resolve) => {
					const timer = setTimeout(() => resolve(false), timeoutMs);
					unrefTimer(timer);
				}),
			]);
			if (!acquired) {
				// Keep the slot occupied until the previous turn actually finishes;
				// releasing it here would let a third prompt race the second one.
				void slot.previous.then(slot.release);
				return { acquired: false };
			}
			// Stamped only for the holder that owns the slot: a caller parked behind a
			// wedged one is not what the recovery snapshot is asking about.
			const token = {};
			busySince.set(channelId, { token, since: Date.now() });
			try {
				return { acquired: true as const, value: await work() };
			} finally {
				slot.release();
				cleanup(channelId, slot.chained);
				// Only the holder that still owns the token clears it: after a reset the
				// token belongs to a newer holder, and this one is abandoned.
				if (busySince.get(channelId)?.token === token) busySince.delete(channelId);
			}
		},

		reset(channelId) {
			tails.delete(channelId);
			busySince.delete(channelId);
		},

		snapshot(channelId) {
			const held = busySince.get(channelId);
			return { busy: held !== undefined, heldForMs: held ? Date.now() - held.since : 0 };
		},
	};
}
