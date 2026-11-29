import { describe, it, expect } from "vitest";
import { createDelegationFreshnessTracker } from "../src/subagent-freshness.ts";

describe("delegation freshness", () => {
	it("treats a result as current when no newer user message arrived", () => {
		const tracker = createDelegationFreshnessTracker();
		tracker.noteUserMessage("channel");
		tracker.noteDelegationStart("channel", "tool-1");
		expect(tracker.isStaleResult("channel", "tool-1")).toBe(false);
	});

	it("marks a result stale after a newer user message", () => {
		const tracker = createDelegationFreshnessTracker();
		tracker.noteUserMessage("channel");
		tracker.noteDelegationStart("channel", "tool-1");
		tracker.noteUserMessage("channel");
		expect(tracker.isStaleResult("channel", "tool-1")).toBe(true);
	});

	it("keeps channels separate and forgets a tool only after acknowledgement", () => {
		const tracker = createDelegationFreshnessTracker();
		tracker.noteDelegationStart("a", "tool-1");
		tracker.noteUserMessage("b");
		expect(tracker.isStaleResult("a", "tool-1")).toBe(false);
		tracker.noteUserMessage("a");
		tracker.noteDelegationStart("a", "tool-2");
		tracker.noteUserMessage("a");
		// A second consumer sees the same decision until the result is handled.
		expect(tracker.isStaleResult("a", "tool-2")).toBe(true);
		expect(tracker.isStaleResult("a", "tool-2")).toBe(true);
		tracker.forgetDelegationResult("a", "tool-2");
		expect(tracker.isStaleResult("a", "tool-2")).toBe(false);
	});

	it("reconciles a stale detached result: suppress its turn until a newer message", () => {
		const tracker = createDelegationFreshnessTracker();
		tracker.noteUserMessage("channel");
		tracker.noteDelegationStart("channel", "delegation-1");
		tracker.noteUserMessage("channel");

		// tool_execution_end handling: decide, suppress, acknowledge.
		if (tracker.isStaleResult("channel", "delegation-1")) {
			tracker.suppressTurn("channel");
		}
		tracker.forgetDelegationResult("channel", "delegation-1");
		expect(tracker.isTurnSuppressed("channel")).toBe(true);

		// The stale tool result and the rest of that turn are not presented as current.
		expect(tracker.isStaleResult("channel", "delegation-1")).toBe(false);

		// message_start for the newer user message clears the suppression.
		tracker.noteUserMessage("channel");
		expect(tracker.isTurnSuppressed("channel")).toBe(false);
	});
});
