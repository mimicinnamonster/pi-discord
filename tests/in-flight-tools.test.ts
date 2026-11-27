import { describe, it, expect } from "vitest";
import { InFlightTools } from "../src/in-flight-tools.ts";

const THRESHOLD_MS = 45 * 60 * 1000;

describe("in-flight tool calls", () => {
	it("counts a started call until it ends", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-a", 1_000);
		expect(tools.liveCount("c1", THRESHOLD_MS, 2_000)).toBe(1);

		tools.end("c1", "call-a");
		expect(tools.liveCount("c1", THRESHOLD_MS, 2_000)).toBe(0);
	});

	it("does not latch when a tool_execution_end never arrives", () => {
		// The old counter could only go down on a matching end event, so one lost end
		// left the channel permanently "busy" and the watchdog refused it forever.
		const tools = new InFlightTools();
		tools.start("c1", "call-lost", 0);
		expect(tools.size("c1")).toBe(1);
		expect(tools.liveCount("c1", THRESHOLD_MS, THRESHOLD_MS + 1)).toBe(0);
	});

	it("ignores an end for a call it never saw start", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-a", 1_000);
		tools.end("c1", "call-unknown");
		expect(tools.liveCount("c1", THRESHOLD_MS, 2_000)).toBe(1);
	});

	it("counts parallel calls independently", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-a", 1_000);
		tools.start("c1", "call-b", 1_100);
		tools.end("c1", "call-a");
		expect(tools.liveCount("c1", THRESHOLD_MS, 2_000)).toBe(1);
	});

	it("ages out only the stale calls", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-old", 0);
		tools.start("c1", "call-new", THRESHOLD_MS);
		expect(tools.liveCount("c1", THRESHOLD_MS, THRESHOLD_MS + 1)).toBe(1);
	});

	it("drops every call for a channel without touching others", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-a", 1_000);
		tools.start("c2", "call-b", 1_000);
		tools.drop("c1");
		expect(tools.liveCount("c1", THRESHOLD_MS, 2_000)).toBe(0);
		expect(tools.liveCount("c2", THRESHOLD_MS, 2_000)).toBe(1);
	});

	it("restamps a re-started id instead of double counting", () => {
		const tools = new InFlightTools();
		tools.start("c1", "call-a", 0);
		tools.start("c1", "call-a", THRESHOLD_MS);
		expect(tools.size("c1")).toBe(1);
		expect(tools.liveCount("c1", THRESHOLD_MS, THRESHOLD_MS + 1)).toBe(1);
	});
});
