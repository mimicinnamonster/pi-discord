/**
 * Typing indicator policy.
 *
 * Invariant: the indicator is visible exactly while a turn is active.
 *
 * The indicator is the user's only signal that the bot is busy. It used to be
 * hidden for the whole duration of a tool call — a subagent, a build, a long bash
 * command — on the theory that a silent indicator truthfully means "waiting on
 * delegation". But a turn blocked on a tool is still an active run, and the SDK
 * reports it as one (`isModelActive()` stays true until `agent_end`). With the
 * indicator off, a long tool is indistinguishable from an idle bot: the user writes
 * into what looks idle, the incoming-message path sees an active run, and the reply
 * is "🛑 Interrupted by user" over work whose progress was never shown. Visibility
 * is therefore derived from turn activity alone, and nothing hides it early.
 *
 * `toolsInFlight` is still tracked: a tool starting proves the turn is live even
 * when the `agent_start` never reached this process (a re-subscribe after a
 * recovered session, a session recreated mid-turn).
 */

/** Tools that delegate work and therefore keep the turn alive for minutes. */
export const DELEGATION_TOOLS = new Set(["subagent", "schedule_prompt"]);

export function isDelegationTool(toolName: string): boolean {
	return DELEGATION_TOOLS.has(toolName);
}

export interface TypingState {
	/** A turn is in progress: agent_start seen, agent_end not yet. */
	turnActive: boolean;
	/** Tools currently executing (parallel tool calls are possible). */
	toolsInFlight: number;
	/** Last applied visibility: true when the indicator is on. */
	visible: boolean;
}

export function createTypingState(): TypingState {
	return { turnActive: false, toolsInFlight: 0, visible: false };
}

export type TypingEvent =
	/** A turn begins: user prompt accepted, queued prompt sent, agent_start. */
	| { type: "turn_start" }
	/** The main agent is producing output: message/text/thinking/compaction/retry. */
	| { type: "generating" }
	/** A tool (including a subagent call) started: the agent run is still live. */
	| { type: "tool_start" }
	/** Tool-internal activity that must not change visibility (subagent output). */
	| { type: "tool_activity" }
	/** A tool finished; the turn continues unless it already ended. */
	| { type: "tool_end" }
	/** The turn is over (agent_end, abort, error, recovery, /stop). */
	| { type: "turn_end" };

export type TypingAction = "show" | "hide" | "keep";

export interface TypingDecision {
	state: TypingState;
	action: TypingAction;
}

export function decideTyping(previous: TypingState, event: TypingEvent): TypingDecision {
	switch (event.type) {
		case "turn_start":
			return {
				state: { turnActive: true, toolsInFlight: 0, visible: true },
				action: "show",
			};

		case "generating":
			// Generation implies a turn, even when agent_start was missed.
			return {
				state: { ...previous, turnActive: true, visible: true },
				action: "show",
			};

		case "tool_start":
			// Re-assert rather than merely keep: a recovered session can observe its
			// first tool without having seen the agent_start that opened the turn.
			return {
				state: {
					...previous,
					turnActive: true,
					toolsInFlight: previous.toolsInFlight + 1,
					visible: true,
				},
				action: "show",
			};

		case "tool_activity":
			// Subagent output carries no visibility information of its own, and a late
			// update after turn_end must not resurrect the indicator.
			return { state: previous, action: "keep" };

		case "tool_end": {
			const toolsInFlight = Math.max(0, previous.toolsInFlight - 1);
			if (!previous.turnActive) {
				return { state: { ...previous, toolsInFlight, visible: false }, action: "hide" };
			}
			return { state: { ...previous, toolsInFlight, visible: true }, action: "show" };
		}

		case "turn_end":
			return { state: createTypingState(), action: "hide" };
	}
}
