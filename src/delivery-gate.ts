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

export interface ChannelDeliveryGate {
	/** Wait indefinitely for this channel's turn and run `work` exclusively. */
	run<T>(channelId: string, work: () => Promise<T>): Promise<T>;
	/**
	 * Wait at most `timeoutMs`; when the slot cannot be acquired in time the
	 * result is `{ acquired: false }` and `work` is not called.
	 */
	tryRun<T>(
		channelId: string,
		timeoutMs: number,
		work: () => Promise<T>
	): Promise<{ acquired: true; value: T } | { acquired: false }>;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	timer.unref?.();
}

export function createChannelDeliveryGate(): ChannelDeliveryGate {
	const tails = new Map<string, Promise<void>>();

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
		async run(channelId, work) {
			const slot = nextSlot(channelId);
			await slot.previous;
			try {
				return await work();
			} finally {
				slot.release();
				cleanup(channelId, slot.chained);
			}
		},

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
			try {
				return { acquired: true as const, value: await work() };
			} finally {
				slot.release();
				cleanup(channelId, slot.chained);
			}
		},
	};
}
