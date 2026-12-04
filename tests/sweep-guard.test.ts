import { describe, it, expect } from "vitest";

import { createPendingMessageStore } from "../src/pending-messages.ts";
import { createSweepGuard } from "../src/sweep-guard.ts";

describe("createSweepGuard", () => {
	it("starts when the latch is free", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const admission = guard.admit(1_000);
		expect(admission.kind).toBe("started");
		if (admission.kind !== "started") throw new Error("unreachable");
		expect(guard.inFlight(1_000)).toEqual({ generation: admission.generation, startedAt: 1_000, ageMs: 0 });
	});

	it("skips a tick while a young sweep holds the latch", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const first = guard.admit(1_000);
		if (first.kind !== "started") throw new Error("unreachable");

		const second = guard.admit(1_060);
		expect(second).toEqual({ kind: "skipped", generation: first.generation, ageMs: 60 });
	});

	it("abandons a sweep that overruns the ceiling and lets a fresh one start", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const hung = guard.admit(1_000);
		if (hung.kind !== "started") throw new Error("unreachable");

		const takeover = guard.admit(1_101);
		expect(takeover).toEqual({
			kind: "overran",
			generation: hung.generation + 1,
			abandonedGeneration: hung.generation,
			ageMs: 101,
		});
		if (takeover.kind !== "overran") throw new Error("unreachable");
		expect(guard.inFlight(1_101)?.generation).toBe(takeover.generation);
	});

	it("treats the ceiling itself as still inside the budget", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		guard.admit(1_000);
		// Exactly at the ceiling is a slow sweep, not a dead one.
		expect(guard.admit(1_100).kind).toBe("skipped");
		expect(guard.admit(1_101).kind).toBe("overran");
	});

	it("releases the latch when the owning sweep finishes", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const admission = guard.admit(1_000);
		if (admission.kind !== "started") throw new Error("unreachable");

		expect(guard.finish(admission.generation)).toBe("released");
		expect(guard.inFlight(1_010)).toBeUndefined();
		expect(guard.admit(1_010).kind).toBe("started");
	});

	it("does not let an abandoned sweep clear the latch of its replacement", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const hung = guard.admit(1_000);
		if (hung.kind !== "started") throw new Error("unreachable");
		const takeover = guard.admit(1_200);
		if (takeover.kind !== "overran") throw new Error("unreachable");

		// The dead sweep finally returns: it must not free the new sweep's latch.
		expect(guard.finish(hung.generation)).toBe("stale");
		expect(guard.inFlight(1_210)?.generation).toBe(takeover.generation);
		expect(guard.admit(1_210).kind).toBe("skipped");

		// The live sweep still owns it and can release it normally.
		expect(guard.finish(takeover.generation)).toBe("released");
	});

	it("never overruns when the ceiling is not a positive number", () => {
		for (const hardCeilingMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const guard = createSweepGuard({ hardCeilingMs });
			const first = guard.admit(0);
			if (first.kind !== "started") throw new Error("unreachable");
			expect(guard.admit(10_000_000).kind).toBe("skipped");
		}
	});
});

describe("a hung sweep must not stop parked messages from being replayed", () => {
	it("lets the replacement sweep replay what the dead sweep never reached", () => {
		const guard = createSweepGuard({ hardCeilingMs: 100 });
		const store = createPendingMessageStore("/nonexistent/pending.json", {
			log: () => {},
		});
		// The user's question, parked because the delivery slot was busy.
		store.add({
			channelId: "chan",
			discordMessageId: "m-1",
			content: "check how ethical is thinkingmachines",
			queuedAt: 1_000,
			reason: "delivery-gate-busy",
		});

		// Sweep A takes the latch and hangs inside its orphan-wake step.
		const hung = guard.admit(1_000);
		if (hung.kind !== "started") throw new Error("unreachable");
		expect(guard.admit(1_060).kind).toBe("skipped");

		// Production reality: the next tick only *warned* and the message stayed on
		// disk for the rest of the process lifetime. Here the ceiling releases it.
		const takeover = guard.admit(1_101);
		if (takeover.kind !== "overran") throw new Error("unreachable");

		// Sweep B reaches the replay pass that A never got to.
		const replayable = store.forChannel("chan");
		expect(replayable).toHaveLength(1);
		store.remove("chan", replayable[0].discordMessageId);
		expect(store.size()).toBe(0);

		// A finally returns, long after its replacement started: it must not clear
		// the new sweep's latch, or the next tick would overlap sweep B.
		expect(guard.finish(hung.generation)).toBe("stale");
		expect(guard.inFlight(1_102)?.generation).toBe(takeover.generation);
	});
});
