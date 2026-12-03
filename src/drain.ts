/**
 * Drain (quiesce) mode — make the bot stop STARTING work while it is being
 * replaced, without destroying what is already running.
 *
 * Why this exists: `scripts/deploy.sh` used to poll for idleness while the bot
 * kept accepting turns, firing scheduled jobs, replaying parked messages and
 * waking orphaned completions. A deploy therefore raced the bot it was about to
 * replace: it either timed out ("still busy after 300s") or had to `--force`,
 * which killed an in-flight run whose completion could never be announced.
 *
 * The contract with the deploy script is a marker file, one `key=value` per
 * line, written atomically (tmp + rename) so a poller never reads a torn file:
 *
 *   draining=1
 *   pid=4022879
 *   sinceMs=1764881820000
 *   updatedMs=1764881822000
 *   idle=0
 *   reason=1492621695352045762 model active
 *
 * `idle=1` means "no run in flight, safe to restart". `updatedMs` is refreshed
 * on every poll so the deploy script can tell a quiesced bot from a dead one: a
 * marker that stops advancing means the process is gone, and the deploy must
 * proceed rather than wait forever.
 *
 * Parked user messages, queued prompts and scheduled jobs are NOT part of the
 * idle test: they are durable on disk and are replayed by the next process, so
 * waiting for them would deadlock the deploy on the very work it is safe to
 * postpone.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

/** Marker file name inside the state directory. */
export const DRAIN_MARKER_FILENAME = "draining";

/** Default state directory: shared with the session store's parent directory. */
export function defaultStateDir(): string {
	return process.env.PI_DISCORD_STATE_DIR || join(homedir(), ".pi-discord");
}

export interface DrainMarker {
	/** Always 1 while a marker exists; its absence is the "not draining" signal. */
	draining: boolean;
	pid: number;
	/** Epoch ms the drain started; preserved across refreshes. */
	sinceMs: number;
	/** Epoch ms of the last refresh; a stale value means nobody is polling. */
	updatedMs: number;
	/** True when the process has no run in flight. */
	idle: boolean;
	/** Why the process is not idle (single line, for the deploy log). */
	reason: string;
}

/** Collapse anything that could break the one-line-per-key format. */
function oneLine(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

/** Serialise a marker. Key order is fixed so a diff of two markers is readable. */
export function renderDrainMarker(marker: DrainMarker): string {
	return [
		`draining=${marker.draining ? 1 : 0}`,
		`pid=${marker.pid}`,
		`sinceMs=${marker.sinceMs}`,
		`updatedMs=${marker.updatedMs}`,
		`idle=${marker.idle ? 1 : 0}`,
		`reason=${oneLine(marker.reason)}`,
		"",
	].join("\n");
}

/**
 * Parse a marker file. Tolerant on purpose: the deploy script may read a file
 * written by a different revision, and a bad line must not abort a deploy.
 */
export function parseDrainMarker(text: string): Partial<DrainMarker> {
	const marker: Partial<DrainMarker> = {};
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq);
		const value = line.slice(eq + 1);
		switch (key) {
			case "draining":
				marker.draining = value === "1" || value === "true";
				break;
			case "idle":
				marker.idle = value === "1" || value === "true";
				break;
			case "pid":
			case "sinceMs":
			case "updatedMs": {
				const parsed = Number(value);
				if (Number.isFinite(parsed)) marker[key] = parsed;
				break;
			}
			case "reason":
				marker.reason = value;
				break;
			default:
				break;
		}
	}
	return marker;
}

export interface DrainController {
	/** True between drain() and undrain(). */
	isDraining(): boolean;
	/** Enter drain mode. Returns false when it was already draining. */
	drain(reason?: string): boolean;
	/** Leave drain mode and remove the marker. */
	undrain(): void;
	/** Rewrite the marker with the current idle verdict (no-op when not draining). */
	reportIdle(idle: boolean, reason?: string): void;
	/** Remove the marker unconditionally (startup, shutdown). */
	clearMarker(): void;
	/** Absolute path of the marker file. */
	markerPath: string;
}

export interface DrainControllerOptions {
	/** Injectable for tests. Defaults to <state dir>/draining. */
	markerPath?: string;
	now?: () => number;
	pid?: number;
	log?: (message: string) => void;
	/** File operations, injectable so tests do not touch a real path. */
	writeFile?: (path: string, contents: string) => void;
	removeFile?: (path: string) => void;
}

/**
 * Create the process-wide drain state.
 *
 * Never throws: a marker that cannot be written degrades the deploy to the old
 * wait-for-idle behaviour, which is not a reason to stop the bot.
 */
export function createDrainController(options: DrainControllerOptions = {}): DrainController {
	const markerPath = options.markerPath ?? join(defaultStateDir(), DRAIN_MARKER_FILENAME);
	const now = options.now ?? (() => Date.now());
	const pid = options.pid ?? process.pid;
	const log = options.log ?? ((message: string) => console.log(message));

	let draining = false;
	let sinceMs = 0;
	let lastIdle = false;
	let lastReason = "";

	const writeFile =
		options.writeFile ??
		((path: string, contents: string) => {
			mkdirSync(dirname(path), { recursive: true });
			const tmpPath = `${path}.tmp`;
			writeFileSync(tmpPath, contents);
			renameSync(tmpPath, path);
		});

	const removeFile =
		options.removeFile ??
		((path: string) => {
			// force: a missing marker is the normal case, not an error.
			rmSync(path, { force: true });
		});

	function persist(): void {
		if (!draining) return;
		try {
			writeFile(
				markerPath,
				renderDrainMarker({
					draining: true,
					pid,
					sinceMs,
					updatedMs: now(),
					idle: lastIdle,
					reason: lastReason,
				})
			);
		} catch (error) {
			log(`[drain] Failed to write ${markerPath}: ${String(error)}`);
		}
	}

	return {
		markerPath,

		isDraining(): boolean {
			return draining;
		},

		drain(reason = "manual"): boolean {
			if (draining) {
				// Still refresh the marker: a second signal must not leave a stale one.
				lastReason = reason;
				persist();
				return false;
			}
			draining = true;
			sinceMs = now();
			lastIdle = false;
			lastReason = reason;
			persist();
			return true;
		},

		undrain(): void {
			if (!draining) {
				this.clearMarker();
				return;
			}
			draining = false;
			lastIdle = false;
			lastReason = "";
			this.clearMarker();
		},

		reportIdle(idle: boolean, reason = ""): void {
			if (!draining) return;
			lastIdle = idle;
			lastReason = idle ? "idle" : reason;
			persist();
		},

		clearMarker(): void {
			try {
				removeFile(markerPath);
			} catch (error) {
				log(`[drain] Failed to remove ${markerPath}: ${String(error)}`);
			}
		},
	};
}
