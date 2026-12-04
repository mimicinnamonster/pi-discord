import { describe, it, expect } from "vitest";

import {
	boundUserTurnDelivery,
	DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS,
	resolveUserTurnDeliveryTimeoutMs,
} from "../src/user-turn-delivery.ts";

describe("resolveUserTurnDeliveryTimeoutMs", () => {
	it("falls back to the default for missing or junk values", () => {
		for (const raw of [undefined, "", "abc", "0", "-5", "Infinity"]) {
			expect(resolveUserTurnDeliveryTimeoutMs(raw)).toBe(DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS);
		}
	});

	it("honours an explicit override", () => {
		expect(resolveUserTurnDeliveryTimeoutMs("45000")).toBe(45_000);
	});

	it("stays inside the range the production incident justifies", () => {
		// 15 minutes (the first attempt) let one unsettled delivery swallow the user's
		// next message; "never" is what the gate had before that.
		expect(DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS).toBeGreaterThan(60_000);
		expect(DEFAULT_USER_TURN_DELIVERY_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60_000);
	});
});

describe("boundUserTurnDelivery", () => {
	it("reports a settled send and logs nothing", async () => {
		const lines: string[] = [];
		const result = await boundUserTurnDelivery(async () => {}, {
			channelId: "chan",
			messageId: "msg",
			timeoutMs: 50,
			log: (line) => lines.push(line),
		});

		expect(result.kind).toBe("settled");
		expect(lines).toEqual([]);
	});

	it("releases the slot and logs an actionable line when the send never settles", async () => {
		const lines: string[] = [];
		const result = await boundUserTurnDelivery(() => new Promise<void>(() => {}), {
			channelId: "1492903771599012002",
			messageId: "1578196469318418618",
			timeoutMs: 20,
			log: (line) => lines.push(line),
		});

		expect(result.kind).toBe("released");
		expect(lines).toHaveLength(1);
		const line = lines[0];
		// The channel and the message must both be named, or an operator cannot tell
		// which delivery was released.
		expect(line).toContain("[1492903771599012002]");
		expect(line).toContain("1578196469318418618");
		expect(line).toContain("did not settle within 20ms");
		expect(line).toContain("releasing the delivery slot after");
		expect(line).toContain("turn still draining");
	});

	it("releases the slot when the send rejects", async () => {
		const lines: string[] = [];
		const result = await boundUserTurnDelivery(
			async () => {
				throw new Error("agent_end drain failed");
			},
			{
				channelId: "chan",
				messageId: "msg",
				timeoutMs: 50,
				log: (line) => lines.push(line),
			}
		);

		expect(result.kind).toBe("released");
		expect(lines[0]).toContain("agent_end drain failed");
	});

	it("measures elapsed time from an injected clock", async () => {
		let clock = 1_000;
		const promise = boundUserTurnDelivery(
			() =>
				new Promise<void>((resolve) => {
					clock += 2_500;
					resolve();
				}),
			{
				channelId: "chan",
				messageId: "msg",
				timeoutMs: 50,
				now: () => clock,
				log: () => {},
			}
		);

		const result = await promise;
		expect(result).toEqual({ kind: "settled", elapsedMs: 2_500 });
	});
});
