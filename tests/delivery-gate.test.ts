import { describe, it, expect } from "vitest";
import { createChannelDeliveryGate, resolveInternalSend, type ChannelDeliveryGate } from "../src/delivery-gate.ts";
import { withTimeout } from "../src/send-queue.ts";

async function runGate<T>(gate: ChannelDeliveryGate, channelId: string, work: () => Promise<T>): Promise<T> {
	const result = await gate.tryRun(channelId, 1_000, work);
	if (!result.acquired) throw new Error("gate acquisition timed out");
	return result.value;
}

describe("per-channel delivery gate", () => {
	it("serializes work in one channel and leaves other channels independent", async () => {
		const gate = createChannelDeliveryGate();
		const order: string[] = [];

		const first = runGate(gate, "a", async () => {
			order.push("a-start");
			await new Promise((resolve) => setTimeout(resolve, 20));
			order.push("a-end");
		});
		const second = runGate(gate, "a", async () => {
			order.push("b-start");
			order.push("b-end");
		});
		const other = runGate(gate, "b", async () => {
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
		await runGate(gate, "a", () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
		// The first run has finished; start a long one and try to cut in front of it.
		const blocker = runGate(gate, "a", () => new Promise<void>((resolve) => setTimeout(resolve, 40)));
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
		await expect(runGate(gate, "a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
		const result = await gate.tryRun("a", 50, async () => "next");
		expect(result).toEqual({ acquired: true, value: "next" });
	});

	it("keeps a queued prompt when its delivery slot cannot be acquired", async () => {
		const gate = createChannelDeliveryGate();
		const blocker = runGate(gate, "a", () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
		const queue = ["lost prompt"];

		const next = queue.shift();
		let sendAccepted = false;
		const outcome = await gate.tryRun("a", 1, async () => {
			sendAccepted = true;
			return "sent";
		});
		try {
			if (!outcome.acquired) throw new Error("delivery slot busy");
		} catch {
			if (!sendAccepted && next) queue.unshift(next);
		}

		expect(queue).toEqual(["lost prompt"]);
		await blocker;
	});

	it("marks an orphan wake only after the gated send settles", async () => {
		const marked: string[] = [];
		const markWhenDelivered = async (key: string, outcome: Promise<unknown>): Promise<boolean> => {
			const acceptance = await resolveInternalSend(outcome as Parameters<typeof resolveInternalSend>[0]);
			if (acceptance.kind !== "settled") return false;
			marked.push(key);
			return true;
		};

		const gate = createChannelDeliveryGate();
		const blocker = runGate(gate, "a", () => new Promise<void>((resolve) => setTimeout(resolve, 20)));
		expect(await markWhenDelivered("run-1", gate.tryRun("a", 1, async () => "sent"))).toBe(false);
		expect(marked).toEqual([]);
		await blocker;

		expect(await markWhenDelivered("run-1", Promise.reject(new Error("send failed")))).toBe(false);
		expect(marked).toEqual([]);

		expect(await markWhenDelivered("run-1", gate.tryRun("a", 100, async () => "sent"))).toBe(true);
		expect(marked).toEqual(["run-1"]);
	});

	it("releases the slot when a bounded internal send times out", async () => {
		const gate = createChannelDeliveryGate();
		const stuck = runGate(gate, "a", () =>
			withTimeout(new Promise<void>(() => {}), 20, "stuck internal send")
		).catch(() => {});
		await stuck;

		const started = Date.now();
		const next = await gate.tryRun("a", 100, async () => "next");
		expect(next).toEqual({ acquired: true, value: "next" });
		expect(Date.now() - started).toBeLessThan(100);
	});
});
