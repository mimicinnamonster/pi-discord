import { describe, it, expect } from "vitest";
import {
	createTypingState,
	decideTyping,
	isDelegationTool,
	type TypingEvent,
	type TypingState,
} from "../src/typing-policy.ts";

/** Applies a sequence of events, returning the final state and every action taken. */
function run(events: TypingEvent[], start: TypingState = createTypingState()) {
	let state = start;
	const actions: string[] = [];
	for (const event of events) {
		const decision = decideTyping(state, event);
		state = decision.state;
		actions.push(decision.action);
	}
	return { state, actions };
}

describe("typing policy", () => {
	describe("delegation tools", () => {
		it("recognizes delegation tools", () => {
			expect(isDelegationTool("subagent")).toBe(true);
			expect(isDelegationTool("schedule_prompt")).toBe(true);
			expect(isDelegationTool("bash")).toBe(false);
		});
	});

	describe("main agent generation", () => {
		it("shows the indicator when a turn starts", () => {
			const decision = decideTyping(createTypingState(), { type: "turn_start" });
			expect(decision.action).toBe("show");
			expect(decision.state.visible).toBe(true);
			expect(decision.state.turnActive).toBe(true);
		});

		it("keeps the indicator visible for a text delta", () => {
			const started = decideTyping(createTypingState(), { type: "turn_start" }).state;
			const decision = decideTyping(started, { type: "generating" });
			expect(decision.action).toBe("show");
			expect(decision.state.visible).toBe(true);
		});

		it("starts a turn implicitly when generation arrives first", () => {
			const decision = decideTyping(createTypingState(), { type: "generating" });
			expect(decision.action).toBe("show");
			expect(decision.state.turnActive).toBe(true);
		});
	});

	describe("busy on tools", () => {
		it("keeps the indicator visible while a tool runs", () => {
			const { state, actions } = run([{ type: "turn_start" }, { type: "tool_start" }]);
			expect(actions).toEqual(["show", "show"]);
			expect(state.visible).toBe(true);
			expect(state.toolsInFlight).toBe(1);
		});

		it("stays visible for the whole tool, however long it takes", () => {
			// A turn blocked on a tool is an active run. Hiding the indicator here is
			// what made a long subagent look like an idle bot, so that the user's next
			// message arrived as an interrupt over invisible work.
			const toolStarted = run([{ type: "turn_start" }, { type: "tool_start" }]).state;
			const midTool = decideTyping(toolStarted, { type: "tool_activity" });
			expect(midTool.action).toBe("keep");
			expect(midTool.state.visible).toBe(true);
		});

		it("re-asserts the indicator when a tool starts without an observed agent_start", () => {
			// A recovered or re-subscribed session can see its first tool without
			// having seen the agent_start that opened the turn.
			const decision = decideTyping(createTypingState(), { type: "tool_start" });
			expect(decision.action).toBe("show");
			expect(decision.state.turnActive).toBe(true);
			expect(decision.state.visible).toBe(true);
		});

		it("does not resurrect the indicator after the turn ended", () => {
			const ended = run([{ type: "turn_start" }, { type: "tool_start" }, { type: "turn_end" }]).state;
			const lateUpdate = decideTyping(ended, { type: "tool_activity" });
			expect(lateUpdate.action).toBe("keep");
			expect(lateUpdate.state.visible).toBe(false);
			expect(decideTyping(ended, { type: "tool_end" }).action).toBe("hide");
		});

		it("still shows after one of two parallel tools ends", () => {
			const { state } = run([
				{ type: "turn_start" },
				{ type: "tool_start" },
				{ type: "tool_start" },
			]);
			expect(state.toolsInFlight).toBe(2);

			const firstEnded = decideTyping(state, { type: "tool_end" });
			expect(firstEnded.action).toBe("show");
			expect(firstEnded.state.visible).toBe(true);
			expect(firstEnded.state.toolsInFlight).toBe(1);
		});

		it("shows when a long tool finishes and the turn continues", () => {
			const toolStarted = run([{ type: "turn_start" }, { type: "tool_start" }]).state;
			const decision = decideTyping(toolStarted, { type: "tool_end" });
			expect(decision.action).toBe("show");
			expect(decision.state.visible).toBe(true);
			expect(decision.state.toolsInFlight).toBe(0);
		});
	});

	describe("turn end", () => {
		it("hides and resets on turn end", () => {
			const { state, actions } = run([
				{ type: "turn_start" },
				{ type: "generating" },
				{ type: "turn_end" },
			]);
			expect(actions.at(-1)).toBe("hide");
			expect(state).toEqual(createTypingState());
		});

		it("hides on abort or recovery even with a tool still counted", () => {
			const busy = run([{ type: "turn_start" }, { type: "tool_start" }]).state;
			const decision = decideTyping(busy, { type: "turn_end" });
			expect(decision.action).toBe("hide");
			expect(decision.state).toEqual(createTypingState());
		});

		it("is the only event that hides", () => {
			const events: TypingEvent[] = [
				{ type: "turn_start" },
				{ type: "generating" },
				{ type: "tool_start" },
				{ type: "tool_activity" },
				{ type: "tool_end" },
			];
			const { actions } = run(events);
			expect(actions).not.toContain("hide");
		});
	});
});
