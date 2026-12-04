/**
 * How long one user message may hold its channel's delivery slot.
 *
 * The slot is released only when the send settles, and `sendUserMessage()`
 * settles after `agent_end`, which a detached subagent run can hold open far
 * longer than a turn has any right to last. An unbounded holder pinned the slot
 * forever (every later prompt parked, every replay refused), so the holder is
 * bounded by a clock instead of by trust.
 *
 * Choosing the bound is a trade, and both ends were observed in production:
 *
 * - 900s (the first attempt) was "shorter than never" but far longer than a
 *   user tolerates: 2026-12-04 00:03, one unsettled delivery held the slot
 *   while the next message was answered with "🛑 Interrupted by user", parked,
 *   and then left behind because the replay sweep was itself wedged.
 * - Too short releases the slot mid-turn, which is not destructive (a prompt
 *   arriving during an active run is parked by the admission check, not by the
 *   gate) but it does hand work to the replay path while a healthy turn runs.
 *
 * A few minutes is the compromise: long enough for a real turn with tool calls,
 * short enough that the user's next message is not swallowed.
 */

import { withTimeout } from "./send-queue.ts";

/** Default bound on a user message holding its channel's delivery slot. */
export const DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS = 3 * 60_000;

/** Resolve the configured bound, falling back to the default for junk values. */
export function resolveUserTurnDeliveryTimeoutMs(raw: string | undefined): number {
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS;
}

/** What happened to one user message's delivery slot. */
export type UserTurnDeliveryOutcome =
	/** The send settled inside the budget. */
	| { kind: "settled"; elapsedMs: number }
	/** The budget ran out and the slot was handed back; the run may still drain. */
	| { kind: "released"; elapsedMs: number; error: unknown };

export interface UserTurnDeliveryOptions {
	channelId: string;
	/** Discord message id, so the log line names the delivery that was released. */
	messageId: string;
	timeoutMs: number;
	/** Injectable for tests. */
	now?: () => number;
	/** Injectable for tests; defaults to console.warn. */
	log?: (message: string) => void;
}

/**
 * Deliver one user message under a bounded slot hold.
 *
 * Never rethrows: the run itself belongs to the stall watchdog, which owns
 * abort and recovery for a turn that will not settle. This function's only job
 * is to make sure the slot comes back with a log line an operator can grep.
 */
export async function boundUserTurnDelivery(
	send: () => Promise<void>,
	options: UserTurnDeliveryOptions
): Promise<UserTurnDeliveryOutcome> {
	const now = options.now ?? Date.now;
	const log = options.log ?? ((message: string) => console.warn(message));
	const startedAt = now();
	try {
		await withTimeout(send(), options.timeoutMs, `user message ${options.messageId}`);
		return { kind: "settled", elapsedMs: now() - startedAt };
	} catch (error) {
		const elapsedMs = now() - startedAt;
		log(
			`[${options.channelId}] Delivery for message ${options.messageId} did not settle within ` +
				`${options.timeoutMs}ms - releasing the delivery slot after ` +
				`${Math.round(elapsedMs / 1000)}s; turn still draining: ${String(error)}`
		);
		return { kind: "released", elapsedMs, error };
	}
}
