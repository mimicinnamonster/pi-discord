import { describe, it, expect } from "vitest";

import {
	createDrainController,
	DRAIN_MARKER_FILENAME,
	parseDrainMarker,
	renderDrainMarker,
} from "../src/drain.ts";

/** A controller wired to an in-memory marker file, with a controllable clock. */
function harness(options: { failWrites?: boolean } = {}) {
	const files = new Map<string, string>();
	let clock = 1_000;
	const lines: string[] = [];
	const controller = createDrainController({
		markerPath: `/state/${DRAIN_MARKER_FILENAME}`,
		now: () => clock,
		pid: 4242,
		log: (message) => lines.push(message),
		writeFile: (path, contents) => {
			if (options.failWrites) throw new Error("disk full");
			files.set(path, contents);
		},
		removeFile: (path) => {
			files.delete(path);
		},
	});
	return {
		controller,
		files,
		lines,
		advanced: (ms: number) => {
			clock += ms;
		},
		marker: () => parseDrainMarker(files.get(`/state/${DRAIN_MARKER_FILENAME}`) ?? ""),
		hasMarker: () => files.has(`/state/${DRAIN_MARKER_FILENAME}`),
	};
}

describe("drain marker format", () => {
	it("round-trips through render and parse", () => {
		const rendered = renderDrainMarker({
			draining: true,
			pid: 7,
			sinceMs: 100,
			updatedMs: 200,
			idle: false,
			reason: "1492621695352045762 model active",
		});
		const parsed = parseDrainMarker(rendered);
		expect(parsed).toEqual({
			draining: true,
			pid: 7,
			sinceMs: 100,
			updatedMs: 200,
			idle: false,
			reason: "1492621695352045762 model active",
		});
	});

	it("keeps the one-line-per-key invariant for a reason containing newlines", () => {
		const rendered = renderDrainMarker({
			draining: true,
			pid: 1,
			sinceMs: 1,
			updatedMs: 2,
			idle: false,
			reason: "two\nlines",
		});
		expect(rendered).toContain("reason=two lines");
		expect(rendered.trimEnd().split("\n")).toHaveLength(6);
	});

	it("tolerates garbage instead of throwing", () => {
		expect(parseDrainMarker("")).toEqual({});
		expect(parseDrainMarker("no-equals-sign\npid=abc\n=dangling")).toEqual({});
	});
});

describe("drain controller", () => {
	it("starts accepting work and writes no marker", () => {
		const h = harness();
		expect(h.controller.isDraining()).toBe(false);
		expect(h.hasMarker()).toBe(false);
	});

	it("writes a marker that names the process and reports not-idle on entry", () => {
		const h = harness();
		expect(h.controller.drain("SIGUSR1")).toBe(true);
		expect(h.controller.isDraining()).toBe(true);
		expect(h.marker()).toMatchObject({ draining: true, pid: 4242, idle: false, sinceMs: 1_000, updatedMs: 1_000 });
	});

	it("is idempotent: a second drain keeps the original start time", () => {
		const h = harness();
		h.controller.drain("SIGUSR1");
		h.advanced(500);
		expect(h.controller.drain("SIGUSR1")).toBe(false);
		expect(h.marker()).toMatchObject({ sinceMs: 1_000, updatedMs: 1_500 });
	});

	it("reports idle on request and advances updatedMs so a poller sees a live process", () => {
		const h = harness();
		h.controller.drain("SIGUSR1");
		h.advanced(2_000);
		h.controller.reportIdle(true);
		expect(h.marker()).toMatchObject({ idle: true, updatedMs: 3_000, sinceMs: 1_000, reason: "idle" });

		h.advanced(2_000);
		h.controller.reportIdle(false, "1492 model active");
		expect(h.marker()).toMatchObject({ idle: false, updatedMs: 5_000, reason: "1492 model active" });
	});

	it("ignores idle reports while not draining, so it never creates a marker", () => {
		const h = harness();
		h.controller.reportIdle(true);
		expect(h.hasMarker()).toBe(false);
	});

	it("removes the marker when drained work is released", () => {
		const h = harness();
		h.controller.drain("SIGUSR1");
		expect(h.hasMarker()).toBe(true);
		h.controller.undrain();
		expect(h.controller.isDraining()).toBe(false);
		expect(h.hasMarker()).toBe(false);
	});

	it("clears a stale marker left by a previous process", () => {
		const h = harness();
		h.files.set(`/state/${DRAIN_MARKER_FILENAME}`, "draining=1\nidle=0\n");
		h.controller.clearMarker();
		expect(h.hasMarker()).toBe(false);
	});

	it("survives a marker write failure instead of failing the process", () => {
		const h = harness({ failWrites: true });
		expect(() => h.controller.drain("SIGUSR1")).not.toThrow();
		// Still draining in memory: the deploy falls back to the idle guard, the bot
		// keeps refusing new work until it is restarted or released.
		expect(h.controller.isDraining()).toBe(true);
		expect(h.lines.some((line) => line.includes("Failed to write"))).toBe(true);
	});
});
