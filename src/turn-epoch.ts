/**
 * Per-channel turn epochs.
 *
 * End-of-turn work (hide the typing indicator, drain the prompt queue) must run for
 * the turn that actually ended, and for no other. An interrupt makes the SDK emit
 * the aborted run's `agent_end` late — `abort()` waits on the agent_end drain, which
 * is why the send path only waits for it for a bounded time and then parks the
 * message. That late `agent_end` can therefore land after the next turn already
 * started, and the end-of-turn work would then blank the live turn's indicator for
 * the rest of that turn: the user sees an idle-looking bot that answers their next
 * message with "🛑 Interrupted by user".
 *
 * An epoch is opened by every `agent_start`. An interrupt records the epoch it was
 * issued in plus when it was issued. The next `agent_end` is the interrupted run's
 * exactly when a newer epoch has been opened since — a turn started after the
 * interrupt — and the interrupt is still recent. Both conditions matter:
 *
 *  - no newer epoch: the end belongs to the interrupted run itself and must finish
 *    normally, since it is the only chance to drain the queue for a parked message;
 *  - an old interrupt: the mark describes an end that never arrived, so treating a
 *    started-later turn's end as stale would suppress its end-of-turn work.
 *
 * Extracted as a class so tests/turn-epoch.test.ts can exercise the ordering rules
 * (src/index.ts itself cannot be imported under test: it validates
 * DISCORD_BOT_TOKEN and calls process.exit at module load).
 */
export class TurnEpochs {
	private readonly epochs = new Map<string, number>();
	private readonly interrupts = new Map<string, { epoch: number; at: number }>();

	/** Opens a new turn and returns its epoch. */
	begin(channelId: string): number {
		const epoch = this.current(channelId) + 1;
		this.epochs.set(channelId, epoch);
		return epoch;
	}

	/** The current turn's epoch; 0 before the first turn. */
	current(channelId: string): number {
		return this.epochs.get(channelId) ?? 0;
	}

	/** Records that an abort was issued for whatever turn is running now. */
	noteInterrupt(channelId: string, at = Date.now()): void {
		this.interrupts.set(channelId, { epoch: this.current(channelId), at });
	}

	/**
	 * Whether the turn ending now was superseded by a turn that started after a
	 * recent interrupt. Consumes the mark either way: it describes one `agent_end`.
	 */
	consumeSupersededEnd(channelId: string, windowMs: number, now = Date.now()): boolean {
		const interrupt = this.interrupts.get(channelId);
		if (!interrupt) return false;
		this.interrupts.delete(channelId);
		if (now - interrupt.at >= windowMs) return false;
		return this.current(channelId) > interrupt.epoch;
	}

	/** Drops the channel's epochs (session recreated, shutdown). */
	clear(channelId: string): void {
		this.epochs.delete(channelId);
		this.interrupts.delete(channelId);
	}
}
