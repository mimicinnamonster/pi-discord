import { describe, it, expect } from "vitest";
import { TurnEpochs } from "../src/turn-epoch.ts";

const WINDOW_MS = 5 * 60_000;

describe("turn epochs", () => {
	it("opens a new epoch on every turn", () => {
		const epochs = new TurnEpochs();
		expect(epochs.current("c1")).toBe(0);
		expect(epochs.begin("c1")).toBe(1);
		expect(epochs.begin("c1")).toBe(2);
		expect(epochs.current("c2")).toBe(0);
	});

	it("does not treat an end as superseded without an interrupt", () => {
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(false);
	});

	it("treats the interrupted run's own agent_end as current", () => {
		// The normal case: the abort settles before the next turn starts, so this
		// end is the only chance to hide typing and drain the queue.
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(false);
	});

	it("treats a late agent_end as stale once the next turn started", () => {
		// The bounded abort wait expired, the message was sent, a new turn began, and
		// only then did the aborted run's agent_end land. Running end-of-turn work
		// for it would blank the live turn's indicator.
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1");
		epochs.begin("c1");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(true);
	});

	it("stops recognising the late end once the interrupt is old", () => {
		// The mark outliving its end must not suppress a later turn's end-of-turn
		// work: past the window the mark means "that end never arrived".
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1", 0);
		epochs.begin("c1");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS, WINDOW_MS)).toBe(false);
	});

	it("consumes the mark, so the live turn's own end is current", () => {
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1");
		epochs.begin("c1");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(true);
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(false);
	});

	it("scopes epochs per channel", () => {
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1");
		epochs.begin("c2");
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(false);
	});

	it("drops the channel's state on a session recreation", () => {
		const epochs = new TurnEpochs();
		epochs.begin("c1");
		epochs.noteInterrupt("c1");
		epochs.clear("c1");
		expect(epochs.current("c1")).toBe(0);
		expect(epochs.consumeSupersededEnd("c1", WINDOW_MS)).toBe(false);
	});
});
