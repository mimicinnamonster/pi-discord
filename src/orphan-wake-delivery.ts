/**
 * Delivery and retry accounting for the orphan-completion wake.
 *
 * The wake injects a prompt into a channel with no user message behind it, so
 * nothing but this watchdog will ever ask for that completion again. Two rules
 * follow, and both were learned from a production loop:
 *
 * 1. A wake prompt that started a turn counts as delivered. `sendUserMessage()`
 *    settles at `agent_end`, not when the prompt reaches the transcript, so a
 *    settle timeout says nothing about delivery. Reading the timeout as "nothing
 *    was queued" re-injected the same wake on every sweep; each retry started a
 *    fresh turn, which spawned fresh background work, which produced a fresh
 *    orphan. Marking delivery on the turn-start signal breaks that cycle.
 * 2. Retries are budgeted. Even with (1) in place, a wake can fail before it is
 *    ever delivered (a busy or retired session), and an unbounded retry against
 *    a persistent failure is a prompt-injection loop rather than a recovery.
 */

import { withTimeout } from "./send-queue.ts";

/** What actually happened to one wake prompt. */
export type WakeDeliveryOutcome =
	/** The turn ran to completion. */
	| { kind: "settled" }
	/** The prompt reached the transcript; the turn is still running or ended late. */
	| { kind: "started"; error?: unknown }
	/** Nothing reached the transcript, so the wake may be retried. */
	| { kind: "undelivered"; error: unknown };

export interface WakeDeliveryOptions {
	/** How long the prompt may take to reach the transcript before it is given up on. */
	deliveryWindowMs: number;
	/** How long a delivered wake turn may run before the slot is handed back. */
	turnBudgetMs: number;
	/**
	 * Watches for the next turn start; returns a function that stops watching.
	 * Resolves the ambiguity in `sendUserMessage()`, so it is not optional.
	 */
	observeTurnStart: (onTurnStart: () => void) => () => void;
	/** Injectable for tests; defaults to an unref'd sleep. */
	sleep?: (ms: number) => Promise<void>;
	/** Injectable for tests; defaults to the send queue's bounded wait. */
	bound?: <T>(task: Promise<T>, timeoutMs: number, label: string) => Promise<T>;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		// A pending window must not keep the process alive during shutdown.
		timer.unref?.();
	});
}

/**
 * Send a wake prompt and report whether it reached the session.
 *
 * Never aborts the turn itself: cancelling a delivered wake is what left the
 * transcript looking orphaned (no assistant message after the notify) and
 * therefore guaranteed the next wake. Deciding that the turn is wedged is the
 * stall watchdog's job, not the delivery path's.
 */
export async function deliverWakePrompt(
	send: () => Promise<void>,
	options: WakeDeliveryOptions
): Promise<WakeDeliveryOutcome> {
	const sleep = options.sleep ?? defaultSleep;
	const bound = options.bound ?? withTimeout;

	let turnStarted = false;
	let resolveTurnStarted!: () => void;
	const turnStart = new Promise<void>((resolve) => {
		resolveTurnStarted = resolve;
	});
	const unobserve = options.observeTurnStart(() => {
		turnStarted = true;
		resolveTurnStarted();
	});

	let failure: unknown;
	const settle = send().then(
		() => ({ kind: "settled" as const }),
		(error: unknown) => {
			failure = error;
			return { kind: "failed" as const };
		}
	);

	try {
		const first = await Promise.race([
			settle,
			turnStart.then(() => ({ kind: "started" as const })),
			sleep(options.deliveryWindowMs).then(() => ({ kind: "window" as const })),
		]);

		if (first.kind === "settled") return { kind: "settled" };

		if (first.kind === "failed") {
			// A send that failed after the transcript took the prompt is still a
			// delivered wake; only a failure with no turn behind it may be retried.
			return turnStarted
				? { kind: "started", error: failure }
				: { kind: "undelivered", error: failure ?? new Error("orphan wake prompt was not delivered") };
		}

		if (first.kind === "started") {
			try {
				await bound(settle, options.turnBudgetMs, "orphan wake turn");
			} catch {
				// The turn outlived even the generous user-turn budget. It is recorded
				// as delivered and left to the stall watchdog: re-injecting it here is
				// the loop this module exists to stop.
			}
			return { kind: "started" };
		}

		return turnStarted
			? { kind: "started" }
			: {
					kind: "undelivered",
					error: new Error(
						`orphan wake prompt did not reach the session within ${options.deliveryWindowMs}ms`
					),
				};
	} finally {
		unobserve();
	}
}

/** Where a wake key stands against its retry budget. */
export interface WakeAttemptVerdict {
	/** Whether this key may be attempted now. */
	allowed: boolean;
	/** Attempts already recorded for the key. */
	attempts: number;
	/** Epoch ms when the backoff allows the next attempt; 0 when allowed now. */
	readyAt: number;
	/** The budget is spent: give up instead of retrying forever. */
	exhausted: boolean;
}

export interface WakeAttemptLedger {
	/** Whether the key may be attempted now, without recording anything. */
	check(key: string, now: number): WakeAttemptVerdict;
	/** Record a failed attempt and report the resulting verdict. */
	recordFailure(key: string, now: number): WakeAttemptVerdict;
	/** Forget a key that was delivered. */
	clear(key: string): void;
	/** Number of keys with recorded failures, for logging. */
	size(): number;
}

export interface WakeAttemptLedgerOptions {
	/** Failed attempts per key before the key is abandoned. */
	maxAttempts: number;
	/** Backoff per recorded attempt; the wait grows linearly with the count. */
	backoffMs: number;
}

export function createWakeAttemptLedger(options: WakeAttemptLedgerOptions): WakeAttemptLedger {
	const failures = new Map<string, { attempts: number; lastFailureAt: number }>();

	function verdict(key: string, now: number): WakeAttemptVerdict {
		const entry = failures.get(key);
		if (!entry) return { allowed: true, attempts: 0, readyAt: 0, exhausted: false };
		const exhausted = entry.attempts >= options.maxAttempts;
		const readyAt = entry.lastFailureAt + options.backoffMs * entry.attempts;
		return {
			allowed: !exhausted && now >= readyAt,
			attempts: entry.attempts,
			readyAt: exhausted ? 0 : readyAt,
			exhausted,
		};
	}

	return {
		check: verdict,
		recordFailure(key, now) {
			const entry = failures.get(key);
			if (entry) {
				entry.attempts += 1;
				entry.lastFailureAt = now;
			} else {
				failures.set(key, { attempts: 1, lastFailureAt: now });
			}
			return verdict(key, now);
		},
		clear(key) {
			failures.delete(key);
		},
		size() {
			return failures.size;
		},
	};
}
