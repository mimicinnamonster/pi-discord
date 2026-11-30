import { describe, it, expect } from "vitest";
import {
	buildAppendSystemPromptOverride,
	buildDiscordGuidance,
	channelNameSentence,
} from "../src/session-store.ts";

describe("Discord system prompt guidance", () => {
	it("keeps the channel name and @here instruction", () => {
		const guidance = buildDiscordGuidance("dnd");

		expect(guidance).toContain(channelNameSentence("dnd"));
		expect(guidance).toContain("use @here");
	});

	it("interpolates the given channel name", () => {
		expect(buildDiscordGuidance("general")).toContain(channelNameSentence("general"));
	});

	it("tells the agent to read the Full output artifact instead of re-delegating", () => {
		const guidance = buildDiscordGuidance("dnd");

		expect(guidance).toContain("Full output: <path>");
		expect(guidance).toContain("2000 characters");
		expect(guidance).toContain("complete text");
		expect(guidance).toMatch(/before delegating again/);
	});
});

describe("appendSystemPromptOverride seam", () => {
	it("appends the Discord guidance to whatever base the loader discovered", () => {
		const override = buildAppendSystemPromptOverride(() => "dnd");

		const result = override(["existing append prompt"]);

		expect(result[0]).toBe("existing append prompt");
		expect(result).toHaveLength(2);
		expect(result[1]).toContain(channelNameSentence("dnd"));
		expect(result[1]).toContain("Full output: <path>");
	});

	it("regenerates the guidance with the new name after a channel rename", () => {
		let name = "dnd";
		const override = buildAppendSystemPromptOverride(() => name);

		expect(override([])[0]).toContain(channelNameSentence("dnd"));

		name = "adventures";
		const renamed = override([]);

		expect(renamed[0]).toContain(channelNameSentence("adventures"));
		expect(renamed[0]).not.toContain(channelNameSentence("dnd"));
		expect(renamed[0]).toContain("Full output: <path>");
	});
});
