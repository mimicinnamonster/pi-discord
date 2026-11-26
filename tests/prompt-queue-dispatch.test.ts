/**
 * Regression tests for `/queue` on an idle channel.
 *
 * src/index.ts cannot be imported under test, so these exercise the exact
 * decision, claim and recheck helpers the enqueue path and agent_end drain use.
 */

import { describe, it, expect } from "vitest";
import {
	decideIdlePromptQueueDispatch,
	decideRecheckWait,
	needsSettleRecheck,
	QueuedPromptDispatchTracker,
	SettleRecheckTracker,
	type IdlePromptQueueDecision,
	type IdlePromptQueueInput,
	type RecheckWait,
} from "../src/prompt-queue-dispatch.ts";

const CHANNEL = "test-channel";
const LIVE_SESSION = { sessionId: "same-uuid" };

type ChannelState = Omit<IdlePromptQueueInput, "dispatchInFlight">;

const idle: ChannelState = {
	modelActive: false,
	parkedMessages: 0,
	recovering: false,
};

const active: ChannelState = { ...idle, modelActive: true };
const RECHECK_BUDGET_MS = 120_000;

/** Mirrors the dispatch callers and bounded recheck loop in src/index.ts. */
function createRig(session: object = LIVE_SESSION) {
	const queue: string[] = [];
	const delivered: string[] = [];
	const tracker = new QueuedPromptDispatchTracker();
	const rechecks = new SettleRecheckTracker();
	let decision: IdlePromptQueueDecision = { dispatch: true, refusal: null };

	function decide(state: ChannelState): IdlePromptQueueDecision {
		decision = decideIdlePromptQueueDispatch({
			...state,
			dispatchInFlight: tracker.inFlight(CHANNEL, session),
		});
		return decision;
	}

	function send(prompt: string): void {
		tracker.claim(CHANNEL, session);
		delivered.push(prompt);
	}

	function release(): void {
		tracker.release(CHANNEL, session);
	}

	async function enqueue(prompt: string, state: ChannelState): Promise<string> {
		queue.push(prompt);
		const current = decide(state);
		if (current.dispatch) {
			const next = queue.shift();
			if (next) send(next);
			return "dispatch";
		}
		if (needsSettleRecheck(current) && rechecks.tryBegin(CHANNEL)) return "recheck";
		return "wait";
	}

	/** finishChannelTurn drains one prompt even while an earlier claim is held. */
	async function agentEnd(): Promise<void> {
		const next = queue.shift();
		if (next) send(next);
	}

	/**
	 * One bounded recheck step: choose idle/poll from the real state, then
	 * re-decide after the wait. The claim stays pending until dispatch or stop.
	 */
	async function recheckStep(
		state: ChannelState,
		runActive: boolean,
		remainingMs = RECHECK_BUDGET_MS
	): Promise<RecheckWait | "dispatch"> {
		const wait = decideRecheckWait({ decision, runActive, remainingMs });
		if (wait === "stop") {
			rechecks.finish(CHANNEL);
			return "stop";
		}
		const nextDecision = decide(state);
		if (nextDecision.dispatch) {
			const next = queue.shift();
			if (next) send(next);
			rechecks.finish(CHANNEL);
			return "dispatch";
		}
		return wait;
	}

	return { queue, delivered, tracker, rechecks, enqueue, agentEnd, recheckStep, release };
}

