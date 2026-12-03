import { describe, it, expect } from "vitest";
import {
	createWakeAttemptLedger,
	deliverWakePrompt,
	type WakeDeliveryOptions,
} from "../src/orphan-wake-delivery.ts";

/** Minimal stand-in for a session: `send()` settles at "agent_end", not at delivery. */
function createHarness() {
	const observers = new Set<() => void>();
	let sendCalls = 0;
	return {
		observers,
		sendCalls: () => sendCalls,
		observeTurnStart: (observer: () => void) => {
			observers.add(observer);
			return () => observers.delete(observer);
		},
		/** The session took the prompt: the user message reached the transcript. */
		startTurn: () => {
			for (const observer of [...observers]) {
				observers.delete(observer);
				observer();
			}
		},
		nextSend: () => {
			sendCalls += 1;
		},
	};
}

function deferred() {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Sleeps only when the code actually asks for one, so tests never wait on timers. */
function immediateSleep(): (ms: number) => Promise<void> {
	return () => new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function options(
	observeTurnStart: WakeDeliveryOptions["observeTurnStart"],
	overrides: Partial<WakeDeliveryOptions> = {}
): WakeDeliveryOptions {
	return {
		deliveryWindowMs: 30_000,
		turnBudgetMs: 15 * 60_000,
		observeTurnStart,
		sleep: immediateSleep(),
		...overrides,
	};
}

describe("orphan wake delivery", () => {
	it("reports a settled turn as settled", async () => {
		const harness = createHarness();
		const outcome = await deliverWakePrompt(async () => {}, options(harness.observeTurnStart));

		expect(outcome).toEqual({ kind: "settled" });
		// No lingering watcher once the prompt is accounted for.
		expect(harness.observers.size).toBe(0);
	});

	it("counts a wake that started a turn but never settled as delivered", async () => {
		// The production loop: sendUserMessage() outlives its budget, yet the
		// prompt is in the transcript. Retrying it re-injects the same wake.
		const harness = createHarness();
		const send = deferred();
		const pending = deliverWakePrompt(
			() => {
				harness.nextSend();
				harness.startTurn();
				return send.promise;
			},
			options(harness.observeTurnStart, { turnBudgetMs: 5 })
		);

		const outcome = await pending;
		expect(outcome.kind).toBe("started");
		expect(harness.sendCalls()).toBe(1);
	});

	it("reports a send that failed after the turn started as delivered, not retryable", async () => {
		const harness = createHarness();
		const outcome = await deliverWakePrompt(
			() => {
				harness.startTurn();
				return Promise.reject(new Error("upload aborted"));
			},
			options(harness.observeTurnStart)
		);

		expect(outcome.kind).toBe("started");
	});

	it("keeps a failure with no turn behind it retryable", async () => {
		const harness = createHarness();
		const error = new Error("session retired");
		const outcome = await deliverWakePrompt(
			() => Promise.reject(error),
			options(harness.observeTurnStart)
		);

		expect(outcome).toEqual({ kind: "undelivered", error });
		expect(harness.observers.size).toBe(0);
	});

	it("gives up on a prompt that never reaches the session", async () => {
		const harness = createHarness();
		const never = deferred();
		const outcome = await deliverWakePrompt(
			() => never.promise,
			options(harness.observeTurnStart, { deliveryWindowMs: 5 })
		);

		expect(outcome.kind).toBe("undelivered");
		expect(harness.observers.size).toBe(0);
	});

	it("does not abort a delivered turn when its budget expires", async () => {
		// Aborting a delivered wake is what kept the transcript looking orphaned.
		const harness = createHarness();
		const send = deferred();
		let aborted = false;
		const pending = deliverWakePrompt(
			() => {
				harness.startTurn();
				return send.promise.finally(() => {
					aborted = true;
				});
			},
			options(harness.observeTurnStart, { turnBudgetMs: 5 })
		);

		const outcome = await pending;
		expect(outcome.kind).toBe("started");
		expect(aborted).toBe(false);
	});
});

describe("orphan wake attempt ledger", () => {
	it("allows the first attempt and backs off after a failure", () => {
		const ledger = createWakeAttemptLedger({ maxAttempts: 3, backoffMs: 1_000 });

		expect(ledger.check("notify:1", 0)).toEqual({
			allowed: true,
			attempts: 0,
			readyAt: 0,
			exhausted: false,
		});

		const after = ledger.recordFailure("notify:1", 1_000);
		expect(after).toEqual({ allowed: false, attempts: 1, readyAt: 2_000, exhausted: false });
		expect(ledger.check("notify:1", 1_999).allowed).toBe(false);
		expect(ledger.check("notify:1", 2_000).allowed).toBe(true);
	});

	it("grows the wait with each failed attempt", () => {
		const ledger = createWakeAttemptLedger({ maxAttempts: 3, backoffMs: 1_000 });
		ledger.recordFailure("notify:1", 1_000);
		const second = ledger.recordFailure("notify:1", 5_000);

		expect(second.attempts).toBe(2);
		expect(second.readyAt).toBe(7_000);
	});

	it("stops retrying once the budget is spent", () => {
		const ledger = createWakeAttemptLedger({ maxAttempts: 2, backoffMs: 0 });
		ledger.recordFailure("notify:1", 1_000);
		const spent = ledger.recordFailure("notify:1", 2_000);

		expect(spent.exhausted).toBe(true);
		expect(spent.allowed).toBe(false);
		expect(ledger.check("notify:1", 10_000_000).allowed).toBe(false);
	});

	it("forgets a key that was delivered", () => {
		const ledger = createWakeAttemptLedger({ maxAttempts: 3, backoffMs: 1_000 });
		ledger.recordFailure("notify:1", 1_000);
		ledger.clear("notify:1");

		expect(ledger.size()).toBe(0);
		expect(ledger.check("notify:1", 1_000).allowed).toBe(true);
	});
});
