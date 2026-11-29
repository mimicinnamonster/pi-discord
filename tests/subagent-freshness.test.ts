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

	it("keeps channels separate and forgets a tool after its result", () => {
		const tracker = createDelegationFreshnessTracker();
		tracker.noteDelegationStart("a", "tool-1");
		tracker.noteUserMessage("b");
		expect(tracker.isStaleResult("a", "tool-1")).toBe(false);
		tracker.noteUserMessage("a");
		tracker.noteDelegationStart("a", "tool-2");
		tracker.noteUserMessage("a");
		expect(tracker.isStaleResult("a", "tool-1")).toBe(false);
		expect(tracker.isStaleResult("a", "tool-2")).toBe(true);
	});
});
