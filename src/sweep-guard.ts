/**
 * Latch and hard ceiling for a periodic sweep.
 *
 * Why this exists: the 60s self-heal sweep runs behind a single `inFlight`
 * boolean, and every await inside it used to be unbounded. One channel whose
 * orphan-wake turn outlived its budget held that boolean for the whole budget
 * (900s in production, 2026-12-04), so every later tick logged "still running
 * from the previous tick" and the replay pass never ran again — parked user
 * messages sat on disk for the rest of the process lifetime while the watchdog
 * answered a *different* message.
 *
 * The rule this module encodes: a sweep that overruns its ceiling is presumed
 * dead, and a fresh sweep MUST be allowed to start rather than skipping ticks
 * forever. A dead sweep cannot be cancelled, so the abandoned run is fenced off
 * by a generation number: when it eventually finishes it must not clear the
 * latch that now belongs to the sweep that replaced it.
 */

export interface SweepGuardOptions {
	/** A sweep older than this is abandoned so a fresh one may start. */
	hardCeilingMs: number;
}

/** A sweep currently holding the latch. */
export interface SweepInFlight {
	generation: number;
	startedAt: number;
	ageMs: number;
}

/** What a tick may do with the latch. */
export type SweepAdmission =
	/** No sweep running: this caller owns the latch. */
	| { kind: "started"; generation: number }
	/** A sweep is running and still inside its ceiling: this tick is skipped. */
	| { kind: "skipped"; generation: number; ageMs: number }
	/** The running sweep overran the ceiling: this caller takes over the latch. */
	| { kind: "overran"; generation: number; abandonedGeneration: number; ageMs: number };

/** What finishing a sweep did to the latch. */
export type SweepFinish =
	/** The latch was ours and is now free. */
	| "released"
	/** The latch belongs to a newer sweep (or none): leave it alone. */
	| "stale";

export interface SweepGuard {
	/** Try to take the latch for a new sweep, abandoning an overrun one. */
	admit(now: number): SweepAdmission;
	/** Release the latch, but only if `generation` still owns it. */
	finish(generation: number): SweepFinish;
	/** The sweep holding the latch, for diagnostics. */
	inFlight(now: number): SweepInFlight | undefined;
}

export function createSweepGuard(options: SweepGuardOptions): SweepGuard {
	const ceilingMs = options.hardCeilingMs;
	let generation = 0;
	let active: { generation: number; startedAt: number } | undefined;

	function start(now: number, generation: number) {
		active = { generation, startedAt: now };
	}

	return {
		admit(now) {
			if (active) {
				const ageMs = now - active.startedAt;
				// A ceiling of zero or less would let every tick take over, so treat a
				// non-finite value as "never overrun" rather than "always overrun".
				if (!Number.isFinite(ceilingMs) || ceilingMs <= 0 || ageMs <= ceilingMs) {
					return { kind: "skipped", generation: active.generation, ageMs };
				}
				const abandonedGeneration = active.generation;
				const next = generation + 1;
				generation = next;
				start(now, next);
				return { kind: "overran", generation: next, abandonedGeneration, ageMs };
			}
			const next = generation + 1;
			generation = next;
			start(now, next);
			return { kind: "started", generation: next };
		},

		finish(owner) {
			if (!active || active.generation !== owner) return "stale";
			active = undefined;
			return "released";
		},

		inFlight(now) {
			if (!active) return undefined;
			return { generation: active.generation, startedAt: active.startedAt, ageMs: now - active.startedAt };
		},
	};
}
