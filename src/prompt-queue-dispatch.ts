/**
 * Rules for draining `/queue` prompts without a user message to trigger them.
 *
 * A queued prompt used to be sent only from `agent_end`. Queuing while the
 * channel was idle therefore left it on disk forever: no turn existed to end,
 * so there was no drain. The enqueue path now asks these rules whether it may
 * start a turn itself.
 *
 * Pure and dependency-free so the boundaries are testable: src/index.ts cannot
 * be imported under test.
 */

export interface IdlePromptQueueInput {
	/** `isModelActive()` for the channel's session. */
	modelActive: boolean;
	/** Durable user messages owned by the parked-message replay path. */
	parkedMessages: number;
	/** The channel is rebuilding or a parked-message replay is in flight. */
	recovering: boolean;
	/** Queued-prompt dispatches already starting/serving a turn on this channel. */
	dispatchInFlight: number;
}

export type IdlePromptQueueRefusal =
	| "session-active"
	| "parked-messages"
	| "recovery-in-flight"
	| "dispatch-in-flight";

export interface IdlePromptQueueDecision {
	dispatch: boolean;
	refusal: IdlePromptQueueRefusal | null;
}

/**
 * Decide whether an enqueued prompt may be handed to an idle session now.
 *
 * An active turn must keep its own `agent_end` drain: sending now would race
 * the live run. Parked messages and recovery own delivery for their channel.
 * A queued-prompt dispatch holds its claim until the new turn settles, so the
 * brief window before `isModelActive()` flips must not admit a second prompt.
 */
export function decideIdlePromptQueueDispatch(input: IdlePromptQueueInput): IdlePromptQueueDecision {
	if (input.modelActive) return { dispatch: false, refusal: "session-active" };
	if (input.parkedMessages > 0) return { dispatch: false, refusal: "parked-messages" };
	if (input.recovering) return { dispatch: false, refusal: "recovery-in-flight" };
	if (input.dispatchInFlight > 0) return { dispatch: false, refusal: "dispatch-in-flight" };
	return { dispatch: true, refusal: null };
}

/**
 * A `session-active` refusal needs a bounded recheck. It may be the
 * post-`agent_end` settle window (no second `agent_end` follows), or a bash /
 * retry that emits no agent events at all.
 */
export function needsSettleRecheck(decision: IdlePromptQueueDecision): boolean {
	return !decision.dispatch && decision.refusal === "session-active";
}

export type RecheckWait =
	| "idle" // true agent run: waitForIdle() is the right wake-up
	| "poll" // bash/retry: wait briefly and re-decide
	| "stop"; // dispatched, another owner, or deadline exhausted

/**
 * Choose how the bounded recheck waits. `waitForIdle()` only observes an agent
 * run or compaction, so using it for `isBashRunning`/`isRetrying` would return
 * immediately and consume a one-shot retry without any state change.
 */
export function decideRecheckWait(input: {
	decision: IdlePromptQueueDecision;
	runActive: boolean;
	remainingMs: number;
}): RecheckWait {
	if (input.remainingMs <= 0) return "stop";
	if (input.decision.dispatch || !needsSettleRecheck(input.decision)) return "stop";
	return input.runActive ? "idle" : "poll";
}

/**
 * At most one bounded settle recheck loop per channel, so a burst of /queue
 * commands cannot stack waiters for the same prompt.
 */
export class SettleRecheckTracker {
	private readonly pending = new Set<string>();

	tryBegin(channelId: string): boolean {
		if (this.pending.has(channelId)) return false;
		this.pending.add(channelId);
		return true;
	}

	finish(channelId: string): void {
		this.pending.delete(channelId);
	}
}

interface DispatchClaim {
	/** The exact session instance, not its UUID (a rebuild restores the same UUID). */
	session: object;
	count: number;
}

/**
 * Per-channel claims for queued prompts that have been handed to the session.
 *
 * A claim is taken before the first await and released only when the new turn
 * settles. `agent_end` drains the next prompt independently of this counter:
 * chaining queued prompts must keep working while the previous dispatch is
 * still finishing.
 *
 * Claims are keyed by the session *instance*. A watchdog rebuild restores the
 * same UUID from the transcript, so a late `finally` from the disposed session
 * must never decrement a claim owned by its replacement.
 */
export class QueuedPromptDispatchTracker {
	private readonly claims = new Map<string, DispatchClaim>();

	claim(channelId: string, session: object): void {
		const existing = this.claims.get(channelId);
		// A new session instance supersedes every claim of the disposed one.
		const count = existing?.session === session ? existing.count : 0;
		this.claims.set(channelId, { session, count: count + 1 });
	}

	release(channelId: string, session: object): void {
		const existing = this.claims.get(channelId);
		if (!existing || existing.session !== session) return;
		if (existing.count <= 1) this.claims.delete(channelId);
		else existing.count -= 1;
	}

	inFlight(channelId: string, session: object): number {
		const existing = this.claims.get(channelId);
		return existing?.session === session ? existing.count : 0;
	}

	/** Explicitly drop a disposed session instance's claims during cleanup. */
	forgetSession(channelId: string, session: object): void {
		const existing = this.claims.get(channelId);
		if (existing?.session === session) this.claims.delete(channelId);
	}
}
