import { describe, it, expect } from "vitest";
import { createChannelDeliveryGate } from "../src/delivery-gate.ts";

describe("per-channel delivery gate", () => {
	it("serializes work in one channel and leaves other channels independent", async () => {
		const gate = createChannelDeliveryGate();
		const order: string[] = [];

		const first = gate.run("a", async () => {
			order.push("a-start");
			await new Promise((resolve) => setTimeout(resolve, 20));
			order.push("a-end");
		});
		const second = gate.run("a", async () => {
			order.push("b-start");
			order.push("b-end");
		});
		const other = gate.run("b", async () => {
			order.push("other");
		});

		await Promise.all([first, second, other]);
		expect(order.indexOf("a-start")).toBeLessThan(order.indexOf("a-end"));
		expect(order.indexOf("a-end")).toBeLessThan(order.indexOf("b-start"));
		expect(order.indexOf("b-start")).toBeLessThan(order.indexOf("b-end"));
		expect(order).toContain("other");
	});

	it("reports a timed-out acquisition without running the work", async () => {
		const gate = createChannelDeliveryGate();
		await gate.run("a", () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
		// The first run has finished; start a long one and try to cut in front of it.
		const blocker = gate.run("a", () => new Promise<void>((resolve) => setTimeout(resolve, 40)));
		let called = false;
		const result = await gate.tryRun("a", 5, async () => {
			called = true;
			return "unexpected";
		});
		expect(result).toEqual({ acquired: false });
		expect(called).toBe(false);
		await blocker;
	});

	it("runs work when the slot is acquired within the timeout", async () => {
		const gate = createChannelDeliveryGate();
		const result = await gate.tryRun("a", 100, async () => "ok");
		expect(result).toEqual({ acquired: true, value: "ok" });
	});

	it("releases the slot after a thrown error", async () => {
		const gate = createChannelDeliveryGate();
		await expect(gate.run("a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
		const result = await gate.tryRun("a", 50, async () => "next");
		expect(result).toEqual({ acquired: true, value: "next" });
	});
});