describe("idle /queue dispatch", () => {
	it("dispatches a queued prompt immediately when nothing is running", async () => {
		const rig = createRig();

		expect(await rig.enqueue("Summarize the thread", idle)).toBe("dispatch");

		expect(rig.delivered).toEqual(["Summarize the thread"]);
		expect(rig.queue).toEqual([]);
		expect(rig.tracker.inFlight(CHANNEL, LIVE_SESSION)).toBe(1);
	});

	it("leaves prompts queued during a turn and chains them on agent_end while claims are held", async () => {
		const rig = createRig();

		await rig.enqueue("first", active);
		await rig.enqueue("second", active);
		expect(rig.delivered).toEqual([]);
		expect(rig.queue).toEqual(["first", "second"]);

		// Both agent_end drains happen before either dispatch settles.
		await rig.agentEnd();
		expect(rig.delivered).toEqual(["first"]);
		expect(rig.tracker.inFlight(CHANNEL, LIVE_SESSION)).toBe(1);

		await rig.agentEnd();
		expect(rig.delivered).toEqual(["first", "second"]);
		expect(rig.tracker.inFlight(CHANNEL, LIVE_SESSION)).toBe(2);

		rig.release();
		rig.release();
		expect(rig.tracker.inFlight(CHANNEL, LIVE_SESSION)).toBe(0);
	});

	it("does not dispatch twice while the new turn is still settling", async () => {
		const rig = createRig();

		await rig.enqueue("first", idle);
		expect(await rig.enqueue("second", idle)).toBe("wait");

		expect(rig.delivered).toEqual(["first"]);
		expect(rig.queue).toEqual(["second"]);
		await rig.agentEnd();
		expect(rig.delivered).toEqual(["first", "second"]);
	});

	it("dispatches a prompt queued in the post-agent_end settle window after idle", async () => {
		const rig = createRig();

		expect(await rig.enqueue("queued in settle window", active)).toBe("recheck");
		expect(rig.delivered).toEqual([]);
		expect(rig.rechecks.tryBegin(CHANNEL)).toBe(false); // only one loop pending

		rig.release(); // the old turn settled
		expect(await rig.recheckStep(idle, true)).toBe("dispatch");
		expect(rig.delivered).toEqual(["queued in settle window"]);
		expect(rig.queue).toEqual([]);
	});

	it("keeps waiting through settle while the agent run is still active", async () => {
		const rig = createRig();

		await rig.enqueue("waiting for settle", active);
		expect(await rig.recheckStep(active, true)).toBe("idle");
		expect(rig.delivered).toEqual([]);
		expect(await rig.recheckStep(idle, true)).toBe("dispatch");
		expect(rig.delivered).toEqual(["waiting for settle"]);
	});

	it("polls instead of waitForIdle while a bash command holds the session active", async () => {
		const rig = createRig();
		const bashActive = { ...idle, modelActive: true }; // isBashRunning, not isStreaming

		expect(await rig.enqueue("after bash", bashActive)).toBe("recheck");
		// waitForIdle() would return immediately here; the loop must poll instead.
		expect(await rig.recheckStep(bashActive, false)).toBe("poll");
		expect(rig.delivered).toEqual([]);
		expect(await rig.recheckStep(idle, false)).toBe("dispatch");
		expect(rig.delivered).toEqual(["after bash"]);
	});

	it("stops the recheck loop at the 120s deadline without dispatching", async () => {
		const rig = createRig();

		await rig.enqueue("never idle", active);
		expect(await rig.recheckStep(active, true, 0)).toBe("stop");
		expect(rig.delivered).toEqual([]);
		expect(rig.queue).toEqual(["never idle"]);
		expect(rig.rechecks.tryBegin(CHANNEL)).toBe(true); // loop released its slot
		rig.rechecks.finish(CHANNEL);
	});

	it("stops the bash poll at the deadline too", () => {
		const decision = decideIdlePromptQueueDispatch({ ...active, dispatchInFlight: 0 });
		expect(decideRecheckWait({ decision, runActive: false, remainingMs: 0 })).toBe("stop");
	});
});

describe("QueuedPromptDispatchTracker", () => {
	it("ignores a late release from a rebuilt session with the same UUID", () => {
		const tracker = new QueuedPromptDispatchTracker();
		const disposed = { sessionId: "same-uuid" };
		const rebuilt = { sessionId: "same-uuid" };

		tracker.claim(CHANNEL, disposed);
		expect(tracker.inFlight(CHANNEL, disposed)).toBe(1);
		expect(tracker.inFlight(CHANNEL, rebuilt)).toBe(0);

		// A late finally from the disposed instance must not touch the new claim.
		tracker.release(CHANNEL, disposed);
		tracker.claim(CHANNEL, rebuilt);
		tracker.release(CHANNEL, disposed);
		expect(tracker.inFlight(CHANNEL, rebuilt)).toBe(1);

		tracker.forgetSession(CHANNEL, rebuilt);
		expect(tracker.inFlight(CHANNEL, rebuilt)).toBe(0);
	});

	it("lets a recreated session dispatch despite a wedged old claim", async () => {
		const disposed = { sessionId: "same-uuid" };
		const rebuilt = { sessionId: "same-uuid" };
		const rig = createRig(rebuilt);
		const stale = new QueuedPromptDispatchTracker();
		stale.claim(CHANNEL, disposed);

		const decision = decideIdlePromptQueueDispatch({
			...idle,
			dispatchInFlight: stale.inFlight(CHANNEL, rebuilt),
		});
		expect(decision).toEqual({ dispatch: true, refusal: null });
		expect(await rig.enqueue("after recovery", idle)).toBe("dispatch");
		expect(rig.delivered).toEqual(["after recovery"]);
	});
});

describe("decideIdlePromptQueueDispatch", () => {
	function decisionInput(state: ChannelState): IdlePromptQueueInput {
		return { ...state, dispatchInFlight: 0 };
	}

	it("waits for the active state instead of racing it", () => {
		expect(decideIdlePromptQueueDispatch(decisionInput(active))).toEqual({
			dispatch: false,
			refusal: "session-active",
		});
		expect(needsSettleRecheck(decideIdlePromptQueueDispatch(decisionInput(active)))).toBe(true);
	});

	it("leaves parked messages to the replay path", () => {
		expect(decideIdlePromptQueueDispatch(decisionInput({ ...idle, parkedMessages: 1 }))).toEqual({
			dispatch: false,
			refusal: "parked-messages",
		});
	});

	it("leaves recovery and replay in flight alone", () => {
		expect(decideIdlePromptQueueDispatch(decisionInput({ ...idle, recovering: true }))).toEqual({
			dispatch: false,
			refusal: "recovery-in-flight",
		});
	});

	it("refuses while another queued prompt is starting a turn", () => {
		const decision = decideIdlePromptQueueDispatch({ ...decisionInput(idle), dispatchInFlight: 1 });
		expect(decision).toEqual({ dispatch: false, refusal: "dispatch-in-flight" });
		expect(needsSettleRecheck(decision)).toBe(false);
	});

	it("dispatches only when nothing owns the channel", () => {
		expect(decideIdlePromptQueueDispatch(decisionInput(idle))).toEqual({ dispatch: true, refusal: null });
	});
});
