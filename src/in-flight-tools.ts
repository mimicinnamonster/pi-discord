/**
 * Tool calls in flight, per channel.
 *
 * The stale-run watchdog needs to tell "silent because a tool is running" from
 * "silent because the run is wedged". A running tool emits no session event, so a
 * non-zero count here is what stops the sweep from aborting a healthy long build.
 *
 * Tracked by the SDK's tool-call id rather than by a counter: a `tool_execution_end`
 * that never arrives (an aborted tool, a throwing extension handler) used to leave a
 * counter above zero forever, and the watchdog then refused to recover that channel
 * for good — the state where a channel is both silent-looking and unrecoverable. With
 * ids, an end removes exactly the call it names, and the start timestamp lets the
 * caller age out an entry that can no longer be trusted.
 *
 * Extracted so tests/in-flight-tools.test.ts can exercise the bookkeeping
 * (src/index.ts itself cannot be imported under test: it validates
 * DISCORD_BOT_TOKEN and calls process.exit at module load).
 */
export class InFlightTools {
	private readonly calls = new Map<string, Map<string, number>>();

	/** Records a call as running. Re-starting the same id restamps it. */
	start(channelId: string, toolCallId: string, at = Date.now()): void {
		const channelCalls = this.calls.get(channelId) ?? new Map<string, number>();
		channelCalls.set(toolCallId, at);
		this.calls.set(channelId, channelCalls);
	}

	/** Records a call as finished. An unknown id is ignored, never subtracted. */
	end(channelId: string, toolCallId: string): void {
		const channelCalls = this.calls.get(channelId);
		if (!channelCalls) return;
		channelCalls.delete(toolCallId);
		if (channelCalls.size === 0) this.calls.delete(channelId);
	}

	/** Drops every call for a channel (turn ended, session recreated). */
	drop(channelId: string): void {
		this.calls.delete(channelId);
	}

	/**
	 * Calls that may still be running: those started less than `maxAgeMs` ago.
	 *
	 * A call older than that has outlived any legitimate tool in this bot, so its
	 * end event is lost and it must no longer make the watchdog refuse.
	 */
	liveCount(channelId: string, maxAgeMs: number, now = Date.now()): number {
		const channelCalls = this.calls.get(channelId);
		if (!channelCalls) return 0;
		let count = 0;
		for (const startedAt of channelCalls.values()) {
			if (now - startedAt < maxAgeMs) count += 1;
		}
		return count;
	}

	/** Every call for a channel, including stale ones (for logging). */
	size(channelId: string): number {
		return this.calls.get(channelId)?.size ?? 0;
	}
}
