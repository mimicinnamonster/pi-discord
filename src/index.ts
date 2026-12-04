/**
 * pi-discord - Standalone Discord Bot
 * Discord integration for pi coding agent using the SDK
 */

import { Client, GatewayIntentBits, ChannelType, ThreadChannel, DMChannel, TextChannel, NewsChannel, Message } from "discord.js";
import { createSessionStore, sweepStaleBackgroundWork, type ClosedSessionInfo, type DiscordSession } from "./session-store.ts";
import { shouldInterruptForIncomingMessage } from "./interrupt-decision.ts";
import { evaluateStuckRun, evaluateStuckRunLiveness, DEFAULT_STUCK_RUN_THRESHOLD_MS, REQUIRED_CONFIRMING_SWEEPS, type StuckRunEvaluation } from "./stuck-run-decision.ts";
import {
	evaluatePostCompletionStall,
	isTerminalStopReason,
	POST_COMPLETION_STALL_GRACE_MS,
	type PostCompletionStallInput,
	type PostCompletionStallRefusal,
} from "./post-completion-stall.ts";
import { probeLiveChildProcesses, isProcessAlive } from "./child-process-probe.ts";
import {
	clearsTerminalMarker,
	deriveTranscriptCompletionEvidence,
	isLivenessEvent,
	shouldEscalateStallRefusal,
	STALL_ESCALATION_SWEEPS,
} from "./stall-evidence.ts";
import {
	findResultPayload,
	formatOutstandingRuns,
	hasProgressingAsyncWork,
	listRunStatuses,
	type OutstandingRun,
	RUN_MAX_HOLD_MS,
	summarizeRunStore,
} from "./subagent-run-store.ts";
import {
	buildWakePrompt,
	isFinishedRunState,
	isOrphanCompletion,
	parseTranscriptTail,
	readTranscriptTail,
	type FinishedRunRef,
	type OrphanCompletionDecision,
} from "./completion-orphans.ts";
import { createOrphanWakeStore, ORPHAN_WAKES_FILE } from "./orphan-wake-store.ts";
import {
	createWakeAttemptLedger,
	deliverWakePrompt,
	type WakeDeliveryOutcome,
} from "./orphan-wake-delivery.ts";
import { isNonRetryableModelError, retryHintForModelError } from "./retry-policy.ts";
import { splitMessagePreservingCodeBlocks, DISCORD_CHUNK_LIMIT } from "./message-chunker.ts";
import { STALE_ASYNC_WORK_TIMEOUT_MS } from "./subagent-gate.ts";
import { createPendingMessageStore, PENDING_MESSAGES_FILE, decideRecoveryReplay } from "./pending-messages.ts";
import { createDrainController, DRAIN_MARKER_FILENAME, defaultStateDir } from "./drain.ts";
import {
	evaluateIdleQueueRecovery,
	partitionClearedMessages,
	STALE_QUEUE_REASON,
	type IdleQueueRefusal,
} from "./idle-queue-recovery.ts";
import {
	decideIdlePromptQueueDispatch,
	decideRecheckWait,
	needsSettleRecheck,
	QueuedPromptDispatchTracker,
	SettleRecheckTracker,
} from "./prompt-queue-dispatch.ts";
import { saveChannelThinkingMode, setThinkingModeEnabled, isThinkingModeEnabled, loadChannelThinkingMode, DEFAULT_THINKING_MODE } from "./thinking-mode.ts";
import { TypingManager, type TypingChannel } from "./typing-manager.ts";
import { ChannelSendQueue, withTimeout } from "./send-queue.ts";
import { createSweepGuard } from "./sweep-guard.ts";
import {
	boundUserTurnDelivery,
	resolveUserTurnDeliveryTimeoutMs,
} from "./user-turn-delivery.ts";
import { createTypingState, decideTyping, isDelegationTool, type TypingEvent, type TypingState } from "./typing-policy.ts";
import { TurnEpochs } from "./turn-epoch.ts";
import { InFlightTools } from "./in-flight-tools.ts";
import { createChannelDeliveryGate, resolveInternalSend } from "./delivery-gate.ts";
import { createDelegationFreshnessTracker } from "./subagent-freshness.ts";
import { generateTokenStatsMessage } from "./token-stats.ts";
import type { AgentSession, AgentSessionEvent, SessionMessageEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { generateSummary, prepareBranchEntries } from "@earendil-works/pi-coding-agent";
import { homedir } from "os";
import { join } from "path";
import { writeFileSync, readFileSync, existsSync, readdirSync, openSync, readSync, closeSync, statSync } from "fs";
import { Cron } from "croner";
import {
	decideCatchup,
	jobBelongsToChannel,
	jobNeedsRebind,
	type ScheduledJobLike,
} from "./schedule-catchup.ts";
import {
	loadBranchMetadata,
	saveBranchMetadata,
	findCommonAncestor,
	getMessagesBetween,
	formatMergedMessages,
	recordDeliveredMessage,
} from "./branch-manager.ts";

// ============================================================================
// Configuration
// ============================================================================

const discordToken = process.env.DISCORD_BOT_TOKEN;
const debug = process.env.DISCORD_DEBUG === "true";
const sessionDir = process.env.PI_DISCORD_SESSION_DIR || join(homedir(), ".pi-discord", "sessions");

/**
 * Bound for the one-shot recheck of a `/queue` accepted in the post-`agent_end`
 * settle window. A genuinely long turn still drains via its own `agent_end`; a
 * wedge is recovered by the existing watchdog. This only stops the recheck
 * task itself from waiting forever.
 */
const QUEUED_PROMPT_SETTLE_RECHECK_MS = 120_000;

/** Poll interval for active states that never emit an agent_end (bash, retry). */
const QUEUED_PROMPT_RECHECK_POLL_MS = 1_000;

/** Cancellable-by-timeout wait that must not keep the process alive on shutdown. */
function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/**
 * Upper bound on how long an incoming message waits for the previous run to
 * abort. The SDK's abort() awaits waitForIdle(), which pi-subagents' agent_end
 * drain can hold open for up to 30 minutes; blocking message handling that long
 * is what made /exit and every follow-up appear ignored.
 */
const abortWaitTimeoutMs = Number(process.env.PI_DISCORD_ABORT_WAIT_MS) || 5_000;

/** Acquisition/worst-case send budgets for prompts that are not user messages. */
const INTERNAL_DELIVERY_GATE_WAIT_MS = 5_000;
const INTERNAL_DELIVERY_TIMEOUT_MS = 30_000;

/**
 * How long a user message may hold its channel's delivery slot.
 *
 * A wedged holder used to pin the slot forever (every later prompt parked,
 * every replay failed) until the process restarted, and the first fix - 15
 * minutes - was still longer than a user waits before sending "status?". See
 * src/user-turn-delivery.ts for why a few minutes is the compromise.
 */
const userTurnDeliveryTimeoutMs = resolveUserTurnDeliveryTimeoutMs(
	process.env.PI_DISCORD_USER_TURN_DELIVERY_TIMEOUT_MS
);

/**
 * Hard ceiling for one self-heal sweep.
 *
 * Every await in the sweep used to be unbounded, and the whole sweep sits behind
 * a single in-flight latch: one slow channel stopped the replay pass for the
 * rest of the process lifetime. A sweep older than this is abandoned and a
 * fresh one is allowed to start (see src/sweep-guard.ts).
 */
const SELF_HEAL_SWEEP_HARD_CEILING_MS =
	Number(process.env.PI_DISCORD_SELF_HEAL_SWEEP_CEILING_MS) || 150_000;

/**
 * Budget for one channel's orphan-wake step inside a sweep.
 *
 * A wake that reached the session is deliberately awaited until its turn
 * settles, because the delivery slot must not be handed back while the run is
 * live - so this step can outlast the whole sweep ceiling on its own. Bounding
 * it here keeps a single wake from starving the replay pass; the turn itself is
 * left to the stall watchdog, which owns recovery for a run that will not
 * settle.
 */
const SWEEP_WAKE_STEP_TIMEOUT_MS = Number(process.env.PI_DISCORD_SWEEP_WAKE_STEP_TIMEOUT_MS) || 20_000;

/** Budget for the whole orphan-completion pass inside a sweep. */
const SWEEP_ORPHAN_PASS_TIMEOUT_MS =
	Number(process.env.PI_DISCORD_SWEEP_ORPHAN_PASS_TIMEOUT_MS) || 30_000;

/** Budget for one channel's replay inside a sweep. */
const SWEEP_REPLAY_STEP_TIMEOUT_MS =
	Number(process.env.PI_DISCORD_SWEEP_REPLAY_STEP_TIMEOUT_MS) || 60_000;

/**
 * A sweep slower than this is logged with its duration and channel count.
 *
 * The sweep had no start/end logging at all, so a hung await was invisible in
 * the journal: the only symptom was "still running from the previous tick",
 * which named the latch but not the work. Below the threshold a sweep is normal
 * housekeeping and must not add a line every minute.
 */
const SWEEP_SLOW_LOG_MS = 5_000;

/**
 * How many times one orphan wake may fail before the watchdog abandons it.
 *
 * A wake that keeps failing is a loop, not a recovery: every retry starts a
 * prompt in a channel nobody asked about. Three attempts matches the stall
 * watchdog's own confirmation budget.
 */
const ORPHAN_WAKE_MAX_ATTEMPTS = Number(process.env.PI_DISCORD_ORPHAN_WAKE_MAX_ATTEMPTS) || 3;

/** Wait between orphan wake attempts; the backoff grows linearly with the count. */
const ORPHAN_WAKE_RETRY_BACKOFF_MS =
	Number(process.env.PI_DISCORD_ORPHAN_WAKE_BACKOFF_MS) || 30_000;

/**
 * Internal prompts (scheduled, /queue, orphan wake) must not hold a channel's
 * delivery slot forever. For the orphan wake this is the window in which the
 * prompt must reach the session; once it has, the turn runs on the user-turn
 * budget instead (see src/orphan-wake-delivery.ts).
 */
async function boundedInternalDelivery<T>(
	channelId: string,
	label: string,
	send: () => Promise<T>,
	cancel: () => void
): Promise<T> {
	try {
		return await withTimeout(send(), INTERNAL_DELIVERY_TIMEOUT_MS, label);
	} catch (error) {
		cancel();
		throw error;
	}
}

/** How long /exit waits for a clean shutdown before forcing process exit. */
const shutdownHardExitTimeoutMs = Number(process.env.PI_DISCORD_SHUTDOWN_TIMEOUT_MS) || 3_000;

/**
 * Silence after which an active run is treated as wedged (see
 * src/stuck-run-decision.ts). Overridable so a canary can prove recovery works
 * without waiting 45 minutes.
 */
const stuckRunThresholdMs =
	Number(process.env.PI_DISCORD_STUCK_RUN_THRESHOLD_MS) || DEFAULT_STUCK_RUN_THRESHOLD_MS;

/**
 * Silence after a turn's final assistant message before it counts as stalled (see
 * src/post-completion-stall.ts). Overridable so a canary can prove the fast path
 * without waiting two minutes.
 */
const postCompletionStallGraceMs =
	Number(process.env.PI_DISCORD_POST_COMPLETION_STALL_MS) || POST_COMPLETION_STALL_GRACE_MS;

// ============================================================================
// Logging
// ============================================================================

function log(...args: unknown[]) {
	if (debug) {
		console.log(`[discord][${new Date().toISOString()}]`, ...args);
	}
}

// ============================================================================
// Validate Configuration
// ============================================================================

if (!discordToken) {
	console.error("[discord] ERROR: DISCORD_BOT_TOKEN environment variable is required");
	process.exit(1);
}

// ============================================================================
// Global State
// ============================================================================

let discordClient: Client | null = null;
const sessionStore = createSessionStore({ sessionDir, debug });
const typingManager = new TypingManager();
/**
 * Every post goes through this queue, in enqueue order, one whole message at a
 * time. Discord does not order concurrent REST calls, and our sends are all
 * event-driven, so without it a slow reply is overtaken by a later tool line.
 * See src/send-queue.ts.
 */
const sendQueue = new ChannelSendQueue((message) => log(message));

// ============================================================================
// Typing indicator policy wiring
// ============================================================================
/**
 * Per-channel typing state. The indicator is visible exactly while a turn is
 * active, so it can never disagree with what the session reports as busy. See
 * src/typing-policy.ts for the decision table.
 */
const typingStates = new Map<string, TypingState>();

/** Applies one typing-relevant event and the visibility it implies. */
function applyTypingEvent(channelId: string, event: TypingEvent): void {
	const previous = typingStates.get(channelId) ?? createTypingState();
	const decision = decideTyping(previous, event);

	typingStates.set(channelId, decision.state);
	if (decision.action === "show") {
		typingManager.show(channelId, createTypingChannel(channelId));
	} else if (decision.action === "hide") {
		typingManager.hide(channelId);
	} else if (decision.state.visible) {
		// "keep" carries no visibility change, but a tool that only emits activity
		// (subagent output) would otherwise never refresh the manager's dead-man
		// timer and the indicator would go dark 30 minutes into the tool. show() is
		// idempotent: already active, it only resets that timer, no REST call.
		typingManager.show(channelId, createTypingChannel(channelId));
	}
}

/** Drops per-channel typing state (session recreated, shutdown). */
function resetTypingState(channelId: string): void {
	typingStates.delete(channelId);
}


// ============================================================================
// Process resilience — scheduled prompts must survive process death
// (/kill, external kill, laptop battery, crashes). Log loudly and keep running:
// the session keeper below re-creates sessions and catches up any missed runs.
//
// One known-benign case is rate-limited instead: pi-schedule-prompt's CronWidget
// throws "extension ctx is stale after session replacement" every 30s for the
// lifetime of the process, which buries real errors in the journal.
// ============================================================================
const STALE_EXTENSION_CTX_PATTERN = "extension ctx is stale";
let staleExtensionCtxSuppressed = 0;

function isStaleExtensionCtxError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes(STALE_EXTENSION_CTX_PATTERN);
}

process.on("uncaughtException", (err) => {
	if (isStaleExtensionCtxError(err)) {
		staleExtensionCtxSuppressed++;
		if (staleExtensionCtxSuppressed % 100 === 1) {
			log(`[discord] Suppressed stale-extension-ctx exception (${staleExtensionCtxSuppressed} so far, benign)`);
		}
		return;
	}
	console.error("[discord] Uncaught exception (keeping bot alive):", err);
});
process.on("unhandledRejection", (reason) => {
	if (isStaleExtensionCtxError(reason)) {
		staleExtensionCtxSuppressed++;
		return;
	}
	console.error("[discord] Unhandled rejection (keeping bot alive):", reason);
});

// Track Discord message IDs to session entry indices for deletion handling
// Map structure: channelId -> discordMessageId -> { sessionIndex, type: 'user' | 'assistant' | 'tool' | 'thinking' }
const discordMessageToSession = new Map<string, Map<string, { sessionIndex: number; type: string }>>();
const sessionMessageIndex = new Map<string, number>(); // Track current message index per channel

// Epoch ms of the last SDK event per channel. The 60s self-heal sweep uses the
// gap together with isModelActive() to tell a wedged run (active but silent)
// from a healthy one: see src/stuck-run-decision.ts.
const lastSdkEventAt = new Map<string, number>();

// Consecutive confirming sweeps per channel. Cleared by every liveness signal,
// so recovery needs REQUIRED_CONFIRMING_SWEEPS silent sweeps in a row.
const stuckRunConfirmations = new Map<string, number>();

// Turn epochs per channel, so end-of-turn work (hide typing, drain the queue) runs
// for the turn that actually ended. An interrupt makes the SDK emit the aborted
// run's agent_end late, possibly after the next turn started. See src/turn-epoch.ts.
const turnEpochs = new TurnEpochs();

// Tool calls currently executing per channel. A running tool emits no session
// event, so silence during one is work, not a wedge. Tracked by tool-call id, and
// aged out past the watchdog threshold, so a lost `tool_execution_end` can neither
// latch the channel as busy nor make it unrecoverable. See src/in-flight-tools.ts.
const inFlightTools = new InFlightTools();


/**
 * Epoch ms of the terminal assistant message that ended this channel's turn.
 *
 * Set on `message_end` for a terminal stop reason. Cleared only when the turn
 * demonstrably moved on (see clearsTerminalMarker in src/stall-evidence.ts), so
 * its presence means "the turn's last message is on disk and nothing has
 * happened since" — the signature of a run whose settle path never finished.
 *
 * Interruption and end-of-run events deliberately do NOT clear it: our own abort
 * emits them, and clearing there erased the evidence at exactly the moment the
 * run went dead (2026-11-15, a 10-hour wedge).
 *
 * See src/post-completion-stall.ts.
 */
const terminalMessageAt = new Map<string, number>();

/**
 * Consecutive identical refusals from the post-completion stall check.
 *
 * Escalates a bookkeeping refusal that never changes into a recovery, because
 * the refused gate may itself be an artefact of the wedge. Reset by every
 * liveness event (stampSdkActivity) and by every recovery. See
 * shouldEscalateStallRefusal in src/stall-evidence.ts.
 */
const stallRefusalStreaks = new Map<string, { refusal: PostCompletionStallRefusal; count: number }>();

/**
 * Epoch ms until which our own interrupt is still landing.
 *
 * An abort makes the SDK emit events (an aborted message, agent_end, settles).
 * Those are not the model working, so they must not refresh the silence clock —
 * otherwise every user prompt postpones the idle watchdog's recovery by resetting
 * its 45-minute threshold, which is how a wedge survived 10 hours of someone
 * asking "is it stuck?".
 */
const interruptLivenessMutedUntil = new Map<string, number>();

/** How long an issued interrupt may keep muting liveness stamps. */
const INTERRUPT_LIVENESS_MUTE_MS = 30_000;

/**
 * How long after an interrupt its delayed `agent_end` may still be recognised.
 *
 * The aborted run's end lands while the next turn is running only when the bounded
 * abort wait expired and the message was delivered anyway — seconds to minutes later,
 * not hours. Past this window the mark describes an end that never arrived, so a
 * later turn's end must be treated as its own rather than suppressed.
 */
const INTERRUPT_STALE_END_WINDOW_MS = 5 * 60_000;

/** Record that we asked this channel's session to abort. */
function noteInterruptIssued(channelId: string): void {
	interruptLivenessMutedUntil.set(channelId, Date.now() + INTERRUPT_LIVENESS_MUTE_MS);
	// The aborted run's agent_end lands late, possibly after the next turn started.
	// Record the turn we are interrupting so that end can be recognised as stale.
	turnEpochs.noteInterrupt(channelId);
}

/** Whether an event right now would be our own interrupt landing rather than work. */
function livenessMuted(channelId: string): boolean {
	const until = interruptLivenessMutedUntil.get(channelId);
	if (until === undefined) return false;
	if (Date.now() > until) {
		interruptLivenessMutedUntil.delete(channelId);
		return false;
	}
	return true;
}

/**
 * Note one refusal of the stall check and return the streak length.
 *
 * A different refusal means different evidence, so the streak restarts; only an
 * unchanging answer accumulates.
 */
function recordStallRefusal(channelId: string, refusal: PostCompletionStallRefusal): number {
	const previous = stallRefusalStreaks.get(channelId);
	const count = previous && previous.refusal === refusal ? previous.count + 1 : 1;
	stallRefusalStreaks.set(channelId, { refusal, count });
	return count;
}

/** Whether the event is the assistant message that ends a turn (not a tool batch). */
function isTerminalAssistantMessage(event: AgentSessionEvent): boolean {
	if (event.type !== "message_end") return false;
	if (event.message.role !== "assistant") return false;
	return isTerminalStopReason(event.message.stopReason);
}

/**
 * Record SDK activity for a channel.
 *
 * Every liveness signal goes through here so the watchdog's silence
 * measurement and its confirmation streak can never drift apart.
 */
function stampSdkActivity(channelId: string): void {
	lastSdkEventAt.set(channelId, Date.now());
	stuckRunConfirmations.delete(channelId);
	// Real work arrived, so a stall refusal that was accumulating evidence of
	// staleness no longer holds.
	stallRefusalStreaks.delete(channelId);
}

/**
 * Pids of this process's live children, excluding the probe's own `ps` child
 * and any zombie children.
 *
 * The last-resort liveness probe before the watchdog destroys a session: sync
 * subagent runs and process-tool commands are real child processes, and their
 * silence must never be read as a wedge even if the gate accounting were wrong.
 *
 * An empty list is also returned when `ps` is unavailable — the event/tool/
 * subagent gates still apply, and refusing to recover at all would restore the
 * wedge this watchdog exists to clear.
 */
async function findLiveChildPids(): Promise<number[]> {
	return probeLiveChildProcesses();
}

// The run store is a diagnostic, so an unresolvable one must be reported once
// rather than on every recovery attempt (a sweep can hit several channels).
let runStoreUnavailableLogged = false;

/**
 * One-line snapshot of the async-run store, with a read failure folded into the
 * same string so a caller can always print a single line.
 *
 * `failed` lets the callers that must not repeat themselves (a sweep can hit
 * several channels) distinguish "no runs" from "could not tell".
 */
function outstandingRunsSnapshot(): { snapshot: string; failed: boolean } {
	try {
		const summary = summarizeRunStore();
		if (summary.error) {
			return {
				snapshot: `${formatOutstandingRuns([])} (store unavailable: ${summary.error})`,
				failed: true,
			};
		}
		return { snapshot: formatOutstandingRuns(summary.runs), failed: false };
	} catch (err) {
		return {
			snapshot: `${formatOutstandingRuns([])} (snapshot failed: ${String(err)})`,
			failed: true,
		};
	}
}

/**
 * Log which subagent runs are outstanding before a session is torn down.
 *
 * The watchdog's own reason string describes the parent (idle, stalled) but not
 * the child that pinned it. An outstanding run with a live pid and a growing age
 * is the signature of a runner that never terminalised its status, which is what
 * keeps the drain — and therefore the settle path — waiting.
 *
 * Never throws and never blocks: a failed snapshot must not cost the recovery
 * that is already justified.
 */
function logOutstandingSubagentRuns(channelId: string): void {
	const { snapshot, failed } = outstandingRunsSnapshot();
	if (failed) {
		if (runStoreUnavailableLogged) return;
		runStoreUnavailableLogged = true;
	}
	// The delivery slot is the other half of the wedge: a run can be gone (nothing
	// outstanding) while its abandoned holder still owns the channel's slot. Name
	// the holder and its age here, so the next journal line distinguishes
	// "drain still working" from "slot pinned by a session that no longer exists".
	console.warn(`[watchdog] ${channelId} ${snapshot} ${describeDeliverySlot(channelId)}`);
}

/** Holder state of the channel's delivery slot, for the recovery snapshot. */
function describeDeliverySlot(channelId: string): string {
	try {
		const { busy, heldForMs } = channelDeliveryGate.snapshot(channelId);
		return busy ? `gate busy heldFor=${Math.round(heldForMs / 1000)}s` : "gate idle";
	} catch (err) {
		return `gate snapshot failed: ${String(err)}`;
	}
}

/**
 * How often a refusing stall check may repeat its snapshot for one channel.
 *
 * The sweep runs every 60s and a legitimate drain can hold for 30 minutes, so an
 * unthrottled line would be noise exactly when nothing is wrong. Five minutes
 * keeps a wedged channel visible without burying the journal.
 */
const STALL_REFUSAL_LOG_INTERVAL_MS = 5 * 60_000;

/** Last time each channel logged a refused stall check, for the throttle above. */
const stallRefusalLoggedAt = new Map<string, number>();

/** Last time each channel logged an unattributable subagent run, same throttle. */
const unattributedRunLoggedAt = new Map<string, number>();

/**
 * Throttle key for counted runs whose `sessionId` maps to no channel.
 *
 * Separate from `unattributedRunLoggedAt` on purpose: that one counts runs this
 * channel *released*, this one counts runs it *credited* with weaker evidence.
 * Sharing a key would make the two rates indistinguishable in the journal.
 */
const countedUnattributedLoggedAt = new Map<string, number>();

/** Total counted-but-unattributable runs seen since start, logged with the rate. */
let countedUnattributedTotal = 0;

/** Throttle key for hold-cap trips (platforms where pid state cannot be classified). */
const holdCappedLoggedAt = new Map<string, number>();

/**
 * Log why the stall fast path refused, with the run snapshot.
 *
 * Every reason is logged, not just the subagent gate: the one refusal that was
 * silenced here (`no-terminal-message`) is precisely the one that hid a 10-hour
 * wedge, and a refusal nobody can see is indistinguishable from a detector that
 * never ran. The throttle keeps a healthy 30-minute drain from burying the
 * journal.
 */
function logStallRefusal(channelId: string, refusal: PostCompletionStallRefusal): void {
	const now = Date.now();
	const last = stallRefusalLoggedAt.get(channelId) ?? 0;
	if (now - last < STALL_REFUSAL_LOG_INTERVAL_MS) return;
	stallRefusalLoggedAt.set(channelId, now);
	try {
		const summary = summarizeRunStore();
		const snapshot = summary.error
			? `${formatOutstandingRuns([])} (store unavailable: ${summary.error})`
			: formatOutstandingRuns(summary.runs);
		console.warn(`[watchdog] ${channelId} stall check refused by ${refusal} - ${snapshot}`);
	} catch (err) {
		console.warn(`[watchdog] ${channelId} stall check refused by ${refusal} (snapshot failed: ${String(err)})`);
	}
}


// Track the last thinking message ID per channel for editing
const lastThinkingMessageId = new Map<string, string>();

// Track previous token counts per channel for utilization alerts
const previousTokens = new Map<string, { contextPercent: number; inputTokens: number; outputTokens: number }>();

// Track queued prompts per channel (persisted to disk)
const promptQueue = new Map<string, string[]>();
// Claims for prompts already handed to an idle session. Held until the new
// turn settles so a second /queue in the startup window cannot dispatch twice.
// Claims are session-scoped: a watchdog rebuild cannot be blocked by a claim
// whose disposed session never settled.
const queuedPromptDispatches = new QueuedPromptDispatchTracker();
const queuedPromptSettleRechecks = new SettleRecheckTracker();

// User messages parked because the channel was still draining background
// subagent work. Persisted to disk so a wedged run (or a restart) cannot lose
// them; entries are removed once the message shows up in the session.
const pendingMessages = createPendingMessageStore(join(sessionDir, PENDING_MESSAGES_FILE));

// One delivery at a time per channel: branching the pi session tree is a
// mutation of shared state, so an arriving message must not branch while the
// previous turn is still appending to that tree. See src/delivery-gate.ts.
const channelDeliveryGate = createChannelDeliveryGate();

//
// Deploy drain: while `scripts/deploy.sh` replaces this process, nothing new may
// start. The deploy script raises SIGUSR1, waits for the marker to report
// `idle=1`, and lowers SIGUSR2 if it aborts; a signal was chosen over an HTTP
// endpoint because the deploy already owns the unit. See src/drain.ts.
const drain = createDrainController({ markerPath: join(defaultStateDir(), DRAIN_MARKER_FILENAME) });

/**
 * How often the drain marker is refreshed while draining.
 *
 * The deploy script treats a marker that stops advancing as a dead process and
 * proceeds with the restart, so this only has to be much shorter than the
 * script's staleness window (15s) and long enough to be free.
 */
const DRAIN_POLL_INTERVAL_MS = Number(process.env.PI_DISCORD_DRAIN_POLL_MS) || 2_000;

/**
 * Is this process safe to restart right now?
 *
 * Only live work counts: an active turn, a subagent child (sync or async), a
 * tool call in flight, a held delivery slot or a reply still in the send queue.
 *
 * Parked messages, the `/queue` prompt list and scheduled jobs are deliberately
 * excluded: they are durable on disk and the next process replays them, so
 * waiting for them would block the deploy on exactly the work that is safe to
 * postpone. Reporting `idle=1` with messages parked is correct, not a leak.
 */
function describeDrainIdle(): { idle: boolean; reason: string } {
	for (const channelId of sessionStore.keys()) {
		const discordSession = sessionStore.get(channelId);
		if (!discordSession) continue;
		if (discordSession.isModelActive()) return { idle: false, reason: `${channelId} model active` };
		if (discordSession.hasActiveSubagentWork()) return { idle: false, reason: `${channelId} subagent work running` };
		if (inFlightTools.size(channelId) > 0) return { idle: false, reason: `${channelId} tool call in flight` };
		if (channelDeliveryGate.snapshot(channelId).busy) return { idle: false, reason: `${channelId} delivery slot held` };
		if (sendQueue.pendingCount(channelId) > 0) return { idle: false, reason: `${channelId} replies still sending` };
	}
	return { idle: true, reason: "idle" };
}

/** Refresh the marker with the current idle verdict (no-op when not draining). */
function refreshDrainMarker(): void {
	if (!drain.isDraining()) return;
	const { idle, reason } = describeDrainIdle();
	drain.reportIdle(idle, reason);
}

/**
 * Enter drain mode: refuse to start anything new, let running work finish.
 *
 * Idempotent — a repeated SIGUSR1 only refreshes the marker, so the deploy
 * script can signal freely without knocking the process out of drain.
 */
function enterDrain(source: string): void {
	const started = drain.drain(source);
	if (started) {
		console.warn(
			`[drain] draining: no new turns will be accepted (${source}) - running work may finish, ` +
				`parked messages replay after the restart`
		);
	} else {
		console.warn(`[drain] ${source}: already draining, marker refreshed`);
	}
	// A parked channel must not keep showing "typing…": the indicator is driven by
	// turn events, and no turn is starting while draining.
	for (const channelId of [...typingStates.keys()]) {
		resetTypingState(channelId);
		typingManager.hide(channelId);
	}
	refreshDrainMarker();
}

/** Leave drain mode and remove the marker so the deploy script stops waiting. */
function leaveDrain(source: string): void {
	if (!drain.isDraining()) {
		drain.clearMarker();
		return;
	}
	drain.undrain();
	console.warn(`[drain] undrained (${source}): accepting turns again`);
}

/**
 * Keep the marker's `updatedMs` advancing while draining.
 *
 * The deploy script reads a frozen marker as "the process is gone" and stops
 * waiting, so this timer is what makes the drain self-limiting: no matter what
 * a wedged run does, the deploy can always proceed.
 */
const drainPoll = setInterval(refreshDrainMarker, DRAIN_POLL_INTERVAL_MS);
drainPoll.unref?.();

/**
 * Persist a user message that must not reach the agent yet, so the next process
 * replays it instead of losing it.
 *
 * The single park path: the message handler's admission check, the drain gate and
 * a busy delivery slot all land here, so there is one durable queue and one
 * replay loop (`replayPendingMessages`). Returns false when the message carries
 * no text (attachments only) and therefore cannot be replayed.
 */
function parkUserMessage(
	channelId: string,
	message: {
		id: string;
		content?: string | null;
		reference?: { messageId?: string } | null;
		author?: { id?: string; username?: string } | null;
	},
	reason: string
): boolean {
	const text = message.content ?? "";
	if (!text.trim()) return false;
	pendingMessages.add({
		channelId,
		discordMessageId: message.id,
		authorId: message.author?.id,
		authorName: message.author?.username,
		content: text,
		isReply: !!message.reference,
		queuedAt: Date.now(),
		parentDiscordMessageId: message.reference?.messageId,
		reason,
	});
	return true;
}

// Detached subagents survive an interrupt; a result that lands after a newer
// user message is stale and needs parent reconciliation before being presented.
const delegationFreshness = createDelegationFreshnessTracker();

//
// Background completions already announced by the orphan watchdog. Persisted so a
// restart cannot wake the same completion twice and post its report again.
// See src/completion-orphans.ts.
const orphanWakes = createOrphanWakeStore(join(sessionDir, ORPHAN_WAKES_FILE));

// Failed wake attempts per key, so a wake that never reaches the session is
// abandoned loudly instead of being re-injected on every sweep. Process-local on
// purpose: the durable `orphanWakes` store records delivery, not failures.
const orphanWakeAttempts = createWakeAttemptLedger({
	maxAttempts: ORPHAN_WAKE_MAX_ATTEMPTS,
	backoffMs: ORPHAN_WAKE_RETRY_BACKOFF_MS,
});

// Track active session labels per channel (set via /label or /session [label])
const sessionLabels = new Map<string, string>();

// ============================================================================
// Per-channel output visibility settings (/hide, /show) — persisted to disk
// ============================================================================

interface ChannelOutputSettings {
	hideThinking: boolean;
	hideTools: boolean;
	hideThinkingMode: boolean;
}

const channelOutputSettings = new Map<string, ChannelOutputSettings>();

function getChannelOutputSettings(channelId: string): ChannelOutputSettings {
	let settings = channelOutputSettings.get(channelId);
	if (!settings) {
		settings = { hideThinking: false, hideTools: false, hideThinkingMode: false };
		channelOutputSettings.set(channelId, settings);
	}
	return settings;
}

function saveChannelOutputSettings(): void {
	try {
		const obj: Record<string, ChannelOutputSettings> = {};
		for (const [ch, s] of channelOutputSettings) {
			if (s.hideThinking || s.hideTools || s.hideThinkingMode) obj[ch] = s;
		}
		writeFileSync(join(sessionDir, "channel-output-settings.json"), JSON.stringify(obj, null, 2));
	} catch {}
}

function loadChannelOutputSettings(): void {
	try {
		const path = join(sessionDir, "channel-output-settings.json");
		if (existsSync(path)) {
			const obj = JSON.parse(readFileSync(path, "utf-8"));
			for (const [ch, s] of Object.entries(obj)) {
				const raw = s as Record<string, unknown>;
				channelOutputSettings.set(ch, {
					hideThinking: raw.hideThinking === true,
					hideTools: raw.hideTools === true,
					hideThinkingMode: raw.hideThinkingMode === true,
				});
			}
		}
	} catch {}
}

function savePromptQueue(): void {
	try {
		const obj: Record<string, string[]> = {};
		for (const [ch, q] of promptQueue) {
			if (q.length > 0) obj[ch] = q;
		}
		writeFileSync(join(sessionDir, "queues.json"), JSON.stringify(obj, null, 2));
	} catch {}
}

function loadPromptQueue(): void {
	try {
		const path = join(sessionDir, "queues.json");
		if (existsSync(path)) {
			const obj = JSON.parse(readFileSync(path, "utf-8"));
			for (const [ch, q] of Object.entries(obj)) {
				promptQueue.set(ch, q as string[]);
			}
		}
	} catch {}
}

/** Build a map of session UUID → channel ID by scanning Discord session files. */
function buildSessionChannelMap(): Map<string, string> {
	const uuidToChannel = new Map<string, string>();
	const sessionDir = join(homedir(), ".pi-discord", "sessions");
	if (!existsSync(sessionDir)) return uuidToChannel;
	try {
		for (const file of readdirSync(sessionDir)) {
			const match = file.match(/^discord-(\d+)\.jsonl$/);
			if (!match) continue;
			const chId = match[1];
			try {
				const firstLine = readFileSync(join(sessionDir, file), "utf-8").split("\n")[0];
				const meta = JSON.parse(firstLine);
				if (meta.id) uuidToChannel.set(meta.id, chId);
			} catch {}
		}
	} catch {}
	return uuidToChannel;
}

/**
 * Channels whose "binding already current" debug line has been logged, so the
 * 60s keeper does not repeat it for every job on every tick.
 */
const bindSkipLogged = new Set<string>();

/**
 * Point every job of a Discord channel at the channel's LIVE session UUID.
 *
 * The live runtime id (`getSessionStats().sessionId`) is the only source of
 * truth: it is exactly what pi-schedule-prompt compares against at fire time
 * (scheduler.ts:61, :205-211), and a mismatch makes it return silently, with
 * no log anywhere.
 *
 * Writes only when the stored id differs. Rewriting an equal id would be a
 * no-op for correctness but a write race for the scheduler: it arms the cron
 * against the id it loaded, and the store being touched after that point is
 * what used to orphan jobs on every restart.
 *
 * Returns true when the store was modified.
 */
function setChannelJobsSessionSync(channelId: string, sessionId: string): boolean {
	const path = join(process.cwd(), ".pi", "schedule-prompts.json");
	if (!existsSync(path)) return false;
	try {
		const data = JSON.parse(readFileSync(path, "utf-8"));
		const jobs: ScheduledJobLike[] = data.jobs || [];
		let dirty = false;
		let loggedSkip = false;
		for (const job of jobs) {
			if (!jobBelongsToChannel(job, channelId)) continue;
			if (!jobNeedsRebind(job, channelId, sessionId)) {
				if (!loggedSkip) loggedSkip = true;
				continue;
			}
			job.session = sessionId;
			dirty = true;
			console.log(`[discord] Bound job ${job.name || job.id} to session ${sessionId} for channel ${channelId}`);
		}
		if (dirty) {
			writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
		}
		if (!dirty && loggedSkip) {
			const key = `${channelId}:${sessionId}`;
			if (!bindSkipLogged.has(key)) {
				bindSkipLogged.add(key);
				console.log(`[discord] Job binding already current for channel ${channelId} (session ${sessionId}) - no write`);
			}
		}
		return dirty;
	} catch {}
	return false;
}

/**
 * Rebind all scheduled jobs for a channel to the channel's live session UUID.
 * Called after any operation that replaces/recreates the session (/session,
 * /compact, /clear, /resume, /cwd) and every 60s by the session keeper as a
 * self-heal. A stale binding (job.session pointing at a replaced session) is
 * silently skipped by BOTH the pi-schedule-prompt extension (isLoadedFor) and
 * the keeper's catch-up, so leaving it stale means the job never fires again.
 */
function rebindChannelJobsToLiveSession(channelId: string): void {
	const discordSession = sessionStore.get(channelId);
	if (!discordSession) return;
	const sessionId = discordSession.session.getSessionStats().sessionId;
	if (setChannelJobsSessionSync(channelId, sessionId)) {
		console.log(`[discord] Rebound scheduled jobs to live session ${sessionId} for channel ${channelId}`);
	}
}

/**
 * Restore sessions for channels with scheduled prompts.
 *
 * On startup, reads schedule-prompts.json, creates Discord sessions for every
 * channel with a scheduled job so the pi-schedule-prompt scheduler has a live
 * session to fire into, and then binds each job to that session's runtime id.
 *
 * CRITICAL: never bind from the on-disk session file's meta id. That is a
 * second source of truth for the same value and the two disagree whenever a
 * session is recreated; the scheduler compares the stored id against the live
 * one at fire time (scheduler.ts:61, :205-211) and skips silently on mismatch.
 * Binding happens once, after the session exists, from the live id only.
 *
 * Also never bind before the session exists: `job.session` must not be deleted
 * (undefined makes the job fire in ALL channels, isLoadedFor returns true).
 */
function restoreScheduledSessions(): void {
	try {
		const path = join(process.cwd(), ".pi", "schedule-prompts.json");
		if (!existsSync(path)) return;

		const data = JSON.parse(readFileSync(path, "utf-8"));
		const jobs: any[] = data.jobs || [];
		if (jobs.length === 0) return;

		// Build UUID → channelId map from existing Discord sessions
		const uuidToChannel = buildSessionChannelMap();

		let dirty = false;
		const channelsToCreate = new Set<string>();

		for (const job of jobs) {
			// --- Resolve channel from description (persisted format) ---
			const descMatch = job.description?.match(/^channel:(\d+)/);
			if (descMatch) {
				channelsToCreate.add(descMatch[1]);
			}

			// --- Resolve channel from session UUID ---
			if (job.session) {
				const chId = uuidToChannel.get(job.session);
				if (chId) {
					channelsToCreate.add(chId);
					// Persist the channel association so we don't need the UUID next time
					if (!job.description?.startsWith("channel:")) {
						job.description = `channel:${chId} - ${job.description || "auto"}`;
						dirty = true;
					}
					// Keep job.session — the session file still exists with this UUID.
					// getOrCreate() below will open the existing file, preserving the UUID.
				} else if (descMatch) {
					// Stale session UUID, but the job is routable by channel. Keep the
					// stale id in the file for now (deleting it would make the job fire
					// in every channel); it is rewritten from the live id below, after
					// the channel's session has been created.
				} else {
					// No channel info at all — truly orphaned session reference.
					// Safe to delete because there's no way to route it.
					delete job.session;
					dirty = true;
				}
			} else if (descMatch) {
				// Job has channel info but no session field. Leave it unbound until
				// the live session exists: binding from the on-disk file id here is
				// what created the second source of truth. The scheduler re-reads the
				// store at fire time, so binding after creation is sufficient.
			}
		}

		// Save ONLY if we have non-stale updates (description changes, orphaned sessions cleared)
		// Do NOT save stale-session deletions — we'll update those after creating sessions.
		if (dirty) {
			writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
			console.log(`[discord] Prepared session references, identified ${channelsToCreate.size} channel(s) for scheduled prompts`);
		}

		// Now create sessions for all identified channels, then bind each job to
		// the session's live runtime id. A single creation pass - the old code
		// disposed and re-created the session twice to "pick up" the rebind,
		// which minted a new UUID on every pass and never converged.
		const promises: Array<Promise<void>> = [];
		for (const chId of channelsToCreate) {
			console.log(`[discord] Pre-creating session for scheduled channel ${chId}`);
			const p = sessionStore.getOrCreate(chId).then((discordSession) => {
				const sessionId = discordSession.session.getSessionStats().sessionId;
				setChannelJobsSessionSync(chId, sessionId);
			}).catch((err) => {
				console.error(`[discord] Failed to pre-create session for ${chId}:`, err);
			});
			promises.push(p);
		}

		Promise.all(promises).then(() => {
			if (dirty) {
				try {
					writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
					console.log(`[discord] Saved job session bindings`);
				} catch {}
			}
		}).catch(() => {});
	} catch {}
}

/**
 * Periodically ensure that every enabled cron job has a live Discord session.
 *
 * pi-schedule-prompt only fires while a session is open in this directory.
 * Since pi-discord creates sessions on-demand when users chat, cron jobs at
 * quiet hours would be silently skipped. This keeper checks every 60 seconds
 * and creates sessions for any channel that has an enabled scheduled job but
 * no active session.
 *
 * CRITICAL: Never deletes `job.session` first — setting it to undefined makes
 * the job fire in ALL channels (isLoadedFor returns true for everyone) — and
 * never binds from the on-disk session file either. The session is created once
 * per channel and the job is then bound to that session's live runtime id; the
 * scheduler re-reads the store at fire time, so it does not need to be re-armed
 * for a rebind to take effect.
 */
function startSessionKeeper(deps: {
	subscribedSessions: Set<string>;
	sessionSubscriptions: Map<string, SessionSubscription>;
	/** Channels currently being rebuilt by the stale-run watchdog. */
	recoveringChannels: Set<string>;
}): void {
	/**
	 * Ensure the channel's session is subscribed so agent output (from the
	 * extension's on-time fires AND our catch-up fires) is forwarded to Discord.
	 * Subscriptions normally only exist after a user message; without this,
	 * a keeper-created session's scheduled run would be invisible.
	 */
	async function ensureCronSubscription(chId: string): Promise<void> {
		const discordSession = sessionStore.get(chId);
		if (!discordSession) return;
		const sessionId = discordSession.session.getSessionStats().sessionId;
		if (cronSubscribedSessions.get(chId) === sessionId) return;
		// The channel's session may already be subscribed from a user message
		// (handleMessage) — subscribeToSession appends a listener without dedup,
		// so subscribing again would make every agent event fire TWICE and the
		// user would receive every thinking block / response / tool message
		// twice. If a subscription already exists, just record the binding for
		// this pass and move on.
		if (deps.subscribedSessions.has(chId)) {
			cronSubscribedSessions.set(chId, sessionId);
			return;
		}
		// The watchdog is midway through replacing this channel's session; it
		// re-subscribes when it finishes, so subscribing here would add a second
		// listener and post every event twice.
		if (deps.recoveringChannels.has(chId)) return;
		const channel = await fetchChannelObject(chId);
		if (!channel) return;
		try {
			const sub = subscribeToSession(discordSession.session, chId, channel, typingManager, sessionDir, getChannelOutputSettings);
			deps.sessionSubscriptions.set(chId, sub);
			deps.subscribedSessions.add(chId);
			cronSubscribedSessions.set(chId, sessionId);
			console.log(`[discord] Subscribed cron session for channel ${chId} (session ${sessionId})`);
		} catch (err) {
			console.error(`[discord] Failed to subscribe cron session for channel ${chId}:`, err);
		}
	}

	/**
	 * Fire any scheduled job whose fire time was missed (bot was down: /kill,
	 * crash, deploy restart, laptop off). This is what makes the schedule
	 * survive process death — the extension only fires while its session is
	 * alive and has loaded the job; the bot catches up the rest.
	 *
	 * Due slots are computed from the cron expression (see schedule-catchup.ts),
	 * NOT from `nextRun`: pi-schedule-prompt only persists `nextRun` after a
	 * successful fire, so gating on it made a never-fired job impossible to
	 * catch up, forever.
	 */
	const catchupInFlight = new Set<string>();
	const catchupSkipLogged = new Set<string>();

	async function fireMissedScheduledJobs(chId: string, jobs: any[]): Promise<void> {
		const discordSession = sessionStore.get(chId);
		if (!discordSession) return;
		// Drain (deploy in progress): a scheduled prompt starts a run, so the whole
		// catch-up pass waits. Nothing is advanced here — `lastRun`/`nextRun` are only
		// written after the decision to fire — so the slot is still found missing by
		// the next process and fires from its catch-up instead of being skipped.
		if (drain.isDraining()) {
			log(`[drain] skipped ${jobs.length} scheduled job(s) for ${chId}: draining`);
			return;
		}
		const sessionId = discordSession.session.getSessionStats().sessionId;
		const now = Date.now();

		for (const job of jobs) {
			const decision = decideCatchup(job, { nowMs: now });

			if (decision.action === "none") {
				// Only the never-fired case is worth a line: that is the state the
				// old `!job.nextRun` gate hid completely, and it is the one that
				// looks like "the scheduler is broken" from the outside.
				if (!job.nextRun && decision.reason !== "disabled" && decision.reason !== "not-cron" && !catchupSkipLogged.has(job.id)) {
					catchupSkipLogged.add(job.id);
					console.log(
						`[discord] Catch-up: job "${job.name}" (${job.id}) not fired - reason=${decision.reason}, ` +
						`anchor=${decision.anchor?.source ?? "none"}${decision.anchor?.anchorMs ? ` (${new Date(decision.anchor.anchorMs).toISOString()})` : ""}`,
					);
				}
				continue;
			}

			// Session-bound jobs only fire in their own session (same rule as
			// pi-schedule-prompt's isLoadedFor).
			if (job.session && job.session !== sessionId) {
				console.log(`[discord] Catch-up: job "${job.name}" (${job.id}) is bound to ${job.session}, not this session ${sessionId} - skipping`);
				continue;
			}

			// Two overlapping sweeps (60s tick + initial run) must not double-fire.
			if (catchupInFlight.has(job.id)) continue;
			catchupInFlight.add(job.id);

			const slot = decision.slot!;
			const missed = decision.missedSlots ?? 1;
			console.log(
				`[discord] Catching up missed scheduled job "${job.name}" (${job.id}) for channel ${chId}: ` +
				`${missed} slot(s) since ${decision.anchor?.source ?? "unknown"}, firing the most recent (${slot.toISOString()})`,
			);

			// Advance BEFORE delivering so a crash in between cannot re-fire the
			// same slot: lastRun is set to the SLOT time (not now), so the next
			// tick sees no due slot. Older missed slots are coalesced into this
			// one rather than dumped into the channel as a burst of stale runs.
			const nextRun = getNextCronRun(job.schedule) ?? new Date(now + 24 * 3600 * 1000).toISOString();
			updateScheduledJob(job.id, {
				lastRun: slot.toISOString(),
				lastStatus: "success",
				runCount: (job.runCount ?? 0) + 1,
				nextRun,
			});

			const channel = await fetchChannelObject(chId);
			if (channel) {
				sendToDiscord(
					channel,
					`⏰ Running scheduled job **"${job.name}"** — was scheduled for ${slot.toLocaleString("en-GB", { timeZone: "Europe/Amsterdam" })}, executing now (it missed its scheduled time — e.g. the bot was offline or the session was recreated).`,
				).catch(() => {});
			}

			// Inject the prompt through the same per-channel slot as user messages;
			// the cron subscription forwards the agent's response to Discord.
			void (async () => {
				try {
					const outcome = await channelDeliveryGate.tryRun(chId, INTERNAL_DELIVERY_GATE_WAIT_MS, async () => {
						const leafBefore = discordSession.session.sessionManager.getLeafId();
						await boundedInternalDelivery(
							chId,
							`scheduled prompt ${job.id}`,
							() => discordSession.session.sendUserMessage([{ type: "text", text: job.prompt }]),
							() => { void discordSession.abortModelActivities().catch(() => {}); }
						);
						recordDeliveredMessage({
							sessionDir,
							channelId: chId,
							sessionManager: discordSession.session.sessionManager,
							leafBefore,
							isReply: false,
						});
					});
					if (!outcome.acquired) throw new Error("delivery slot busy");
				} catch (err) {
					console.error(`[discord] Failed to deliver scheduled prompt ${job.id}:`, err);
					// Delivery failed — roll lastRun back so the next tick retries.
					updateScheduledJob(job.id, { lastStatus: "error", lastRun: job.lastRun, nextRun: job.nextRun });
				} finally {
					catchupInFlight.delete(job.id);
				}
			})();
		}
	}

	/**
	 * One full scheduled-check pass: ensure sessions exist for channels with
	 * enabled jobs, subscribe them, and catch up any missed runs.
	 */
	async function runScheduledCheck(): Promise<void> {
		// Drain (deploy in progress): the keeper both creates sessions and fires
		// catch-ups, neither of which may happen while the process is being replaced.
		if (drain.isDraining()) {
			log("[drain] skipped scheduled-check pass: draining for deploy");
			return;
		}
		const path = join(process.cwd(), ".pi", "schedule-prompts.json");
		if (!existsSync(path)) return;

		const data = JSON.parse(readFileSync(path, "utf-8"));
		const jobs: any[] = data.jobs || [];

		// Map channel -> enabled jobs, and which channels still need a session.
		const channelJobs = new Map<string, any[]>();
		const channelsNeeded = new Set<string>();
		for (const job of jobs) {
			if (!job.enabled) continue;
			const descMatch = job.description?.match(/^channel:(\d+)/);
			if (!descMatch) continue;
			const chId = descMatch[1];
			if (!channelJobs.has(chId)) channelJobs.set(chId, []);
			channelJobs.get(chId)!.push(job);
			if (!sessionStore.has(chId)) channelsNeeded.add(chId);
		}
		if (channelJobs.size === 0) return;

		// --- Create sessions for channels that don't have one ---
		// One creation pass per channel, then bind the job to the live runtime id.
		// The old flow pre-bound from the on-disk file id and then disposed and
		// re-created the session to "pick up" the rebind, which minted a fresh
		// UUID each pass and left the store rewritten after the cron was armed.
		for (const chId of channelsNeeded) {
			try {
				const discordSession = await sessionStore.getOrCreate(chId);
				const sessionId = discordSession.session.getSessionStats().sessionId;
				setChannelJobsSessionSync(chId, sessionId);
				console.log(`[discord] Session keeper: created session for channel ${chId} (session ${sessionId})`);
			} catch (err) {
				console.error(`[discord] Session keeper: failed to create session for ${chId}:`, err);
			}
		}

		// --- Rebind stale bindings, subscribe, and catch up missed runs ---
		for (const [chId, channelJobsArr] of channelJobs) {
			// Self-heal: if the channel's live session UUID drifted from the jobs'
			// binding (any /session, /compact, /clear, /resume, /cwd or crash can
			// orphan them), rebind now — otherwise BOTH the extension (isLoadedFor)
			// and the catch-up below silently skip the job forever.
			rebindChannelJobsToLiveSession(chId);
			// Re-read jobs so fireMissedScheduledJobs sees the corrected binding.
			let freshJobs: any[] = channelJobsArr;
			try {
				const fresh = JSON.parse(readFileSync(path, "utf-8"));
				freshJobs = (fresh.jobs || []).filter((j: any) => j.description?.startsWith(`channel:${chId}`));
			} catch {}
			await ensureCronSubscription(chId);
			await fireMissedScheduledJobs(chId, freshJobs);
		}
	}

	// Run once shortly after startup so missed runs (crash, /kill, battery
	// death) fire soon after the bot comes back — no need to wait for the
	// first 60s tick.
	setTimeout(() => {
		runScheduledCheck().catch((err) => console.error(`[discord] Initial scheduled check error:`, err));
	}, 10_000);

	setInterval(() => {
		runScheduledCheck().catch((err) => console.error(`[discord] Session keeper error:`, err));
	}, 60_000);
}

/**
 * Cached Discord channel objects for cron delivery (avoids repeated fetches).
 */
const cronChannelCache = new Map<string, DMChannel | TextChannel | NewsChannel>();

/** Bound on one Discord channel fetch; see fetchChannelObject(). */
const CHANNEL_FETCH_TIMEOUT_MS = Number(process.env.PI_DISCORD_CHANNEL_FETCH_TIMEOUT_MS) || 10_000;

/**
 * channelId -> sessionId that the cron subscription is currently bound to.
 */
const cronSubscribedSessions = new Map<string, string>();

/**
 * Fetch (and cache) the Discord channel object for a channel ID.
 *
 * Bounded: `channels.fetch()` has no timeout of its own, and this is called from
 * the sweep's recovery, wake and replay paths. A fetch that never returned would
 * therefore hang the very pass that exists to recover hung channels - so a
 * timeout is reported as "channel unavailable" (the caller's existing answer for
 * a fetch that failed) instead of being awaited forever.
 */
async function fetchChannelObject(chId: string): Promise<DMChannel | TextChannel | NewsChannel | undefined> {
	const cached = cronChannelCache.get(chId);
	if (cached) return cached;
	if (!discordClient) return undefined;
	try {
		const fetched = await withTimeout(
			discordClient.channels.fetch(chId),
			CHANNEL_FETCH_TIMEOUT_MS,
			`channel fetch for ${chId}`
		);
		const channel = fetched as DMChannel | TextChannel | NewsChannel | null;
		if (channel) cronChannelCache.set(chId, channel);
		return channel ?? undefined;
	} catch (err) {
		console.error(`[discord] Failed to fetch channel ${chId}:`, err);
		return undefined;
	}
}

/**
 * Compute the next occurrence of a 6-field cron expression (local timezone,
 * same as pi-schedule-prompt/croner). Returns an ISO string or null.
 */
function getNextCronRun(schedule: string): string | null {
	try {
		return new Cron(schedule, () => {}).nextRun()?.toISOString() ?? null;
	} catch {
		return null;
	}
}

/**
 * Update a job in .pi/schedule-prompts.json. Returns true when updated.
 */
function updateScheduledJob(jobId: string, partial: Record<string, unknown>): boolean {
	const path = join(process.cwd(), ".pi", "schedule-prompts.json");
	try {
		const data = JSON.parse(readFileSync(path, "utf-8"));
		const job = (data.jobs || []).find((j: any) => j.id === jobId);
		if (!job) return false;
		Object.assign(job, partial);
		writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
		return true;
	} catch (err) {
		console.error(`[discord] Failed to update scheduled job ${jobId}:`, err);
		return false;
	}
}

/**
 * After deleting a message at index, decrement all tracked indices higher than it.
 */
function fixIndicesAfterDeletion(channelId: string, deletedIndex: number): void {
	const channelMap = discordMessageToSession.get(channelId);
	if (!channelMap) return;

	for (const [msgId, tracked] of channelMap.entries()) {
		if (tracked.sessionIndex > deletedIndex) {
			tracked.sessionIndex--;
		}
	}
}

// ============================================================================
// Helper Functions
// ============================================================================

function isThread(channel: unknown): channel is ThreadChannel {
	return (channel as ThreadChannel)?.isThread?.() === true;
}

/**
 * Escape content to prevent Discord markdown issues in code blocks.
 * Replaces triple backticks with a safe alternative.
 */
function escapeForCodeBlock(text: string): string {
	return text.replace(/```/g, "`\u200b``\u200b``");
}

// ============================================================================
// /sessions helpers — list resumable sessions with a first-message preview
// ============================================================================

/** Read only the head of a file. Session JSONL files can grow huge (REPL
 * transcripts, tool output), but the first user message lives near the top,
 * so reading the whole file just to preview it would be wasteful. */
function readFileHead(path: string, maxBytes = 262_144): string {
	try {
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(maxBytes);
			const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
			return buffer.subarray(0, bytesRead).toString("utf-8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

/** The marker pi-compact seeds a fresh session with. Stripped from previews so
 * the summary itself (which tells you what the session was about) is shown. */
const COMPACT_MARKER = /^\[Previous conversation summary — the full history was closed and can be restored with \/resume [\w-]+\]/;

/**
 * Extract the first non-empty user message from a pi session JSONL file head,
 * collapsed to a single line — used as a "what was this session about" preview.
 * Returns undefined when no user message can be read (e.g. file is missing or
 * not a session file).
 */
function extractFirstUserMessagePreview(fileHead: string, maxPreview = 140): { text: string; isCompacted: boolean } | undefined {
	let raw: string | undefined;
	for (const line of fileHead.split("\n")) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // corrupt/foreign line — skip
		}
		if (entry?.type !== "message") continue;
		if (entry.message?.role !== "user") continue;
		const content = entry.message.content;
		if (typeof content === "string") {
			raw = content;
		} else if (Array.isArray(content)) {
			raw = content
				.map((part: any) =>
					part?.type === "text" ? part.text
					: part?.type === "image" ? "[📷 image]"
					: "")
				.filter((p: string) => typeof p === "string" && p.trim().length > 0)
				.join(" ");
		}
		raw = raw?.replace(/\s+/g, " ").trim();
		if (raw) break; // found the first non-empty user message
	}
	if (!raw) return undefined;

	const isCompacted = COMPACT_MARKER.test(raw);
	if (isCompacted) raw = raw.replace(COMPACT_MARKER, "").trim();
	if (!raw) return undefined; // nothing but the marker — no usable preview
	if (raw.length > maxPreview) raw = raw.slice(0, maxPreview - 1).trimEnd() + "…";
	return { text: raw, isCompacted };
}

// ============================================================================
// Discord Message Handling
// ============================================================================

/**
 * Detect content type and determine appropriate file extension.
 */
function getContentExtension(text: string, type?: string): string {
	// Check for git diff output
	if (text.includes("diff --git") || text.startsWith("diff ") || text.match(/^--- |^\+\+\+ /m)) {
		return "diff";
	}

	// Check for git patch
	if (text.match(/^From [a-f0-9]+ /m) || text.includes("--- a/") || text.includes("--- a\\")) {
		return "patch";
	}

	// Check for JSON
	const trimmed = text.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		return "json";
	}
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		return "json";
	}

	// Check for HTML/XML
	if (trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<html") || trimmed.startsWith("<?xml")) {
		return "html";
	}

	// Check for log files
	if (type === "tool" && text.includes("command")) {
		return "sh";
	}

	// Default to txt for plain text output
	return "md";
}

/**
 * Upload text content as a Discord attachment file.
 *
 * One attempt only: the retry budget belongs to the REST client (`rest.timeout` ×
 * `rest.retries`), and a failed upload falls back to chunked text instead of
 * holding the channel for another full budget.
 */
async function uploadAsFile(
	channel: DMChannel | TextChannel | NewsChannel,
	text: string,
	filename: string = "output.txt",
	type?: string
): Promise<Message | null> {
	try {
		// Determine appropriate extension based on content
		const ext = getContentExtension(text, type);
		const finalFilename = filename.replace(/\.[^.]+$/, `.${ext}`);

		log(`[${channel.id}] Uploading as file: ${finalFilename} (${text.length} chars)`);
		// Use files array format for discord.js
		const msg = await channel.send({
			content: "📎 Output attached",
			files: [{
				attachment: Buffer.from(text, "utf-8"),
				name: finalFilename,
			}],
		});
		log(`[${channel.id}] File uploaded successfully: ${msg.id}`);
		return msg;
	} catch (error) {
		log(`[${channel.id}] ERROR uploading file: ${error}`);
		return null;
	}
}

/**
 * Threshold for uploading as file instead of splitting.
 * Discord has a 2000 char limit per message.
 * We use 2000 to trigger file upload before splitting would fail.
 */
const FILE_UPLOAD_THRESHOLD = 2000;

/** Update the previous token tracking data for delta calculations */
function updatePreviousTokens(
	channelId: string,
	session: AgentSession
) {
	const stats = session.getSessionStats();
	const contextUsage = stats.contextUsage;
	const contextPercent = contextUsage?.percent ?? 0;
	previousTokens.set(channelId, {
		contextPercent,
		inputTokens: stats.tokens.input,
		outputTokens: stats.tokens.output,
	});
}

/**
 * Sends one logical message immediately: upload-as-file above the threshold,
 * otherwise sequential chunks.
 *
 * Callers must go through `sendToDiscord` (the ordered wrapper below); this
 * function neither orders itself against other sends nor guards against
 * interleaving, which is exactly what the queue exists to prevent.
 */
async function sendToDiscordNow(
	channel: DMChannel | TextChannel | NewsChannel,
	text: string,
	options?: { trackInSession?: boolean; type?: string; replyToMessageId?: string }
): Promise<Message[]> {
	if (!text.trim()) return [];

	log(`[${channel.id}] sendToDiscord called with: "${text.substring(0, 100)}" (${text.length} chars)`);

	// For very long messages, upload as a file instead of splitting
	if (text.length > FILE_UPLOAD_THRESHOLD) {
		log(`[${channel.id}] Message exceeds ${FILE_UPLOAD_THRESHOLD} chars, uploading as file`);
		const msg = await uploadAsFile(channel, text, "output.txt", options?.type);
		if (msg) {
			// Track the file message if needed
			if (options?.trackInSession) {
				if (!discordMessageToSession.has(channel.id)) {
					discordMessageToSession.set(channel.id, new Map());
				}
				const channelMap = discordMessageToSession.get(channel.id)!;
				const currentIndex = sessionMessageIndex.get(channel.id) ?? 0;
				channelMap.set(msg.id, { sessionIndex: currentIndex, type: options.type ?? "unknown" });
			}
			return [msg];
		}
		// If upload failed, fall back to splitting
		log(`[${channel.id}] File upload failed, falling back to splitting`);
	}

	// Every chunk must be strictly under Discord's 2000-char content limit; the
	// chunker enforces that invariant (see src/message-chunker.ts).
	const chunks = splitMessagePreservingCodeBlocks(text, DISCORD_CHUNK_LIMIT);

	log(`[${channel.id}] Will send ${chunks.length} chunk(s)`);

	const sentMessages: Message[] = [];

	// Send chunks sequentially to preserve order
	let isFirstChunk = true;
	for (const chunk of chunks) {
		log(`[${channel.id}] Actually sending chunk: "${chunk.substring(0, 50)}..."`);
		try {
			const sendOptions = isFirstChunk && options?.replyToMessageId
				? { content: chunk, reply: { messageReference: options.replyToMessageId } }
				: chunk;
			const msg = await channel.send(sendOptions);
			isFirstChunk = false;
			log(`[${channel.id}] Message sent successfully: ${msg.id}`);
			sentMessages.push(msg);

			// Track Discord message ID for session deletion handling
			if (options?.trackInSession) {
				if (!discordMessageToSession.has(channel.id)) {
					discordMessageToSession.set(channel.id, new Map());
				}
				const channelMap = discordMessageToSession.get(channel.id)!;
				const currentIndex = sessionMessageIndex.get(channel.id) ?? 0;
				channelMap.set(msg.id, { sessionIndex: currentIndex, type: options.type ?? "unknown" });
			}
		} catch (sendError) {
			log(`[${channel.id}] ERROR sending message: ${sendError}`);
			throw sendError; // Re-throw so callers can handle
		}
	}

	return sentMessages;
}

/**
 * The single entry point for posting to a channel.
 *
 * Each logical message is serialised per channel, so the order in which events
 * enqueue output is the order the channel displays it — including chunks of one
 * message, which can no longer be split by a later send.
 */
async function sendToDiscord(
	channel: DMChannel | TextChannel | NewsChannel,
	text: string,
	options?: { trackInSession?: boolean; type?: string; replyToMessageId?: string }
): Promise<Message[]> {
	return sendQueue.enqueue(channel.id, () => sendToDiscordNow(channel, text, options), {
		droppedResult: [],
		label: options?.type ?? "message",
	});
} 

/**
 * Direct fetch to Discord typing endpoint — bypasses Discord.js's sendTyping()
 * which wraps the REST client and can cause issues with rate-limit retries.
 */
function createTypingChannel(channelId: string): TypingChannel {
	return {
		triggerTyping: async () => {
			const token = discordClient?.token;
			if (!token) return false;
			try {
				const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/typing`, {
					method: "POST",
					headers: { "Authorization": `Bot ${token}` },
				});
				if (res.status === 429) {
					// Rate limited — Discord keeps the limit per token, just skip
					return false;
				}
				return res.ok;
			} catch {
				return false;
			}
		},
	};
}

/**
 * Hand one queued prompt to the session.
 *
 * The claim is taken before the first await and held until `sendUserMessage()`
 * settles: `isModelActive()` stays false for a short window while a prompt
 * starts, so without the claim a second `/queue` could dispatch concurrently.
 * `agent_end` deliberately does not consult the claim — it must be able to
 * chain the next queued prompt while the previous dispatch is still settling.
 */
async function dispatchNextQueuedPrompt(
	channelId: string,
	channel: DMChannel | TextChannel | NewsChannel,
	session: AgentSession
): Promise<void> {
	const queue = promptQueue.get(channelId);
	if (!queue || queue.length === 0) return;
	// Drain (deploy in progress): a queued prompt starts a new run, so it waits.
	// Nothing is consumed here — the prompt stays in the durable queue for the next
	// message, the next idle dispatch, or the next process.
	if (drain.isDraining()) {
		log(`[drain] skipped queued prompt for ${channelId}: ${queue.length} prompt(s) stay queued`);
		return;
	}
	const nextPrompt = queue.shift();
	if (!nextPrompt) return;
	promptQueue.set(channelId, queue);
	savePromptQueue();
	log(`[${channelId}] Processing queued prompt: ${nextPrompt.slice(0, 50)}...`);
	// The session *instance* is the generation token: a rebuilt session restores
	// the same UUID, so only instance identity survives a watchdog teardown.
	const sessionToken: object = session;
	queuedPromptDispatches.claim(channelId, sessionToken);
	let sendAccepted = false;
	try {
		await sendToDiscord(
			channel,
			`📤 **Executing queued prompt:**\n${nextPrompt.length > 200 ? nextPrompt.slice(0, 200) + "..." : nextPrompt}`,
			{ trackInSession: false }
		);
		const outcome = await channelDeliveryGate.tryRun(channelId, INTERNAL_DELIVERY_GATE_WAIT_MS, async () => {
			const leafBefore = session.sessionManager.getLeafId();
			await boundedInternalDelivery(
				channelId,
				"queued prompt",
				() => session.sendUserMessage(nextPrompt),
				() => { void session.abort().catch(() => {}); }
			);
			sendAccepted = true;
			recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: session.sessionManager,
				leafBefore,
				isReply: false,
			});
		});
		if (!outcome.acquired) throw new Error("delivery slot busy");
	} catch (e) {
		// A claimed prompt that never reached the session must stay in the durable
		// queue; logging alone silently dropped it on a busy or wedged channel.
		if (!sendAccepted) {
			queue.unshift(nextPrompt);
			promptQueue.set(channelId, queue);
			savePromptQueue();
		}
		log(`[${channelId}] Error processing queue: ${e}`);
	} finally {
		queuedPromptDispatches.release(channelId, sessionToken);
	}
}

/**
 * The end-of-turn work that must happen however the end of the turn was noticed.
 *
 * `agent_end` is the SDK's own signal, but it is only emitted after every awaited
 * extension handler resolves, so a stalled settle path means it never arrives at
 * all. The turn is still over — its final message is already in the transcript —
 * so the watchdog's post-completion fast path runs this too instead of leaving the
 * typing indicator pulsing and a queued prompt undrained.
 *
 * Exactly one of the two callers drains the queue in practice: after a session
 * recreation the disposed session's listeners are gone, so the stale `agent_end`
 * cannot fire a second time.
 */
async function finishChannelTurn(
	channelId: string,
	channel: DMChannel | TextChannel | NewsChannel,
	session: AgentSession,
	typing: TypingManager
): Promise<void> {
	// A finished turn cannot still hold a tool: drop the calls so a lost
	// tool_execution_end can never disable the watchdog for this channel.
	inFlightTools.drop(channelId);
	terminalMessageAt.delete(channelId);
	stallRefusalStreaks.delete(channelId);
	// Agent turn fully finished — stop typing until the next user message
	// or queued prompt starts a new turn (agent_start re-shows it).
	resetTypingState(channelId);
	typing.hide(channelId);

	// Token utilization alert (catches the final response if message_end did not fire)
	try {
		const statsResult = generateTokenStatsMessage(channelId, session, previousTokens);
		if (statsResult && statsResult.shouldAlert) {
			sendToDiscord(channel, statsResult.message, { trackInSession: false }).catch(() => {});
		}
		updatePreviousTokens(channelId, session);
	} catch (e) {
		log(`[${channelId}] Error calculating token utilization: ${e}`);
	}

	// Process the next queued prompt. Idle enqueues use the same drain (see
	// dispatchQueuedPromptIfIdle); agent_end still owns the active-turn chain.
	await dispatchNextQueuedPrompt(channelId, channel, session);
}

/**
 * What the message handler and the parked-message replay need from a subscription.
 *
 * `waitForUserMessageDelivered` is what makes a replay observable: the SDK's
 * sendUserMessage() resolves only once the whole turn settles, and the turn a
 * replay exists for is the wedged one that never settles. Delivery is therefore
 * observed on the user `message_start` event instead.
 *
 * `onUserMessageDelivered` is the same observation one event later, carrying the
 * pi entry id the user message was appended as: the message handler needs it to
 * advance the branch tip for a turn that never reaches its settle path.
 *
 * `observeNextUserMessageStarted` is that first signal without a Discord message
 * id attached, for prompts the bot sends itself (an orphan wake has no Discord
 * message behind it, so neither of the id-keyed observations can fire).
 */
interface SessionSubscription {
	setPendingDiscordMessageId: (id: string, isReply: boolean) => void;
	/** Resolves true when that Discord message is appended as a user message. */
	waitForUserMessageDelivered: (discordMessageId: string, timeoutMs: number) => Promise<boolean>;
	/** Calls `observer` once with the pi entry id that Discord message was appended as. */
	onUserMessageDelivered: (discordMessageId: string, observer: (userEntryId: string) => void) => void;
	/**
	 * Calls `observer` when the next user message reaches the session, whichever
	 * path sent it. Returns a function that stops watching. One-shot: a second
	 * user message does not fire it again.
	 */
	observeNextUserMessageStarted: (observer: () => void) => () => void;
}

function subscribeToSession(
	session: AgentSession,
	channelId: string,
	channel: DMChannel | TextChannel | NewsChannel,
	typingManager: TypingManager,
	sessionDir: string,
	getOutputSettings: (channelId: string) => ChannelOutputSettings
): SessionSubscription {
	const typingChannel = createTypingChannel(channelId);
	const responseBuffer: string[] = [];
	const thinkingBuffer: string[] = [];
	let lastUserMessageEntryId: string | undefined;
	let lastDiscordMessageId: string | undefined;
	let lastMessageIsReply = false;
	let pendingDiscordMsgId: string | undefined;
	let pendingIsReply = false;
	/** Replay waiters, keyed by Discord message id, woken on the user message_start. */
	const deliveryWaiters = new Map<string, Set<(delivered: boolean) => void>>();

	/** Wakes a parked-message replay as soon as its text reaches the session. */
	function notifyUserMessageDelivered(discordMessageId: string): void {
		const waiters = deliveryWaiters.get(discordMessageId);
		if (!waiters) return;
		deliveryWaiters.delete(discordMessageId);
		for (const finish of [...waiters]) finish(true);
	}

	/**
	 * One-shot observers waiting for the pi entry id a Discord message lands as.
	 *
	 * Kept separate from `deliveryWaiters`: that map fires on `message_start`,
	 * which is before the entry exists (`message_end` is where it is appended),
	 * and its callers only need to know the text arrived.
	 */
	const deliveredEntryObservers = new Map<string, (userEntryId: string) => void>();

	function notifyUserEntryRecorded(discordMessageId: string, userEntryId: string): void {
		const observer = deliveredEntryObservers.get(discordMessageId);
		if (!observer) return;
		deliveredEntryObservers.delete(discordMessageId);
		observer(userEntryId);
	}

	/**
	 * One-shot watchers for the next user message to reach the session.
	 *
	 * Id-keyed observations above cannot serve prompts the bot sends itself: an
	 * orphan wake has no Discord message id, yet its delivery still has to be
	 * observable, because `sendUserMessage()` settles far too late to tell a
	 * delivered wake from one that never left the process.
	 */
	const turnStartObservers = new Set<() => void>();

	function notifyTurnStarted(): void {
		if (turnStartObservers.size === 0) return;
		for (const observer of [...turnStartObservers]) {
			turnStartObservers.delete(observer);
			observer();
		}
	}
	// Captured at agent_end (synchronous, all messages appended) for use in .then()
	let capturedAssistantEntryId: string | null = null;

	// Baseline before the first event arrives, so a session that never emits
	// anything is still measured from its subscription.
	stampSdkActivity(channelId);

	session.subscribe(async (event: AgentSessionEvent) => {
		// Only positive work refreshes the silence clock. Counting every event here
		// let our own interrupt (aborted message, agent_end, settles) reset the idle
		// watchdog's threshold on each user prompt. See src/stall-evidence.ts.
		if (isLivenessEvent(event) && !livenessMuted(channelId)) stampSdkActivity(channelId);
		// The terminal assistant message marks the end of the turn's output. It is
		// cleared only when the turn demonstrably continues, so an interrupt cannot
		// erase the evidence that the settle path went silent.
		if (isTerminalAssistantMessage(event)) {
			terminalMessageAt.set(channelId, Date.now());
			stallRefusalStreaks.delete(channelId);
		} else if (clearsTerminalMarker(event)) {
			terminalMessageAt.delete(channelId);
		}
		switch (event.type) {
			case "agent_start":
				log(`[${channelId}] Agent starting...`);
				// A new turn cannot inherit a tool from the previous one.
				inFlightTools.drop(channelId);
				turnEpochs.begin(channelId);
				responseBuffer.length = 0;
				// Main agent is working again: a turn starts here.
				applyTypingEvent(channelId, { type: "turn_start" });
				break;

			case "message_start":
				if (event.message.role === "user") {
					delegationFreshness.noteUserMessage(channelId);
					// Whatever sent this prompt, it is in the session now: wake watchers
					// first, so a caller that only cares about delivery cannot be missed by
					// the id-keyed bookkeeping below (an internal prompt has no id).
					notifyTurnStarted();
					// Capture pending discord info - entry id captured on message_end when appended
					lastDiscordMessageId = pendingDiscordMsgId;
					lastMessageIsReply = pendingIsReply;
					// The message finally reached the session: drop its durable parking
					// entry (it was only parked while the channel was draining
					// background work). See src/pending-messages.ts.
					if (lastDiscordMessageId) {
						pendingMessages.remove(channelId, lastDiscordMessageId);
						notifyUserMessageDelivered(lastDiscordMessageId);
					}
					log(`[${channelId}] User message started, discordMsg=${lastDiscordMessageId}, isReply=${lastMessageIsReply}`);
				} else if (event.message.role === "assistant") {
					log(`[${channelId}] Assistant message started`);
					responseBuffer.length = 0;
					thinkingBuffer.length = 0;
					// Increment session index for this new assistant message
					const currentIdx = (sessionMessageIndex.get(channelId) ?? 0) + 1;
					sessionMessageIndex.set(channelId, currentIdx);
					// The main agent is writing this message.
					applyTypingEvent(channelId, { type: "generating" });
				}
				break;

			case "message_update": {
				const assistantEvent = event.assistantMessageEvent;
				log(`[${channelId}] message_update type: ${assistantEvent?.type}`);
				if (assistantEvent?.type === "text_delta") {
					log(`[${channelId}] text_delta: "${assistantEvent.delta}" (${assistantEvent.delta?.length || 0} chars)`);
					responseBuffer.push(assistantEvent.delta);
					// Streaming text is main-agent generation (never a subagent's output).
					applyTypingEvent(channelId, { type: "generating" });
				}
				if (assistantEvent?.type === "thinking_delta") {
					log(`[${channelId}] thinking_delta: "${assistantEvent.delta}"`);
					// Show typing indicator when thinking starts
					applyTypingEvent(channelId, { type: "generating" });
					thinkingBuffer.push(assistantEvent.delta);
					// Only send when thinking is complete (on message_end) to avoid spam
				}
				break;
			}

				case "message_end":
				if (event.message.role === "user") {
					// The SDK emits message_end before persisting; yielding once lets the
					// user entry become the leaf. Record its id immediately, so Discord
					// attribution survives even if this turn never produces a reply.
					await Promise.resolve();
					if (lastDiscordMessageId) {
						const userEntryId = session.sessionManager.getLeafId();
						if (userEntryId) {
							recordDeliveredMessage({
								sessionDir,
								channelId,
								sessionManager: session.sessionManager,
								leafBefore: userEntryId,
								discordMessageId: lastDiscordMessageId,
								isReply: lastMessageIsReply,
								userEntryId,
								advanceTip: false,
							});
							// No inferred entry ids downstream: this is the id the message was
							// appended as, which a wedged turn never gets to report itself.
							notifyUserEntryRecorded(lastDiscordMessageId, userEntryId);
						}
						log(`[${channelId}] Tracked user message ${lastDiscordMessageId} → Pi entry ${userEntryId}`);
					}
					pendingDiscordMsgId = undefined;
					break;
				}
				if (event.message.role === "assistant") {
					if (delegationFreshness.isTurnSuppressed(channelId)) {
						// This turn's detached result arrived after newer user messages.
						// Its output is stale, so do not present it as the current answer.
						log(`[${channelId}] Suppressing stale turn output after delegated result`);
						responseBuffer.length = 0;
						thinkingBuffer.length = 0;
						break;
					}
					// Send thinking only once when complete (not streaming)
					const fullThinking = thinkingBuffer.join("");
					const outputSettings = getOutputSettings(channelId);
					if (!outputSettings.hideThinking && fullThinking.trim().length > 10) {
						log(`[${channelId}] Sending completed thinking (${fullThinking.length} chars)`);
						sendToDiscord(channel, `💭 Thinking\n\`\`\`\n${escapeForCodeBlock(fullThinking)}\n\`\`\``, { trackInSession: true, type: "thinking" }).catch(() => {});
					}

					// Send response and collect Discord message IDs to be mapped at agent_end
					const fullResponse = responseBuffer.join("");
					if (fullResponse.trim()) {
						log(`[${channelId}] Sending response (${fullResponse.length} chars)`);
						const replyToId = lastMessageIsReply ? lastDiscordMessageId : undefined;
						sendToDiscord(channel, fullResponse, { trackInSession: true, type: "response", replyToMessageId: replyToId }).then((msgs) => {
							// Use capturedAssistantEntryId set at agent_end (synchronous before this .then())
							const assistantEntryId = capturedAssistantEntryId;
							if (assistantEntryId && msgs.length > 0) {
								const metadata = loadBranchMetadata(sessionDir, channelId);
								for (const msg of msgs) {
									metadata.discordMsgToPiEntryId.set(msg.id, assistantEntryId);
									log(`[${channelId}] Tracked bot response ${msg.id} → Pi entry ${assistantEntryId}`);
								}
								saveBranchMetadata(sessionDir, channelId, metadata);
							}
						}).catch((error) => {
							console.error(`[${channelId}] Failed to send response:`, error);
						});
					} else if (event.message.stopReason === "error" && event.message.errorMessage) {
						// SEND ERROR TO DISCORD
						console.error(`[${channelId}] Model Error: ${event.message.errorMessage}`);
						log(`[${channelId}] Sending error response: ${event.message.errorMessage}`);
						sendToDiscord(channel, `❌ **Model Error**\n\`\`\`\n${escapeForCodeBlock(event.message.errorMessage)}\n\`\`\``, { trackInSession: true, type: "response" }).catch(() => {});
					}

					responseBuffer.length = 0;
					thinkingBuffer.length = 0;
					// Don't hide typing on message_end — it fires mid-turn for tool calls,
					// causing flickering. agent_end handles the final cleanup.
				}
				break;

			case "tool_execution_start": {
				log(`[${channelId}] Tool started: ${event.toolName}`);
				if (isDelegationTool(event.toolName)) {
					delegationFreshness.noteDelegationStart(channelId, event.toolCallId);
				}
				// Tracked for the stale-run watchdog: a tool emits nothing until it ends,
				// so a long build must not read as a wedged run.
				inFlightTools.start(channelId, event.toolCallId);
				// Skip sending (and index tracking) when tools are hidden
				if (!getOutputSettings(channelId).hideTools) {
					const args = escapeForCodeBlock(JSON.stringify(event.args, null, 2));
					// Increment session index for tool calls
					const currentIdx = (sessionMessageIndex.get(channelId) ?? 0) + 1;
					sessionMessageIndex.set(channelId, currentIdx);
					sendToDiscord(channel, `🔧 Running \`${event.toolName}\`\n\`\`\`json\n${args}\n\`\`\``, { trackInSession: true, type: "tool" }).catch(() => {});
				}
				// The turn is still running while the agent is blocked on this tool
				// (including a subagent call), so the indicator stays visible.
				applyTypingEvent(channelId, { type: "tool_start" });
				break;
			}

			case "tool_execution_update":
				// Carries no visibility information of its own: the turn's own events
				// own the indicator.
				applyTypingEvent(channelId, { type: "tool_activity" });
				break;

			case "tool_execution_end":
				log(`[${channelId}] Tool ended: ${event.toolName} (error: ${event.isError})`);
				let staleDelegation = false;
				if (isDelegationTool(event.toolName)) {
					staleDelegation = delegationFreshness.isStaleResult(channelId, event.toolCallId);
					if (staleDelegation) {
						// A detached result from an interrupted turn must not be presented
						// as current. Suppress the rest of that turn until a newer user
						// message starts; the branch gate keeps its entries off the live path.
						delegationFreshness.suppressTurn(channelId);
						log(
							`[${channelId}] Delegation ${event.toolCallId} finished after newer user messages - ` +
								`stale result suppressed until the next user message`
						);
					}
					delegationFreshness.forgetDelegationResult(channelId, event.toolCallId);
				}
				inFlightTools.end(channelId, event.toolCallId);
				// Turn continues after the tool (more LLM calls may follow).
				applyTypingEvent(channelId, { type: "tool_end" });
				const outputSettings = getOutputSettings(channelId);
				if (event.isError) {
					if (!staleDelegation && !outputSettings.hideTools) {
						const result = escapeForCodeBlock(JSON.stringify(event.result, null, 2));
						sendToDiscord(channel, `⚠️ Tool execution failed\n\`\`\`json\n${result}\n\`\`\``, { trackInSession: true, type: "tool-error" }).catch(() => {});
					}
				} else {
					if (event.toolName === "thinkingmode") {
						// The MODEL changed its own thinking level via the `thinkingmode`
						// tool. Post a dedicated notification, gated by `/hide
						// thinkingmode` (separate from general tool/thinking output).
						if (!staleDelegation && !outputSettings.hideThinkingMode) {
							const level = session?.thinkingLevel ?? "off";
							sendToDiscord(channel, `🧠 The model changed the thinking level to **${level}** for this channel.`, { trackInSession: true, type: "tool-success" }).catch(() => {});
						}
					} else {
						// Send success result for tools like 'remember'
						if (!staleDelegation && !outputSettings.hideTools && typeof event.result === 'string' && event.result.startsWith('✅')) {
							sendToDiscord(channel, event.result, { trackInSession: true, type: "tool-success" }).catch(() => {});
						}
					}
				}
				break;

			case "agent_end":
				// A turn started after our interrupt, so this end belongs to the run we
				// aborted. Its end-of-turn work would blank the live turn's typing
				// indicator for the rest of that turn, and drain a queue the live turn
				// owns — the state a user reads as "idle bot" and then interrupts again.
				if (turnEpochs.consumeSupersededEnd(channelId, INTERRUPT_STALE_END_WINDOW_MS)) {
					log(`[${channelId}] Ignoring stale agent_end from the interrupted turn`);
					break;
				}
				log(`[${channelId}] Agent ended`);
				// Capture assistant entry NOW (synchronous, all messages appended)
				// The .then() callback will use this to track bot response Discord msg IDs
				capturedAssistantEntryId = session.sessionManager.getLeafId();
				await finishChannelTurn(channelId, channel, session, typingManager);
				break;

			case "compaction_start":
				// Summarizing is main-agent work, not delegation.
				applyTypingEvent(channelId, { type: "generating" });
				log(`[${channelId}] Compacting context...`);
				sendToDiscord(channel, "📦 Compacting context...").catch(() => {});
				break;

			case "compaction_end":
				if (!event.willRetry) {
					// Terminal compaction (threshold cleanup, or overflow recovery that
					// won't retry): the turn is done. The next agent_start re-shows.
					applyTypingEvent(channelId, { type: "turn_end" });
				}
				// Overflow compaction with willRetry continues via agent.continue() —
				// keep typing visible through the retry.
				log(`[${channelId}] Compaction complete`);
				break;

			case "auto_retry_start":
				// Backoff belongs to the main agent's own turn, not to delegation.
				applyTypingEvent(channelId, { type: "generating" });
				log(`[${channelId}] Retrying (attempt ${event.attempt}/${event.maxAttempts}). Error message: ${event.errorMessage}`);
				if (isNonRetryableModelError(event.errorMessage)) {
					// Retrying cannot fix a 402/401/400/context-overflow: cancel the backoff
					// and tell the user what to do. The SDK creates the retry
					// AbortController right AFTER emitting this event, so abortRetry() is a
					// no-op until the next tick.
					log(`[${channelId}] Non-retryable model error - cancelling retries`);
					setTimeout(() => session.abortRetry(), 0);
					applyTypingEvent(channelId, { type: "turn_end" });
					sendToDiscord(
						channel,
						`⛔ **Not retrying** — this error cannot succeed on retry.\n\`\`\`\n${escapeForCodeBlock(event.errorMessage)}\n\`\`\`\n${retryHintForModelError(event.errorMessage)}`
					).catch(() => {});
					break;
				}
				sendToDiscord(channel, `⚠️ Retrying (attempt ${event.attempt}/${event.maxAttempts})...\nError:\n\`\`\`\n${escapeForCodeBlock(event.errorMessage)}\n\`\`\``).catch(() => {});
				break;

			case "auto_retry_end":
				if (event.success) {
					// Retry succeeded — the turn continues with more LLM calls/tools.
					applyTypingEvent(channelId, { type: "generating" });
				} else {
					// Retries exhausted — the turn is over.
					applyTypingEvent(channelId, { type: "turn_end" });
				}
				log(`[${channelId}] Retry ${event.success ? "succeeded" : "failed"}`);
        if (!event.success) {
          sendToDiscord(channel, "🛑 Retry failed...").catch(() => {});
        }
				break;
		}
	});

	return {
		setPendingDiscordMessageId: (id: string, isReply: boolean) => {
			pendingDiscordMsgId = id;
			pendingIsReply = isReply;
		},
		waitForUserMessageDelivered: (discordMessageId: string, timeoutMs: number) =>
			new Promise<boolean>((resolve) => {
				const waiters = deliveryWaiters.get(discordMessageId) ?? new Set<(delivered: boolean) => void>();
				deliveryWaiters.set(discordMessageId, waiters);
				let settled = false;
				const finish = (delivered: boolean) => {
					if (settled) return;
					settled = true;
					waiters.delete(finish);
					if (waiters.size === 0) deliveryWaiters.delete(discordMessageId);
					clearTimeout(timer);
					resolve(delivered);
				};
				const timer = setTimeout(() => finish(false), timeoutMs);
				// A pending waiter must not keep the process alive during shutdown.
				timer.unref?.();
				waiters.add(finish);
			}),
		onUserMessageDelivered: (discordMessageId: string, observer: (userEntryId: string) => void) => {
			// One observer per Discord message id: the message handler is the only
			// caller, and a second registration would mean two slots claiming the
			// same message.
			deliveredEntryObservers.set(discordMessageId, observer);
		},
		observeNextUserMessageStarted: (observer: () => void) => {
			turnStartObservers.add(observer);
			return () => {
				turnStartObservers.delete(observer);
			};
		},
	};
}

// ============================================================================
// Main
// ============================================================================

async function main() {
	// Clear the deploy drain marker before anything else: it is only meaningful for
	// the process that wrote it, and a marker left by a killed predecessor would
	// make the next deploy wait for a drain request that nobody can complete.
	drain.clearMarker();
	console.log("[discord] Starting pi-discord bot...");
	console.log(`[discord] Session directory: ${sessionDir}`);
	console.log(`[discord] Deploy drain marker: ${drain.markerPath} (SIGUSR1 drains, SIGUSR2 releases)`);

	// =========================================================================
	// Initialize Discord Client
	// =========================================================================
	// Discord's default REST budget is 15s × (3 retries + 1) = 60s per call, and a
	// >2000-char reply that falls back from the upload path pays that twice while
	// the channel waits. 10s × (2 + 1) = 30s worst case keeps the fallback prompt
	// without giving up retry resilience. See uploadAsFile().
	discordClient = new Client({
		rest: { timeout: 10_000, retries: 2 },
		intents: [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.DirectMessages,
			GatewayIntentBits.MessageContent,
			GatewayIntentBits.DirectMessageReactions,
			GatewayIntentBits.GuildMessageReactions,
		],
	});

	// Handle Discord ready
	discordClient.once("clientReady", () => {
		console.log(`[discord] Bot logged in as ${discordClient?.user?.tag}`);
	});

	// Handle errors
	discordClient.on("error", (error) => {
		console.error("[discord] Client error:", error);
	});

	// Handle disconnection with auto-reconnect
	discordClient.on("disconnect", () => {
		log("Discord client disconnected, attempting to reconnect...");
		setTimeout(() => {
			discordClient?.login(discordToken);
		}, 5000);
	});

	// Login to Discord
	await discordClient.login(discordToken);

	// =========================================================================
	// Message Handler
	// =========================================================================
	discordClient.on("messageCreate", async (message) => {
		// Ignore bot messages
		if (message.author.bot) return;

		// If there's no text AND no attachments, ignore the message
		if (!message.content?.trim() && message.attachments.size === 0) return;

		log(`[${message.channelId}] Message from ${message.author.tag}: ${message.content?.slice(0, 100) || "[No text]"}...`);

		// Handle DM channels
		if (message.channel.type === ChannelType.DM) {
			await handleMessage(message.channel as DMChannel, message);
			return;
		}

		// Handle thread messages
		if (isThread(message.channel)) {
			await handleMessage(message.channel, message);
			return;
		}

		// Handle regular text channel messages
		if (message.channel.type === ChannelType.GuildText) {
			await handleMessage(message.channel as TextChannel, message);
			return;
		}
	});

	// =========================================================================
	// Message Deletion Handler
	// =========================================================================
	discordClient.on("messageDelete", async (message) => {
		const channelId = message.channelId;
		const discordMessageId = message.id;

		log(`[${channelId}] Message deleted: ${discordMessageId}`);

		// Clean up branch metadata
		const metadata = loadBranchMetadata(sessionDir, channelId);
		metadata.discordMsgToPiEntryId.delete(discordMessageId);
		metadata.discordMsgParent.delete(discordMessageId);

		// Remove labels pointing to this message
		for (const [labelName, labelInfo] of metadata.labels) {
			if (labelInfo.discordMessageId === discordMessageId) {
				metadata.labels.delete(labelName);
				log(`[${channelId}] Removed label ${labelName} (Discord message deleted)`);
			}
		}

		saveBranchMetadata(sessionDir, channelId, metadata);

		// Look up if we track this Discord message in the old tracking system
		const channelMap = discordMessageToSession.get(channelId);
		if (!channelMap) {
			log(`[${channelId}] No tracked messages for this channel`);
			return;
		}

		const tracked = channelMap.get(discordMessageId);
		if (!tracked) {
			log(`[${channelId}] Warning: Deleted message ${discordMessageId} was not tracked in session`);
			return;
		}

		// Get the session and remove the corresponding message
		const discordSession = sessionStore.get(channelId);
		if (!discordSession) {
			log(`[${channelId}] No session found for channel`);
			channelMap.delete(discordMessageId);
			return;
		}

		const { session } = discordSession;
		const messages = session.messages;

		// Find and remove the message at the tracked index
		if (tracked.sessionIndex >= 0 && tracked.sessionIndex < messages.length) {
			const removed = messages.splice(tracked.sessionIndex, 1);
			log(`[${channelId}] Removed message from session: ${removed[0]?.role} (index ${tracked.sessionIndex})`);
			// Fix indices after deletion to prevent drift
			fixIndicesAfterDeletion(channelId, tracked.sessionIndex);
		} else {
			log(`[${channelId}] Warning: Session index ${tracked.sessionIndex} out of bounds (${messages.length} messages)`);
		}

		// Remove from tracking map
		channelMap.delete(discordMessageId);
	});

	discordClient.on("messageDeleteBulk", async (messages) => {
		// Group messages by channel and sort by index descending
		const byChannel = new Map<string, Array<{ msgId: string; tracked: { sessionIndex: number; type: string } }>>();

		for (const message of messages.values()) {
			const channelId = message.channelId;
			const discordMessageId = message.id;

			log(`[${channelId}] Bulk message deleted: ${discordMessageId}`);

			const channelMap = discordMessageToSession.get(channelId);
			if (!channelMap) continue;

			const tracked = channelMap.get(discordMessageId);
			if (!tracked) {
				log(`[${channelId}] Warning: Bulk-deleted message ${discordMessageId} was not tracked in session`);
				continue;
			}

			if (!byChannel.has(channelId)) {
				byChannel.set(channelId, []);
			}
			byChannel.get(channelId)!.push({ msgId: discordMessageId, tracked });
		}

		// Process each channel
		for (const [channelId, deletions] of byChannel) {
			// Sort by index descending so we delete from high to low
			deletions.sort((a, b) => b.tracked.sessionIndex - a.tracked.sessionIndex);

			const discordSession = sessionStore.get(channelId);
			if (!discordSession) continue;

			const { session } = discordSession;
			const sessionMessages = session.messages;

			for (const { msgId, tracked } of deletions) {
				const channelMap = discordMessageToSession.get(channelId)!;
				channelMap.delete(msgId);

				if (tracked.sessionIndex >= 0 && tracked.sessionIndex < sessionMessages.length) {
					const removed = sessionMessages.splice(tracked.sessionIndex, 1);
					log(`[${channelId}] Removed message from session: ${removed[0]?.role} (index ${tracked.sessionIndex})`);
					// Fix indices after deletion
					fixIndicesAfterDeletion(channelId, tracked.sessionIndex);
				}
			}
		}
	});

	// =========================================================================
	// Channel Rename Handler
	// =========================================================================
	discordClient.on("channelUpdate", async (oldChannel, newChannel) => {
		// Only track text channels and DMs
		if (oldChannel.type !== ChannelType.GuildText && oldChannel.type !== ChannelType.DM) {
			return;
		}

		const channelId = oldChannel.id;
		const oldName = oldChannel.type === ChannelType.DM ? "DM" : (oldChannel as TextChannel).name;
		const newName = newChannel.type === ChannelType.DM ? "DM" : (newChannel as TextChannel).name;

		if (oldName !== newName) {
			log(`[${channelId}] Channel renamed: "${oldName}" → "${newName}"`);
			// Update the channel name in session store so the system prompt reflects the rename
			sessionStore.setChannelName(channelId, newName);
			log(`[${channelId}] Updated session channel name to "${newName}"`);
		}
	});

	// =========================================================================
	// Branch Command Handlers
	// =========================================================================

	/**
	 * /label [name] - Label the current message's pi entry
	 */
	async function handleLabel(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel,
		message: Message,
		labelName?: string
	): Promise<void> {
		const channelId = channel.id;
		const discordSession = sessionStore.get(channelId);
		
		if (!discordSession) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No session for this channel");
			return;
		}

		const metadata = loadBranchMetadata(sessionDir, channelId);
		
		// Resolve target message: use the replied-to message if this is a reply,
		// otherwise fall back to the main branch tip (most recent bot response).
		let targetDiscordMsgId: string | undefined;
		if (message.reference?.messageId) {
			targetDiscordMsgId = message.reference.messageId;
		} else if (metadata.mainBranchTip) {
			// mainBranchTip is the assistant entry ID — find the Discord msg that maps to it
			for (const [discordId, piId] of metadata.discordMsgToPiEntryId) {
				if (piId === metadata.mainBranchTip) {
					targetDiscordMsgId = discordId;
					break;
				}
			}
		}

		if (!targetDiscordMsgId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No message to label — reply to a message or send a message first");
			return;
		}

		// Find which pi entry corresponds to the target Discord message
		const piEntryId = metadata.discordMsgToPiEntryId.get(targetDiscordMsgId);
		if (!piEntryId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Target message not found in session");
			return;
		}

		// Use provided name or auto-generate
		const name = labelName || `label-${++metadata.labelCounter}`;

		// Check if label already exists
		if (metadata.labels.has(name)) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Label \`${name}\` already exists`);
			return;
		}

		// Track in metadata
		metadata.labels.set(name, {
			piEntryId,
			discordMessageId: targetDiscordMsgId,
			timestamp: Date.now(),
		});

		saveBranchMetadata(sessionDir, channelId, metadata);
		await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `✅ Labeled as \`${name}\``);
	}

	/**
	 * /labels - Show all labels in this channel
	 */
	async function handleLabels(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel
	): Promise<void> {
		const channelId = channel.id;
		const metadata = loadBranchMetadata(sessionDir, channelId);

		const lines: string[] = [];
		
		for (const [labelName] of metadata.labels) {
			lines.push(`• \`${labelName}\``);
		}

		const output = lines.length > 0 
			? lines.join("\n")
			: "No labels found";

		await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `**Labels in this channel:**\n${output}`);
	}

	/**
	 * /sessions - List every session that can be returned to via /resume, each
	 * with the first user message as a "what was this about" preview.
	 *
	 * Sources: closed-sessions.json (registered) plus orphaned timestamped
	 * backup files on disk (discord-<channel>-<ts>.jsonl) that were never
	 * registered — e.g. moved by older bot versions or manual cleanup — so no
	 * resumable session is left out. Sorted most-recently-closed first; the
	 * shown window shrinks from the end so the message always fits Discord's
	 * 2000-char limit, with a pointer to /resume for the rest.
	 */
	async function handleSessions(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel
	): Promise<void> {
		const channelId = channel.id;
		const MAX_SESSIONS = 10;
		const MAX_PREVIEW = 140;

		const registered = sessionStore.getClosedSessions(channelId);

		// Orphaned backup files never registered in closed-sessions.json
		const seenFiles = new Set(registered.map(s => s.sessionFile));
		const orphans: ClosedSessionInfo[] = [];
		try {
			for (const name of readdirSync(sessionDir)) {
				const m = name.match(new RegExp(`^discord-${channelId}-(\\d+)\\.jsonl$`));
				if (!m) continue;
				const file = join(sessionDir, name);
				if (seenFiles.has(file)) continue;
				const head = readFileHead(file);
				let sessionId = "";
				for (const line of head.split("\n")) {
					if (!line.trim()) continue;
					try {
						const entry = JSON.parse(line);
						if (entry?.type === "session" && entry.id) { sessionId = entry.id; break; }
					} catch { /* not JSON — keep scanning */ }
				}
				if (!sessionId) continue; // unreadable file — skip it
				orphans.push({
					channelId,
					sessionId,
					sessionFile: file,
					sessionName: `discord-${channelId}`,
					closedAt: Number(m[1]),
				});
			}
		} catch {}

		// Merge, dedupe by file (a fork keeps the same sessionId as the live
		// session, so sessionId alone is ambiguous), newest closed first.
		const byFile = new Map<string, ClosedSessionInfo>();
		for (const s of [...registered, ...orphans]) byFile.set(s.sessionFile, s);
		const sessions = [...byFile.values()].sort((a, b) => b.closedAt - a.closedAt);

		if (sessions.length === 0) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
				"📭 No closed sessions to return to in this channel. Use `/session` or `/fork` to save one.");
			return;
		}

		// Build entry lines once (the reads are the expensive part), then trim
		// the shown window from the end until the message fits under Discord's
		// 2000-char limit — better than a file upload for a listing command.
		const MAX_CHARS = 1900; // headroom under the 2000-char Discord limit
		const entryLines: string[] = [];
		for (const s of sessions.slice(0, MAX_SESSIONS)) {
			let head = `• \`${s.sessionId}\``;
			if (s.label) head += ` [${s.label.replace(/`/g, "'")}]`;
			head += ` — closed ${new Date(s.closedAt).toLocaleString("en-GB", { timeZone: "Europe/Amsterdam" })}`;
			entryLines.push(head);

			const preview = extractFirstUserMessagePreview(readFileHead(s.sessionFile), MAX_PREVIEW);
			if (preview) {
				const tag = preview.isCompacted ? "📦 compacted: " : "💬 ";
				entryLines.push(`   ${tag}${preview.text}`);
			} else if (existsSync(s.sessionFile)) {
				entryLines.push("   *(no readable first message)*");
			} else {
				entryLines.push("   ⚠️ *(session file missing — /resume will not be able to restore it)*");
			}
		}

		let take = Math.min(MAX_SESSIONS, sessions.length);
		let output = "";
		while (take > 0) {
			const hidden = sessions.length - take;
			const footer = hidden > 0
				? `\n…and ${hidden} more. Use \`/resume\` for the full list, or \`/resume <id or label>\` to jump in.`
				: `\nUse \`/resume <id or label>\` to jump into one.`;
			output = `📚 **Sessions you can return to (${sessions.length}):**\n${entryLines.slice(0, take * 2).join("\n")}\n${footer}`;
			if (output.length <= MAX_CHARS) break;
			take--;
		}
		await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, output);
	}

	/**
	 * /merge [name] - Merge branch from labeled entry or previous message
	 */
	async function handleMerge(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel,
		message: Message,
		labelName?: string
	): Promise<void> {
		const channelId = channel.id;
		const discordSession = sessionStore.get(channelId);
		
		if (!discordSession) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No session for this channel");
			return;
		}

		const { session } = discordSession;
		const metadata = loadBranchMetadata(sessionDir, channelId);

		// Determine source branch
		let sourcePiEntryId: string | undefined;
		
		if (labelName) {
			// Merge from labeled entry
			const label = metadata.labels.get(labelName);
			if (!label) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Label \`${labelName}\` not found`);
				return;
			}
			sourcePiEntryId = label.piEntryId;
		} else {
			// Merge from replied-to message, or fall back to mainBranchTip
			if (message.reference?.messageId) {
				sourcePiEntryId = metadata.discordMsgToPiEntryId.get(message.reference.messageId);
				if (!sourcePiEntryId) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "⚠️ Replied-to message not in session");
					return;
				}
			} else {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Specify a label name or reply to the message you want to merge from");
				return;
			}
		}

		// Current position: if /merge is a reply, use that message's pi entry (for sub-branch merges).
		// Otherwise fall back to mainBranchTip (main branch merges).
		let currentPiEntryId: string | null | undefined;
		if (message.reference?.messageId) {
			currentPiEntryId = metadata.discordMsgToPiEntryId.get(message.reference.messageId);
			if (!currentPiEntryId) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Replied-to message not tracked in session");
				return;
			}
		} else {
			currentPiEntryId = metadata.mainBranchTip;
		}
		if (!currentPiEntryId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No current position — send a message first");
			return;
		}

		// Find fork point (common ancestor)
		const forkEntryId = findCommonAncestor(
			sourcePiEntryId,
			currentPiEntryId,
			session.sessionManager
		);

		if (forkEntryId === currentPiEntryId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "⚠️ Already on same branch, no merge needed");
			return;
		}

		// Get all messages from fork point to source leaf
		const sourceMessages = getMessagesBetween(
			forkEntryId,
			sourcePiEntryId,
			session.sessionManager
		);

		// Create merge message summarizing what we're merging
		const mergeContent = formatMergedMessages(sourceMessages);
		const mergeMessage = `Merged from branch:\n\n${mergeContent}`;

		try {
			// Branch to current position and silently inject merged content
			// (no LLM turn - just append to tree and sync agent context)
			session.sessionManager.branch(currentPiEntryId);
			const mergeEntryId = session.sessionManager.appendMessage({
				role: "user",
				content: mergeMessage,
				timestamp: Date.now(),
			});

			// Sync agent's in-memory context to include the merged content
			const ctx = session.sessionManager.buildSessionContext();
			session.agent.state.messages = ctx.messages

			const updatedMeta = loadBranchMetadata(sessionDir, channelId);

			// Remap the current tip Discord message to the merge entry,
			// so subsequent replies to the merged tip continue from the merge result.
			for (const [discordId, piId] of updatedMeta.discordMsgToPiEntryId) {
				if (piId === currentPiEntryId) {
					updatedMeta.discordMsgToPiEntryId.set(discordId, mergeEntryId);
					log(`[${channelId}] Remapped current tip ${discordId} → merge entry ${mergeEntryId}`);
				}
			}

			if (currentPiEntryId === updatedMeta.mainBranchTip) {
				// Main branch merge: advance mainBranchTip
				updatedMeta.mainBranchTip = mergeEntryId;
				log(`[${channelId}] Updated main branch tip after merge to ${mergeEntryId}`);
			} else {
				log(`[${channelId}] Sub-branch merge at ${currentPiEntryId}, mainBranchTip unchanged`);
			}
			saveBranchMetadata(sessionDir, channelId, updatedMeta);

			// Send confirmation and track it → mergeEntryId so replies to it continue from the merge
			const confirmMsgs = await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "✅ Branch merged");
			if (confirmMsgs.length > 0) {
				const finalMeta = loadBranchMetadata(sessionDir, channelId);
				for (const msg of confirmMsgs) {
					finalMeta.discordMsgToPiEntryId.set(msg.id, mergeEntryId);
					log(`[${channelId}] Tracked merge confirmation ${msg.id} → Pi entry ${mergeEntryId}`);
				}
				saveBranchMetadata(sessionDir, channelId, finalMeta);
			}
		} catch (error) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Merge failed: ${error}`);
		}
	}

	/**
	 * /summary [name] - Show merged branch messages (summary of changes)
	 */
	async function handleSummary(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel,
		message: Message,
		labelName?: string
	): Promise<void> {
		const channelId = channel.id;
		const discordSession = sessionStore.get(channelId);
		
		if (!discordSession) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No session for this channel");
			return;
		}

		const { session } = discordSession;
		const metadata = loadBranchMetadata(sessionDir, channelId);

		// Determine source branch (same logic as merge)
		let sourcePiEntryId: string | undefined;
		
		if (labelName) {
			const label = metadata.labels.get(labelName);
			if (!label) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Label \`${labelName}\` not found`);
				return;
			}
			sourcePiEntryId = label.piEntryId;
		} else {
			// Source from replied-to message
			if (message.reference?.messageId) {
				sourcePiEntryId = metadata.discordMsgToPiEntryId.get(message.reference.messageId);
				if (!sourcePiEntryId) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "⚠️ Replied-to message not in session");
					return;
				}
			} else {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Specify a label name or reply to the message you want to summarize");
				return;
			}
		}

		// Current position: reply target if replying, else mainBranchTip
		let currentPiEntryId: string | null | undefined;
		if (message.reference?.messageId) {
			currentPiEntryId = metadata.discordMsgToPiEntryId.get(message.reference.messageId);
			if (!currentPiEntryId) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Replied-to message not tracked in session");
				return;
			}
		} else {
			currentPiEntryId = metadata.mainBranchTip;
		}
		if (!currentPiEntryId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No current position — send a message first");
			return;
		}

		// Find fork point
		const forkEntryId = findCommonAncestor(
			sourcePiEntryId,
			currentPiEntryId,
			session.sessionManager
		);

		if (forkEntryId === currentPiEntryId) {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "⚠️ Already on same branch");
			return;
		}

		// Get messages to summarize
		const sourceMessages = getMessagesBetween(
			forkEntryId,
			sourcePiEntryId,
			session.sessionManager
		);

		// Format and show the summary
		const summaryContent = formatMergedMessages(sourceMessages);
		const summaryMessage = `**Summary of branch changes:**\n\n${summaryContent}`;

		try {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, summaryMessage);
		} catch (error) {
			console.error(`[${channelId}] Summary error:`, error);
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Summary failed: ${error}`);
		}
	}

	// =========================================================================
	// Tools
	// =========================================================================
	// Note: handleRemember is now handled by the session tool definition in session-store.ts
	// and routed via tool_execution_end in subscribeToSession.

	// =========================================================================
	// Message Processing
	// =========================================================================
	const subscribedSessions = new Set<string>();
	const sessionSubscriptions = new Map<string, SessionSubscription>();
	/** Channels with a parked-message replay in flight (guards the 60s sweep). */
	const replaysInFlight = new Set<string>();
	/**
	 * Channels whose session is being rebuilt by recoverStuckSession().
	 *
	 * The rebuild deletes the subscription binding and then awaits getOrCreate()
	 * and fetchChannelObject(), so a message or the cron keeper arriving in that
	 * window would subscribe the same session a second time — and subscribeToSession
	 * cannot dedup, so every event would post twice forever.
	 */
	const recoveringChannels = new Set<string>();
	/**
	 * Recoveries in flight per channel.
	 *
	 * A user message arriving mid-rebuild must wait for that same rebuild and
	 * deliver into it, not skip recovery and hand its prompt to a disposed
	 * session. Deduping on the promise is what makes recoverStuckSession() safe to
	 * call from both the sweep and the first-contact path in handleMessage().
	 */
	const recoveriesInFlight = new Map<string, Promise<boolean>>();
	let subscribeCount = 0;
	let sendCount = 0;

	/**
	 * Log a counted run whose `sessionId` maps to no channel.
	 *
	 * It is still credited — tally membership is the stronger ownership evidence —
	 * so this is not the release path. Reported separately anyway: a run we hold on
	 * weaker evidence is the residual-risk case, and the counter shows its rate.
	 */
	function logCountedRunWithoutOwner(channelId: string, run: OutstandingRun): void {
		countedUnattributedTotal += 1;
		const now = Date.now();
		const last = countedUnattributedLoggedAt.get(channelId) ?? 0;
		if (now - last < STALL_REFUSAL_LOG_INTERVAL_MS) return;
		countedUnattributedLoggedAt.set(channelId, now);
		console.warn(
			`[watchdog] ${channelId} holding on tally for run runId=${run.runId.slice(0, 8)} state=${run.state} ` +
				`pid=${run.pid ?? "none"} sessionId=${run.sessionId ?? "none"}: no channel attribution ` +
				`(${countedUnattributedTotal} so far)`
		);
	}

	/** Log once per window when a live-pid hold ends because its state is unclassifiable. */
	function logHoldCapped(channelId: string, run: OutstandingRun): void {
		const now = Date.now();
		const last = holdCappedLoggedAt.get(channelId) ?? 0;
		if (now - last < STALL_REFUSAL_LOG_INTERVAL_MS) return;
		holdCappedLoggedAt.set(channelId, now);
		console.warn(
			`[watchdog] ${channelId} releasing run runId=${run.runId.slice(0, 8)} pid=${run.pid ?? "none"}: ` +
				`pid appears alive but its state is unclassifiable on ${process.platform}, ` +
				`held past RUN_MAX_HOLD_MS (${RUN_MAX_HOLD_MS}ms)`
		);
	}

	/**
	 *
	 * Such a run is released, never credited, so this is the only trace of the rate
	 * at which attribution fails. Throttled per channel like the refusal log: a
	 * single unattributable run would otherwise be printed on every 60s sweep.
	 */
	function logUnattributedRun(channelId: string, run: OutstandingRun): void {
		const now = Date.now();
		const last = unattributedRunLoggedAt.get(channelId) ?? 0;
		if (now - last < STALL_REFUSAL_LOG_INTERVAL_MS) return;
		unattributedRunLoggedAt.set(channelId, now);
		console.warn(
			`[watchdog] ${channelId} not suppressed by run runId=${run.runId.slice(0, 8)} state=${run.state} ` +
				`pid=${run.pid ?? "none"} sessionId=${run.sessionId ?? "none"}: no channel attribution`
		);
	}

	/**
	 * Split the channel's subagent work into "provably live" and "verified on disk".
	 *
	 * `sync` is a subagent tool call holding a live child process: work by
	 * construction. `async` is resolved against the on-disk run store, attributed to
	 * this channel by transcript path.
	 *
	 * The gate's tally is deliberately not the answer. It is released only by
	 * pi-subagents' async-complete event — delivered through the session — so the
	 * wedge that blocks the settle path also blocks the release, and reading it as
	 * work in progress deadlocks the recovery that would break the loop. It is also
	 * per-session state, so a session replacement empties it while runs it counted
	 * are still alive; treating that empty tally as "nothing is running" is what let
	 * production log `outstanding runs: none` and then tear the session down.
	 *
	 * A run that is terminal, or whose pid is dead and whose status is older than
	 * RUN_PROGRESS_RECENT_MS, is not work — its pending delivery is a consequence
	 * of the wedge, not evidence against recovering from it. A run whose process is
	 * alive is work no matter how old its status file is. When the store cannot be
	 * read the async half reports live: an unverifiable input must not be the reason
	 * a turn is destroyed.
	 */
	function subagentWorkLiveness(
		discordSession: DiscordSession
	): { sync: boolean; async: boolean } {
		const sync = discordSession.hasSyncSubagentWork();
		const pendingRuns = discordSession.pendingAsyncRuns();
		// The tally is only a hint: it is per-session, so a replacement drops runs that
		// are still alive. The store is authoritative, attributed by transcript path.
		return {
			sync,
			async: hasProgressingAsyncWork(pendingRuns, summarizeRunStore(), {
				scope: {
					channelId: discordSession.channelId,
					channelIdForRun: (run) => channelIdFromSessionPath(run.sessionId),
					onUnattributedRun: (run) => logUnattributedRun(discordSession.channelId, run),
					onCountedRunWithoutOwner: (run) =>
						logCountedRunWithoutOwner(discordSession.channelId, run),
				},
				onHoldCapped: (run) => logHoldCapped(discordSession.channelId, run),
			}),
		};
	}

	/**
	 * Why re-delivering parked messages may not abort this channel's active run.
	 *
	 * Returns the refusing liveness gate, a child-process summary, or null when the
	 * run looks wedged and aborting it is the only way forward. Deliberately the same
	 * gates as the watchdog minus confirmation: a replay runs after the sweep's
	 * recovery pass, so an unconfirmed silent run already collected its confirmations
	 * there.
	 */
	async function parkedReplayAbortRefusal(
		discordSession: DiscordSession,
		channelId: string
	): Promise<string | null> {
		const work = subagentWorkLiveness(discordSession);
		const refusal = evaluateStuckRunLiveness({
			modelActive: discordSession.isModelActive(),
			idleMs: Date.now() - (lastSdkEventAt.get(channelId) ?? Date.now()),
			thresholdMs: stuckRunThresholdMs,
			hasPendingBackgroundWork: work.async,
			inFlightToolCount: inFlightTools.liveCount(channelId, stuckRunThresholdMs),
			hasActiveSubagentWork: work.sync,
			priorConfirmations: 0,
		});
		if (refusal) return refusal;
		const childPids = await findLiveChildPids();
		if (childPids.length > 0) return `child-processes(${childPids.join(",")})`;
		return null;
	}

	/**
	 * How long a replay waits for the delivered user message to surface before it
	 * leaves the durable copy parked for a later sweep.
	 */
	const REPLAY_DELIVERY_TIMEOUT_MS = 30_000;

	/**
	 * Register the Discord-forwarding subscriber for a channel's session, once.
	 *
	 * Anything that sends a prompt without a Discord message behind it (a replayed
	 * parked message, a scheduled job, the orphan-completion wake) is invisible
	 * until the session has a subscriber: the agent's output is forwarded from
	 * session events, so without one the answer posts nowhere. Returns the existing
	 * subscription when there is one, and undefined when the channel cannot be
	 * fetched.
	 */
	function ensureChannelSubscription(
		channelId: string,
		discordSession: DiscordSession,
		channel?: DMChannel | TextChannel | NewsChannel
	): SessionSubscription | undefined {
		const existing = sessionSubscriptions.get(channelId);
		if (existing) return existing;
		if (!channel) {
			log(`[${channelId}] Cannot subscribe: channel object unavailable`);
			return undefined;
		}
		const subscription = subscribeToSession(
			discordSession.session,
			channelId,
			channel,
			typingManager,
			sessionDir,
			getChannelOutputSettings
		);
		sessionSubscriptions.set(channelId, subscription);
		subscribedSessions.add(channelId);
		return subscription;
	}

	/**
	 * A wake is recorded only after its gated send actually settles. Internal sends
	 * are bounded (gate acquisition plus send timeout), so awaiting the outcome
	 * cannot wedge the sweep while still distinguishing a real delivery from a
	 * busy slot or a rejected send that must be retried.
	 */

	/** How far back the sweep looks for a channel transcript worth inspecting. */
	const ORPHAN_SCAN_LOOKBACK_MS = 48 * 60 * 60_000;

	/** Runs inspected per orphan check. Generous: each status file is a few KB. */
	const ORPHAN_RUN_SCAN_LIMIT = 500;

	/** `discord-<channelId>.jsonl` is the live transcript; timestamped files are backups. */
	const ACTIVE_TRANSCRIPT_PATTERN = /^discord-(\d+)\.jsonl$/;

	/** Channel id encoded in a session path, if this is a channel transcript. */
	function channelIdFromSessionPath(sessionPath: string | undefined): string | undefined {
		if (!sessionPath) return undefined;
		const name = sessionPath.slice(sessionPath.lastIndexOf("/") + 1);
		return name.match(/^discord-(\d+)(?:-\d+)?\.jsonl$/)?.[1];
	}

	/**
	 * Channels worth checking for an orphaned completion: live subscriptions plus
	 * recently written channel transcripts.
	 *
	 * The transcripts are included because the orphan case that matters most (a
	 * restart that killed the run which would have announced itself) leaves exactly
	 * one trace: the notify record in that file, with no session loaded for the
	 * channel yet.
	 */
	function orphanCandidateChannels(): string[] {
		const candidates = new Set<string>(subscribedSessions);
		try {
			const cutoff = Date.now() - ORPHAN_SCAN_LOOKBACK_MS;
			for (const name of readdirSync(sessionDir)) {
				const channelId = name.match(ACTIVE_TRANSCRIPT_PATTERN)?.[1];
				if (!channelId) continue;
				try {
					if (statSync(join(sessionDir, name)).mtimeMs < cutoff) continue;
				} catch {
					continue;
				}
				candidates.add(channelId);
			}
		} catch (err) {
			log(`[discord] Orphan sweep: cannot list ${sessionDir}: ${String(err)}`);
		}
		return [...candidates];
	}

	/**
	 * Newest run in this channel that has already terminalised.
	 *
	 * Attribution uses the run's recorded `sessionId`, which for this bot is the
	 * channel transcript. A run that finished without announcing itself is the
	 * second orphan shape: no notify record exists at all, so there is nothing in
	 * the transcript to detect.
	 */
	function newestFinishedRun(channelId: string): FinishedRunRef | undefined {
		// The diagnostic snapshot caps at a handful of runs; here the whole store has to
		// be considered, because the run that matters may sort anywhere in it.
		const snapshot = listRunStatuses({ maxRuns: ORPHAN_RUN_SCAN_LIMIT });
		if (snapshot.error) return undefined;
		let newest: FinishedRunRef | undefined;
		for (const run of snapshot.runs) {
			if (!isFinishedRunState(run.state)) continue;
			if (channelIdFromSessionPath(run.sessionId) !== channelId) continue;
			const endedAt = run.endedAt ?? run.lastUpdate;
			if (endedAt === undefined) continue;
			if (newest && (newest.endedAt ?? 0) >= endedAt) continue;
			newest = {
				runId: run.runId,
				state: run.state,
				endedAt,
				pidAlive: run.pid === undefined ? undefined : isProcessAlive(run.pid),
				hasResult: findResultPayload(run.runId) !== undefined,
			};
		}
		return newest;
	}

	/**
	 * Send the wake for a confirmed orphan and record it.
	 *
	 * The completion is re-evaluated just before sending: subscribing and creating a
	 * session can take long enough for the normal delivery path to catch up, and a
	 * second report would be a duplicate message.
	 *
	 * Invariant: a wake prompt that started a turn counts as delivered. The send
	 * settles at `agent_end`, so a settle timeout is not evidence that nothing was
	 * queued — reading it that way re-injected the same wake on every sweep, and
	 * each retry spawned the background work that produced the next orphan.
	 * Delivery is therefore observed on the turn-start signal
	 * (src/orphan-wake-delivery.ts), and only a wake that never reached the
	 * session may be retried - under a bounded budget.
	 */
	async function wakeOrphanedCompletion(
		channelId: string,
		decision: OrphanCompletionDecision
	): Promise<boolean> {
		// Drain (deploy in progress): an orphan wake is a prompt, so it waits. The
		// run stays unannounced and the next process's sweep owns it — this is the
		// path that must not race a restart, not a lost completion.
		if (drain.isDraining()) {
			log(`[drain] skipped orphan completion wake for ${channelId}: draining`);
			return false;
		}
		const channel = await fetchChannelObject(channelId);
		if (!channel) {
			log(`[watchdog] ${channelId} orphan completion cannot be announced: channel unavailable`);
			return false;
		}

		let discordSession = sessionStore.get(channelId);
		if (!discordSession) {
			// Channel name, not the channel object: getOrCreate() uses it for the
			// session header, and it resolves the transcript path itself.
			discordSession = await sessionStore.getOrCreate(
				channelId,
				"name" in channel && typeof channel.name === "string" ? channel.name : undefined
			);
		}
		if (discordSession.isModelActive()) {
			log(`[watchdog] ${channelId} orphan completion deferred: session became active`);
			return false;
		}

		const subscription = ensureChannelSubscription(channelId, discordSession, channel);

		const tail = parseTranscriptTail(readTranscriptTail(currentTranscriptPath(channelId, discordSession)));
		const finishedRun = newestFinishedRun(channelId);
		const recheck = isOrphanCompletion({
			channelId,
			tail,
			finishedRun,
			now: Date.now(),
			isWoken: (key) => orphanWakes.has(key),
		});
		if (!recheck.orphan) {
			log(`[watchdog] ${channelId} orphan completion withdrawn (${recheck.refusal})`);
			return false;
		}

		// Retry budget, checked where the authoritative key exists: a wake that keeps
		// failing to reach the session is a prompt loop, not a recovery.
		const key = recheck.key ?? decision.key;
		if (key) {
			const budget = orphanWakeAttempts.check(key, Date.now());
			if (budget.exhausted) {
				console.error(
					`[watchdog] ${channelId} orphan wake abandoned after ${budget.attempts} attempts ` +
						`(key=${key}); not re-injecting. The completion stays unannounced.`
				);
				return false;
			}
			if (!budget.allowed) {
				log(
					`[watchdog] ${channelId} orphan wake backing off until ${new Date(budget.readyAt).toISOString()} ` +
						`after ${budget.attempts} attempt(s)`
				);
				return false;
			}
		}

		const prompt = buildWakePrompt({
			runId: recheck.runId ?? finishedRun?.runId,
			state: recheck.state ?? finishedRun?.state,
			wakeAt: recheck.wakeAt ?? decision.wakeAt ?? Date.now(),
			resultAvailable: finishedRun?.hasResult === true,
			notifyContent: tail.lastNotifyContent,
		});

		// An orphan wake is an internal prompt, but it still appends to the same
		// tree, so it uses the same slot and metadata helper as user messages.
		let delivery: WakeDeliveryOutcome | undefined;
		const acceptance = await resolveInternalSend(
			channelDeliveryGate.tryRun(channelId, INTERNAL_DELIVERY_GATE_WAIT_MS, async () => {
				const leafBefore = discordSession.session.sessionManager.getLeafId();
				const outcome = await deliverWakePrompt(() => discordSession.session.sendUserMessage(prompt), {
					deliveryWindowMs: INTERNAL_DELIVERY_TIMEOUT_MS,
					turnBudgetMs: userTurnDeliveryTimeoutMs,
					// Without a subscriber there is no delivery signal to observe; the send
					// then runs unbounded, which is what the old code did anyway.
					observeTurnStart: (observer) =>
						subscription?.observeNextUserMessageStarted(observer) ?? (() => {}),
				});
				if (outcome.kind === "undelivered") {
					// Nothing reached the session, so the run must not keep mutating the tree
					// that the next attempt will prompt into.
					void discordSession.abortModelActivities().catch(() => {});
					throw outcome.error;
				}
				delivery = outcome;
				recordDeliveredMessage({
					sessionDir,
					channelId,
					sessionManager: discordSession.session.sessionManager,
					leafBefore,
					isReply: false,
				});
			})
		);

		if (acceptance.kind === "busy") {
			log(`[watchdog] ${channelId} orphan completion wake deferred: delivery slot busy`);
			return false;
		}
		if (acceptance.kind === "rejected") {
			const failed = key ? orphanWakeAttempts.recordFailure(key, Date.now()) : undefined;
			if (failed?.exhausted) {
				console.error(
					`[watchdog] ${channelId} orphan wake abandoned after ${failed.attempts} attempts ` +
						`(key=${key}); the completion stays unannounced: ${String(acceptance.error)}`
				);
				return false;
			}
			console.error(
				`[watchdog] ${channelId} orphan completion wake rejected ` +
					`(attempt ${failed?.attempts ?? 1}/${ORPHAN_WAKE_MAX_ATTEMPTS}, will retry): ${String(acceptance.error)}`
			);
			return false;
		}
		if (key) {
			orphanWakes.mark(key);
			orphanWakeAttempts.clear(key);
		}
		if (delivery?.kind === "started") {
			// Delivered but not settled inside the budget: recorded, never re-injected.
			console.warn(
				`[watchdog] ${channelId} orphan wake turn still running after delivery ` +
					`(budget ${userTurnDeliveryTimeoutMs}ms); recorded as delivered, not re-injecting`
			);
		}
		console.warn(
			`[watchdog] orphan completion run=${recheck.runId ?? finishedRun?.runId ?? "unknown"} channel=${channelId} ` +
				`ageMs=${Date.now() - (recheck.wakeAt ?? decision.wakeAt ?? Date.now())} via=${recheck.detectedBy ?? "notify"}`
		);
		return true;
	}

	/** Transcript a channel's live session writes to, falling back to the default path. */
	function currentTranscriptPath(channelId: string, discordSession?: DiscordSession): string {
		return discordSession?.session.sessionFile || join(sessionDir, `discord-${channelId}.jsonl`);
	}

	/**
	 * Completion evidence read from the transcript instead of from in-memory state.
	 *
	 * Only consulted when the in-memory marker is gone and the run still claims to
	 * be active, so the cost is one tail read per sweep on a channel that already
	 * looks suspicious. Never throws: a missing or corrupt transcript yields no
	 * evidence, which refuses recovery rather than inventing a wedge.
	 */
	function transcriptTerminalAt(channelId: string, discordSession?: DiscordSession): number | undefined {
		try {
			const tail = parseTranscriptTail(readTranscriptTail(currentTranscriptPath(channelId, discordSession)));
			return deriveTranscriptCompletionEvidence(tail)?.terminalAt;
		} catch (err) {
			log(`[${channelId}] Transcript completion evidence unavailable: ${String(err)}`);
			return undefined;
		}
	}

	/**
	 * Run the end-of-turn work for a turn whose settle path will never run.
	 *
	 * A wedged turn is over in every way the user can observe — its final message
	 * is on disk and the session was just rebuilt — but the stale `agent_end`
	 * cannot fire, so the typing indicator and a queued prompt would otherwise sit
	 * there. Exactly one caller wins in practice: after a rebuild the disposed
	 * session's listeners are gone, so the stale `agent_end` cannot fire.
	 */
	async function finishRecoveredTurn(channelId: string): Promise<void> {
		const fresh = sessionStore.get(channelId);
		const recoveredChannel = await fetchChannelObject(channelId);
		if (fresh && recoveredChannel) {
			await finishChannelTurn(channelId, recoveredChannel, fresh.session, typingManager);
			return;
		}
		// No channel to stream a queued prompt into, so the queue waits for the next
		// message instead of being sent into the void.
		applyTypingEvent(channelId, { type: "turn_end" });
		terminalMessageAt.delete(channelId);
	}

	/**
	 * Announce background completions that were written to a transcript but never
	 * delivered, so the bot reacts without a user prompt.
	 *
	 * Runs on startup (a restart mid-workflow is the observed cause) and on every
	 * sweep. Deliberately narrow: a channel with parked messages is left to the
	 * replay path, an active session is left alone, and every wake is keyed so a
	 * restart cannot post the same completion twice.
	 */
	async function runOrphanCompletionSweep(): Promise<void> {
		for (const channelId of orphanCandidateChannels()) {
			try {
				if (recoveringChannels.has(channelId)) continue;
				// The replay path owns a channel whose waiters are already queued.
				if (pendingMessages.forChannel(channelId).length > 0) continue;

				const discordSession = sessionStore.get(channelId);
				if (discordSession?.isModelActive()) continue;

				const tail = parseTranscriptTail(
					readTranscriptTail(currentTranscriptPath(channelId, discordSession))
				);
				// An unreadable tail is not evidence of an orphan; only an unparseable
				// mixture with zero usable records is worth refusing on.
				if (tail.meaningfulCount === 0) continue;

				const decision = isOrphanCompletion({
					channelId,
					tail,
					finishedRun: newestFinishedRun(channelId),
					now: Date.now(),
					isWoken: (key) => orphanWakes.has(key),
				});
				if (!decision.orphan) continue;

				// Bounded: a delivered wake is awaited until its turn settles, because the
				// delivery slot must not be handed back while the run is live. That made one
				// slow channel consume the whole sweep budget, so the step is bounded here
				// and the turn is left to the stall watchdog.
				try {
					await withTimeout(
						wakeOrphanedCompletion(channelId, decision),
						SWEEP_WAKE_STEP_TIMEOUT_MS,
						`orphan wake for ${channelId}`
					);
				} catch (err) {
					console.warn(
						`[watchdog] ${channelId} orphan wake step did not finish within ` +
							`${SWEEP_WAKE_STEP_TIMEOUT_MS}ms - leaving it to the stall watchdog: ${String(err)}`
					);
				}
			} catch (err) {
				console.error(`[discord] Orphan completion check failed for ${channelId}:`, err);
			}
		}
	}

	/**
	 * Drop stale SDK queue copies that duplicate parked messages on an idle session.
	 *
	 * Needed for queues built before the "never park and queue the same message"
	 * invariant (src/idle-queue-recovery.ts): a run that ended without consuming its
	 * followUps leaves an idle session whose queue nothing will ever drain. The
	 * parked store is the source of truth, so the stale copies are dropped and replay
	 * delivers the durable ones; a cleared text with no parked copy is written back to
	 * the store rather than lost.
	 */
	async function clearStaleIdleQueue(
		channelId: string,
		discordSession: DiscordSession
	): Promise<{ cleared: number; refusal: IdleQueueRefusal | null }> {
		const parked = pendingMessages.forChannel(channelId);
		const base = {
			modelActive: discordSession.isModelActive(),
			pendingMessageCount: discordSession.session.pendingMessageCount,
			parkedCount: parked.length,
			recovering: recoveringChannels.has(channelId),
			clearQueueAvailable: typeof discordSession.session.clearQueue === "function",
			hasProgressingAsyncWork: false,
			liveChildProcessCount: 0,
		};
		// Cheap gates first: the child probe spawns a process, so it only runs when
		// everything else already says the queue is ours to clear.
		const cheap = evaluateIdleQueueRecovery(base);
		if (cheap.refusal !== null) return { cleared: 0, refusal: cheap.refusal };

		if (subagentWorkLiveness(discordSession).async) {
			return { cleared: 0, refusal: "async-work-progressing" };
		}
		const childPids = await findLiveChildPids();
		const decision = evaluateIdleQueueRecovery({ ...base, liveChildProcessCount: childPids.length });
		if (decision.refusal !== null) return { cleared: 0, refusal: decision.refusal };

		const cleared = discordSession.session.clearQueue();
		const partition = partitionClearedMessages(cleared, parked);
		partition.unmatched.forEach((orphan, index) => {
			if (!orphan.trim()) return;
			pendingMessages.add({
				channelId,
				discordMessageId: `${STALE_QUEUE_REASON}-${Date.now()}-${index}`,
				content: orphan,
				queuedAt: Date.now(),
				reason: STALE_QUEUE_REASON,
			});
		});
		console.warn(
			`[watchdog] cleared ${partition.total} stale queued message(s) for ${channelId} ` +
				`(idle session, ${parked.length} parked, ${partition.unmatched.length} re-parked)`
		);
		return { cleared: partition.total, refusal: null };
	}

	/** Branch a replay into the pi entry its Discord parent replied to. */
	function replayBranchToEntry(session: DiscordSession, entryId: string): boolean {
		try {
			session.session.sessionManager.branch(entryId);
			session.session.agent.state.messages = session.session.sessionManager.buildSessionContext().messages;
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Re-send messages parked while the channel was draining background subagent
	 * work (see src/pending-messages.ts) now that the blocking run is gone.
	 *
	 * Entries stay parked when the session is still busy or the send fails, so a
	 * later sweep retries them instead of losing the message.
	 */
	async function replayPendingMessages(channelId: string): Promise<number> {
		const parked = pendingMessages.forChannel(channelId);
		if (parked.length === 0) return 0;
		// Drain (deploy in progress): replay starts a run, so it waits. The messages
		// are already durable, and the next process replays them on startup.
		if (drain.isDraining()) {
			log(`[drain] skipped replay of ${parked.length} parked message(s) for ${channelId}: draining`);
			return 0;
		}
		// The 60s sweep runs fire-and-forget: without this guard a slow replay (it
		// used to await an unbounded abort) overlapped the next tick and re-sent the
		// same parked snapshot.
		if (replaysInFlight.has(channelId)) {
			log(`[${channelId}] Replay already in flight - skipping ${parked.length} parked message(s)`);
			return 0;
		}

		const discordSession = sessionStore.get(channelId);
		if (!discordSession) {
			log(`[${channelId}] Cannot replay ${parked.length} parked message(s): no session for this channel`);
			return 0;
		}

		replaysInFlight.add(channelId);
		try {
			// A replay without a subscription is invisible: the user message never
			// surfaces as an event, so delivery cannot be observed and the answer would
			// post nowhere. Subscribe first, exactly as handleMessage() does.
			if (!sessionSubscriptions.has(channelId)) {
				const replayChannel = await fetchChannelObject(channelId);
				if (replayChannel) {
					ensureChannelSubscription(channelId, discordSession, replayChannel);
					log(`[${channelId}] Replay: subscribed to the session so delivery can be observed`);
				}
			}
			if (discordSession.isModelActive()) {
				// Parked messages are re-delivered for a run that swallowed them, but an
				// active run is not by itself proof of a wedge: a long bash tool or a sync
				// subagent child holds the turn open without emitting anything. Aborting
				// those every 60s is exactly the live-work destruction the watchdog gates
				// exist to prevent, so ask the same gates first and leave the messages
				// parked when they refuse.
				const refusal = await parkedReplayAbortRefusal(discordSession, channelId);
				if (refusal) {
					log(
						`[${channelId}] Replay: not aborting the active run (${refusal}) - leaving ${parked.length} message(s) parked`
					);
					return 0;
				}
				// Nothing can be delivered while a wedged run (a stuck agent_end drain)
				// holds the session, so abort it - bounded, or the replay itself would hang.
				log(`[${channelId}] Replay: aborting stuck model activity before re-delivering ${parked.length} message(s)`);
				await abortModelActivitiesBounded(discordSession, channelId);
			}

			// Messages already sitting in the SDK's queue are delivered by the session
			// itself, so replaying them as well would send them twice — but only while a
			// run is actually active. The queue also holds followUp copies of parked
			// messages, and a run that ended without consuming them leaves an IDLE session
			// whose queue nothing will ever drain (2026-11-16: two entries, session idle,
			// both detectors correctly said `not-active`, replay refused forever). So an
			// idle session's stale copies are cleared and the durable store decides what is
			// delivered; only an active run keeps the guard.
			const alreadyQueued = discordSession.session.pendingMessageCount;
			if (alreadyQueued > 0) {
				if (discordSession.isModelActive()) {
					log(`[${channelId}] Replay: ${alreadyQueued} message(s) still queued in the session - leaving ${parked.length} parked for a later sweep`);
					return 0;
				}
				const cleared = await clearStaleIdleQueue(channelId, discordSession);
				if (cleared.refusal !== null) {
					log(
						`[${channelId}] Replay: ${alreadyQueued} queued message(s) not cleared (${cleared.refusal}) - ` +
							`leaving ${parked.length} parked for a later sweep`
					);
					return 0;
				}
				if (discordSession.session.pendingMessageCount > 0) {
					log(
						`[${channelId}] Replay: queue still holds ${discordSession.session.pendingMessageCount} message(s) after clearing - ` +
							`leaving ${parked.length} parked`
					);
					return 0;
				}
			}

			let replayed = 0;
			for (const entry of parked) {
				if (discordSession.isModelActive()) {
					log(`[${channelId}] Replay: session active again, leaving ${parked.length - replayed} message(s) parked`);
					break;
				}
				log(`[${channelId}] Replaying queued message ${entry.discordMessageId}: ${entry.content.slice(0, 50)}`);
				// Replay uses the same delivery slot as normal prompts: a parked message
				// must not branch the tree while another message is mid-send.
				const gateOutcome = await channelDeliveryGate.tryRun(
					channelId,
					REPLAY_DELIVERY_TIMEOUT_MS,
					async () => {
						if (discordSession.isModelActive()) return { kind: "active" as const };
						const subscription = sessionSubscriptions.get(channelId);
						const isReply = !!entry.isReply;
						if (isReply && entry.parentDiscordMessageId) {
							const parentId = loadBranchMetadata(sessionDir, channelId).discordMsgToPiEntryId.get(
								entry.parentDiscordMessageId
							);
							if (parentId && replayBranchToEntry(discordSession, parentId)) {
								log(`[${channelId}] Replay branched to reply parent ${parentId}`);
							}
						}
						subscription?.setPendingDiscordMessageId(entry.discordMessageId, isReply);
						const leafBefore = discordSession.session.sessionManager.getLeafId();
						let recordMetadata = true;
						const record = () => {
							if (!recordMetadata) return;
							recordMetadata = false;
							recordDeliveredMessage({
								sessionDir,
								channelId,
								sessionManager: discordSession.session.sessionManager,
								leafBefore,
								discordMessageId: entry.discordMessageId,
								isReply,
							});
						};
						// Delivery and metadata recording both complete while the gate is held.
						// A late settle must not write metadata after another prompt has
						// branched: the bounded wait closes that window below.
						const sendSettled = discordSession.session.sendUserMessage(entry.content).then(
							() => {
								record();
								return { kind: "settled" as const };
							},
							(error: unknown) => ({ kind: "rejected" as const, error })
						);
						const delivered = subscription?.waitForUserMessageDelivered(
							entry.discordMessageId,
							REPLAY_DELIVERY_TIMEOUT_MS
						) ?? Promise.resolve(true);
						try {
							const [sendResult, deliveryOk] = await withTimeout(
								Promise.all([sendSettled, delivered]),
								REPLAY_DELIVERY_TIMEOUT_MS,
								`replay ${entry.discordMessageId}`
							);
							if (!deliveryOk) return { kind: "delivered" as const, ok: false };
							return sendResult;
						} catch (error) {
							// The user mapping is recorded when its message_end event fires. Never
							// write a guessed mapping here: on a timeout the user entry may still
							// be the leaf, which would make the parent look like the sent message.
							return { kind: "timeout" as const, error };
						}
					}
				);
				if (!gateOutcome.acquired) {
					log(`[${channelId}] Replay: delivery slot busy, leaving ${parked.length - replayed} message(s) parked`);
					break;
				}
				const outcome = gateOutcome.value;

				if (outcome.kind === "active") {
					log(`[${channelId}] Replay: session active again, leaving ${parked.length - replayed} message(s) parked`);
					break;
				}
				if (outcome.kind === "rejected") {
					// The user entry may already have removed the durable copy on delivery.
					// Restore it so a rejected send cannot silently lose the message.
					pendingMessages.add({ ...entry, reason: "replay-rejected" });
					log(`[${channelId}] Replay failed for ${entry.discordMessageId} (stays parked): ${outcome.error}`);
					break;
				}
				if (outcome.kind === "timeout") {
					// The run neither settled nor confirmed delivery in the bounded window.
					// No metadata was written outside the gate, so a later sweep can retry.
					log(
						`[${channelId}] Replay: ${entry.discordMessageId} timed out after ` +
							`${REPLAY_DELIVERY_TIMEOUT_MS}ms - stays parked (${outcome.error})`
					);
					break;
				}
				if (outcome.kind === "delivered" && !outcome.ok) {
					// No delivery event within the window and the run never settled either.
					// Keep the durable copy: a later sweep retries once the session is free.
					log(
						`[${channelId}] Replay: ${entry.discordMessageId} not confirmed delivered within ` +
							`${REPLAY_DELIVERY_TIMEOUT_MS}ms - stays parked`
					);
					break;
				}

				pendingMessages.remove(channelId, entry.discordMessageId);
				replayed++;
			}
			return replayed;
		} finally {
			replaysInFlight.delete(channelId);
		}
	}

	function getChannelDisplayName(channel: DMChannel | TextChannel | NewsChannel | ThreadChannel): string {
		if (channel.type === ChannelType.DM) {
			const dmChannel = channel as DMChannel;
			return dmChannel.recipient?.username || "DM";
		}
		return ((channel as TextChannel | NewsChannel | ThreadChannel).name) || "Unknown";
	}

	/**
	 * Run the abort for the interrupt path with a hard time limit.
	 *
	 * The SDK's abort() awaits waitForIdle(), which stays open while pi-subagents
	 * drains background subagents inside its agent_end handler (default timeout
	 * 30 minutes) — and aborting does not stop that drain, because async subagents
	 * are detached processes in their own process group. Waiting for it is what
	 * made a new message look ignored, so give up after abortWaitTimeoutMs and let
	 * the send path queue the message as a follow-up instead.
	 *
	 * Never throws. Returns true when the abort settled within the limit.
	 */
	async function abortModelActivitiesBounded(discordSession: DiscordSession, channelId: string): Promise<boolean> {
		// Our own interrupt is about to make the SDK emit events: aborted message,
		// agent_end, settles. None of those are the model working, so mute liveness
		// stamping for the window they land in. See src/stall-evidence.ts.
		noteInterruptIssued(channelId);
		const abortSettled = discordSession.abortModelActivities().then(
			() => true,
			(error) => {
				log(`[${channelId}] Abort failed: ${error}`);
				return true;
			}
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => {
				log(
					`[${channelId}] abort did not settle within ${abortWaitTimeoutMs}ms (run still draining) - continuing`
				);
				resolve(false);
			}, abortWaitTimeoutMs);
		});
		try {
			return await Promise.race([abortSettled, timedOut]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/**
	 * Evaluate the watchdog gates for a channel's current session.
	 *
	 * The 60s sweep and the first-contact path in handleMessage() must ask exactly
	 * the same question — "is this active run provably wedged?" — so both call this
	 * instead of assembling the inputs twice. A second copy of the gate list is how
	 * a live turn ends up destroyed by one path while the other refuses.
	 */
	function evaluateStuckRunForChannel(channelId: string, discordSession: DiscordSession): StuckRunEvaluation {
		const work = subagentWorkLiveness(discordSession);
		return evaluateStuckRun({
			modelActive: discordSession.isModelActive(),
			idleMs: Date.now() - (lastSdkEventAt.get(channelId) ?? Date.now()),
			thresholdMs: stuckRunThresholdMs,
			hasPendingBackgroundWork: work.async,
			inFlightToolCount: inFlightTools.liveCount(channelId, stuckRunThresholdMs),
			hasActiveSubagentWork: work.sync,
			priorConfirmations: stuckRunConfirmations.get(channelId) ?? 0,
		});
	}

	/**
	 * Ask the post-completion stall question for a channel's current session.
	 *
	 * Two phases because the child-process probe is a subprocess: the cheap gates
	 * (is the run active, did its final message land, has anything happened since,
	 * is a tool running, how long has it been) decide whether probing is worth
	 * anything at all. `liveChildProcessCount: 0` in phase one is not a claim — it
	 * simply cannot refuse there, and phase two re-evaluates with the real count.
	 *
	 * Returns the refusing gate, or null when the turn is provably over and its
	 * settle path never finished.
	 */
	async function evaluatePostCompletionStallForChannel(
		channelId: string,
		discordSession: DiscordSession
	): Promise<{ refusal: PostCompletionStallRefusal | null; liveChildPids: number[] }> {
		const markerAt = terminalMessageAt.get(channelId);
		// The marker only lives in memory. A restart, a recreated session, or an
		// interruption that erased it earlier would leave the check with no evidence
		// even though the transcript still says the turn is over — so fall back to
		// disk while the run claims to be active. See src/stall-evidence.ts.
		const terminalAt =
			markerAt ?? (discordSession.isModelActive() ? transcriptTerminalAt(channelId, discordSession) : undefined);
		const work = subagentWorkLiveness(discordSession);
		const base: PostCompletionStallInput = {
			modelActive: discordSession.isModelActive(),
			msSinceTerminalMessage: terminalAt === undefined ? undefined : Date.now() - terminalAt,
			eventSinceTerminal:
				terminalAt !== undefined && (lastSdkEventAt.get(channelId) ?? 0) > terminalAt,
			inFlightToolCount: inFlightTools.liveCount(channelId, stuckRunThresholdMs),
			// Async subagent children run detached (own process group), so they are
			// neither a tool in flight nor a child of this process: only the gate
			// accounting can see that a drain is legitimately still waiting — and that
			// accounting is cross-checked against the run store, because a *finished*
			// run whose completion notice is still queued is the wedge itself.
			hasPendingSubagentWork: work.sync || work.async,
			liveChildProcessCount: 0,
			graceMs: postCompletionStallGraceMs,
		};

		const cheapRefusal = evaluatePostCompletionStall(base);
		if (cheapRefusal !== null) return { refusal: cheapRefusal, liveChildPids: [] };

		const liveChildPids = await findLiveChildPids();
		const refusal = evaluatePostCompletionStall({
			...base,
			liveChildProcessCount: liveChildPids.length,
		});
		return { refusal, liveChildPids };
	}

	/**
	 * Heal a wedged channel when the user writes into it, instead of answering 🛑.
	 *
	 * Waiting for the sweep means the first prompt after a wedge is answered with
	 * "🛑 Interrupted by user" and then parked behind a run that can never settle:
	 * the user's message is destroyed either way, so there is nothing to protect by
	 * waiting. Two detections can admit a channel here: the post-completion stall
	 * (precise — the turn's final message is on disk and nothing has happened since)
	 * or the generic idle watchdog (silent past the 45-minute threshold, confirmation
	 * streak met).
	 *
	 * Returns true when the channel is usable and the caller must skip the interrupt
	 * path; false when the gates refused and today's interrupt behaviour applies.
	 */
	async function recoverWedgedSessionOnFirstContact(
		channelId: string,
		discordSession: DiscordSession
	): Promise<boolean> {
		const evaluation = evaluateStuckRunForChannel(channelId, discordSession);
		const stall = await evaluatePostCompletionStallForChannel(channelId, discordSession);
		const stalled = stall.refusal === null;
		if (!evaluation.shouldRecover && !stalled) return false;

		// Last resort before destroying a session, same as in the sweep: a live
		// child (sync subagent, process tool) means the silence is work. The stall
		// probe already checked; the idle path has not.
		if (!stalled) {
			const childPids = await findLiveChildPids();
			if (childPids.length > 0) {
				console.warn(
					`[watchdog] ${channelId} first contact refused: ${childPids.length} child process(es) alive (pids ${childPids.join(",")})`
				);
				return false;
			}
		}

		const terminalAt = terminalMessageAt.get(channelId);
		const idleMs = Date.now() - (lastSdkEventAt.get(channelId) ?? Date.now());
		const since = stalled
			? `post-completion stall ${terminalAt === undefined ? 0 : Date.now() - terminalAt}ms after final message`
			: `idle ${Math.round(idleMs / 1000)}s`;
		console.warn(`[watchdog] ${channelId} first-contact recovery, ${since} - no interrupt message`);
		try {
			await recoverStuckSession(channelId);
		} catch (err) {
			console.error(`[discord] First-contact recovery failed for ${channelId}:`, err);
			return false;
		}
		return true;
	}

	/**
	 * Force a wedged channel back to a usable session.
	 *
	 * A run can park between `agent_end` and the SDK's settle path, and only that
	 * settle path clears `_isAgentRunActive` — so `isModelActive()` stays true,
	 * every incoming message looks like an interrupt, and `abort()` waits on a flag
	 * nothing will ever clear (its bounded wait always times out). That phase has
	 * no deadline, so the only remaining lever is to throw the session object away
	 * and reopen it from the transcript: `dispose()` + `getOrCreate()` is the same
	 * path /cwd already uses. The recreated session has an empty follow-up queue,
	 * which is what lets replayPendingMessages() deliver the parked messages.
	 *
	 * Returns true when the session had to be recreated.
	 */
	async function recoverStuckSession(channelId: string): Promise<boolean> {
		const existing = recoveriesInFlight.get(channelId);
		if (existing) {
			log(`[watchdog] ${channelId} recovery already in flight - waiting for it`);
			return existing;
		}
		recoveringChannels.add(channelId);
		// .finally() stands outside recreateStuckSession() on purpose: an early
		// `return false` inside it resolves the promise in the same tick, and a
		// guard cleared before the map entry exists would leave a resolved promise
		// behind that every later recovery would await forever.
		const recovery = recreateStuckSession(channelId).finally(() => {
			recoveringChannels.delete(channelId);
			recoveriesInFlight.delete(channelId);
		});
		recoveriesInFlight.set(channelId, recovery);
		return recovery;
	}

	async function recreateStuckSession(channelId: string): Promise<boolean> {
		const discordSession = sessionStore.get(channelId);
		if (!discordSession) return false;

		// Logged here rather than at each call site: every recovery goes through
		// this function, and the snapshot is only useful right before the teardown
		// that would destroy the evidence.
		logOutstandingSubagentRuns(channelId);

		const idleMs = Date.now() - (lastSdkEventAt.get(channelId) ?? Date.now());
		const idleSeconds = Math.round(idleMs / 1000);

		// Stage 1: a plain abort is cheap and keeps the live session (and its
		// context), so try it first — a run that is merely slow still settles.
		const abortSettled = await abortModelActivitiesBounded(discordSession, channelId);
		if (abortSettled && !discordSession.isModelActive()) {
			log(`[watchdog] ${channelId} idle ${idleSeconds}s, abort settled - session kept`);
			return false;
		}

		// Stage 2: still active after the bounded abort, so the run cannot settle.
		// console.warn, not log(): log() is gated on DISCORD_DEBUG, and a session
		// teardown on a live channel must be visible in the journal.
		// The snapshot rides on the teardown line itself, not just the earlier
		// pre-abort line: this is the line that says a session was destroyed, so it
		// has to name what was outstanding at that moment on its own.
		console.warn(
			`[watchdog] ${channelId} idle ${idleSeconds}s, abort did not settle - recreating session - ${outstandingRunsSnapshot().snapshot}`
		);
		// Output already accepted for this channel is flushed before the rebuild, so
		// the pre-recovery turn's last lines still land in order instead of racing
		// the recreated session's first output. Bounded: a stuck send is abandoned
		// rather than blocking recovery.
		await sendQueue.release(channelId, 10_000);
		const disposedSession = discordSession.session;
		sessionStore.dispose(channelId);
		// The disposed session's send is still holding the delivery slot: its release
		// lives in the gate's `finally`, which cannot run until the settle path it is
		// waiting on returns, and that is the drain this recovery exists because of.
		// Nobody else can release it either, so without this reset the channel stays
		// dead after a successful recreate - every new prompt parks, every replay
		// fails - until the process restarts.
		//
		// Safe to abandon that holder: `AgentSession.dispose()` aborts the run at the
		// agent level (`agent.abort()`), so the turn cannot reach a prompt of its own
		// again, and the gate's release is idempotent. The one write that can still
		// land - branch metadata recorded by the abandoned turn - is guarded in
		// deliver() by a live-session identity check.
		const heldBeforeReset = describeDeliverySlot(channelId);
		channelDeliveryGate.reset(channelId);
		console.warn(`[watchdog] ${channelId} delivery slot reset after session dispose (was: ${heldBeforeReset})`);
		// The wedged turn never reached its agent_end cleanup, so its typing
		// indicator would otherwise keep pulsing until Discord's own timeout.
		applyTypingEvent(channelId, { type: "turn_end" });
		// Drop every per-channel binding to the dead session, or the re-subscribe
		// below makes every agent event fire twice (the duplicate-output hazard
		// subscribeToSession() cannot dedup by itself).
		subscribedSessions.delete(channelId);
		sessionSubscriptions.delete(channelId);
		sessionMessageIndex.delete(channelId);
		discordMessageToSession.delete(channelId);
		lastSdkEventAt.delete(channelId);
		stuckRunConfirmations.delete(channelId);
		terminalMessageAt.delete(channelId);
		stallRefusalStreaks.delete(channelId);
		interruptLivenessMutedUntil.delete(channelId);
		// The wedged run's tool is gone with it; a stale call would otherwise
		// block the next recovery for this channel.
		inFlightTools.drop(channelId);
		turnEpochs.clear(channelId);
		// A queued-prompt claim on this dead session can never be released by its
		// settle path. Drop it so the recreated session can dispatch prompts.
		queuedPromptDispatches.forgetSession(channelId, disposedSession);
		cronSubscribedSessions.delete(channelId); // keeper re-binds on its next pass

		const recreated = await sessionStore.getOrCreate(channelId, sessionStore.getChannelName(channelId));
		const channel = await fetchChannelObject(channelId);
		if (channel) {
			// Replayed prompts must stream their output somewhere: without a
			// subscription the agent would answer into the void.
			const sub = subscribeToSession(
				recreated.session,
				channelId,
				channel,
				typingManager,
				sessionDir,
				getChannelOutputSettings
			);
			subscribedSessions.add(channelId);
			sessionSubscriptions.set(channelId, sub);
			log(`[watchdog] ${channelId} session recreated and re-subscribed`);
		} else {
			// handleMessage() subscribes on the next user message instead.
			log(`[watchdog] ${channelId} session recreated without a channel object - subscribing on next message`);
		}
		stampSdkActivity(channelId);
		return true;
	}

	/**
	 * Shut the bot down for /exit.
	 *
	 * shutdown() can hang (disposing sessions waits on the same agent_end drain),
	 * so a hard exit is armed first: the user asked to exit, and an unresponsive
	 * bot that ignores /exit is worse than a slightly unclean exit.
	 */
	async function exitBot(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel,
		channelId: string
	): Promise<void> {
		// Armed before anything that can block: sendToDiscord() rethrows channel.send
		// failures (missing permissions, unresolvable channel, 429) and shutdown()
		// waits on the same agent_end drain that made /exit look ignored. The user
		// asked to exit, so nothing here may prevent or delay it.
		setTimeout(() => {
			console.error(`[discord] Shutdown did not finish within ${shutdownHardExitTimeoutMs}ms - forcing exit`);
			process.exit(0);
		}, shutdownHardExitTimeoutMs).unref();

		const queue = promptQueue.get(channelId);
		if (queue && queue.length > 0) {
			try {
				await sendToDiscord(
					channel as DMChannel | TextChannel | NewsChannel,
					`⚠️ **Exiting with ${queue.length} queued prompt(s) that will be lost:**\n${queue.map((p, i) => `${i + 1}. ${p.length > 80 ? p.slice(0, 80) + '...' : p}`).join('\n')}`
				);
				promptQueue.delete(channelId);
			} catch (error) {
				// Keep the queue so savePromptQueue() below persists it for the restart.
				console.error("[discord] Failed to announce discarded queued prompts:", error);
			}
		}
		try {
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "😵 Exiting");
		} catch (error) {
			console.error("[discord] Failed to send exit notice:", error);
		}
		try {
			savePromptQueue();
		} catch (error) {
			console.error("[discord] Failed to save the prompt queue on exit:", error);
		}
		shutdown().catch((error) => {
			console.error("[discord] Shutdown failed - forcing exit:", error);
			process.exit(1);
		});
	}

	/**
	 * Drain a freshly enqueued prompt when no turn exists to drain it later.
	 *
	 * The decision and the claim happen synchronously, so an `agent_end` that
	 * fires while the /queue confirmation is being sent cannot make both paths
	 * dispatch the same prompt. A `session-active` refusal starts one bounded
	 * recheck loop: `waitForIdle()` for a real agent run, short polls for bash
	 * and retry states, which emit no `agent_end` at all.
	 */
	async function dispatchQueuedPromptIfIdle(
		channelId: string,
		channel: DMChannel | TextChannel | NewsChannel,
		discordSession: DiscordSession
	): Promise<void> {
		// Drain (deploy in progress): do not dispatch and do not arm the settle
		// recheck — it would keep a timer alive across the restart for no benefit.
		// The prompt stays in the durable queue for the next message or process.
		if (drain.isDraining()) {
			log(`[drain] skipped queued prompt dispatch for ${channelId}: draining`);
			return;
		}
		let decision = decideIdlePromptQueueDispatch({
			modelActive: discordSession.isModelActive(),
			parkedMessages: pendingMessages.forChannel(channelId).length,
			recovering: recoveringChannels.has(channelId) || replaysInFlight.has(channelId),
			dispatchInFlight: queuedPromptDispatches.inFlight(channelId, discordSession.session),
		});
		if (decision.dispatch) {
			await dispatchNextQueuedPrompt(channelId, channel, discordSession.session);
			return;
		}
		log(`[${channelId}] Queued prompt waits for ${decision.refusal}`);
		if (!needsSettleRecheck(decision) || !queuedPromptSettleRechecks.tryBegin(channelId)) return;
		void (async () => {
			const deadline = Date.now() + QUEUED_PROMPT_SETTLE_RECHECK_MS;
			let live = discordSession;
			while (true) {
				const remaining = deadline - Date.now();
				const wait = decideRecheckWait({
					decision,
					runActive: live.session.isStreaming || live.session.isCompacting,
					remainingMs: remaining,
				});
				if (wait === "stop") return;
				try {
					if (wait === "idle") {
						await withTimeout(
							live.session.waitForIdle(),
							remaining,
							`[${channelId}] queued prompt settle recheck`
						);
					} else {
						await delay(Math.min(QUEUED_PROMPT_RECHECK_POLL_MS, remaining));
					}
				} catch {
					return;
				}
				// The watchdog may have replaced the session while we waited.
				const stored = sessionStore.get(channelId);
				if (!stored) return; // recovery owns the queue from here
				live = stored;
				decision = decideIdlePromptQueueDispatch({
					modelActive: live.isModelActive(),
					parkedMessages: pendingMessages.forChannel(channelId).length,
					recovering: recoveringChannels.has(channelId) || replaysInFlight.has(channelId),
					dispatchInFlight: queuedPromptDispatches.inFlight(channelId, live.session),
				});
				if (decision.dispatch) {
					await dispatchNextQueuedPrompt(channelId, channel, live.session);
					return;
				}
			}
		})().finally(() => queuedPromptSettleRechecks.finish(channelId));
	}

	async function handleMessage(
		channel: DMChannel | TextChannel | NewsChannel | ThreadChannel,
		message: any
	): Promise<void> {
		const channelId = channel.id;
		const channelName = getChannelDisplayName(channel);

		// /exit is control-plane: it must work even when the session is wedged.
		// Handling it before any session lookup, subscribe or abort means it can
		// never be parked behind a turn that never settles.
		if (message.content?.trim() === "/exit") {
			await exitBot(channel, channelId);
			return;
		}

		// Show typing immediately for real prompts (non-command messages) so the
		// user sees activity during session setup, image downloads and the wait
		// for the first API response — not just once streaming starts. Command
		// messages (slash/!/..) are handled below and show typing only where
		// they actually trigger work.
		const messageContent = message.content?.trim() ?? "";

		// Drain (deploy in progress): nothing new may start. Park first, before the
		// session lookup and the typing indicator, so a deploy does not leave a
		// "typing…" indicator on a channel that is deliberately idle. /exit above
		// stays reachable because it is the only way out of a wedged process.
		if (drain.isDraining()) {
			const parked = parkUserMessage(channelId, message, "draining");
			log(
				`[drain] skipped message ${message.id} for ${channelId}: ${parked ? "parked for replay" : "no text, could not be parked"}`
			);
			if (!parked) {
				await sendToDiscord(
					channel as DMChannel | TextChannel | NewsChannel,
					"🌙 Restarting to deploy an update — please resend your message in a moment."
				).catch(() => {});
			}
			return;
		}

		if (!messageContent.startsWith("/") && !messageContent.startsWith("!")) {
			applyTypingEvent(channelId, { type: "turn_start" });
		}

		sessionStore.setChannelName(channelId, channelName);
		let discordSession = await sessionStore.getOrCreate(channelId, channelName);
		// Both are reassigned below when the watchdog rebuilds the session under us —
		// the disposed object would silently swallow the prompt.
		let session = discordSession.session;

		// Track user message for deletion handling (old approach for assistant/tool messages)
		// User messages are at index = session.messages.length before we add them
		const userMessageIndex = session.messages.length;
		if (!discordMessageToSession.has(channelId)) {
			discordMessageToSession.set(channelId, new Map());
		}
		discordMessageToSession.get(channelId)!.set(message.id, {
			sessionIndex: userMessageIndex,
			type: "user"
		});

		// Check for non-interrupting commands (slash commands that should not abort the agent)
		const isNonInterruptingCommand = message.content === "/session" || message.content.startsWith("/session ") ||
			message.content === "/fork" || message.content.startsWith("/fork ") ||
			message.content === "/new" ||
			message.content === "/resume" || message.content.startsWith("/resume ") ||
			message.content === "/queue" || message.content.startsWith("/queue ") ||
			message.content === "/label" || message.content.startsWith("/label ") ||
			message.content === "/labels" ||
			message.content === "/sessions" ||
			message.content === "/cwd" || message.content.startsWith("/cwd ") ||
			message.content === "/channel" ||
			message.content === "/help" ||
			message.content === "/session" ||
			message.content === "/models" || message.content.startsWith("/models ") ||
			message.content === "/model" || message.content.startsWith("/model ") ||
			message.content === "/settings" ||
			message.content === "/hide" || message.content.startsWith("/hide ") ||
			message.content === "/show" || message.content.startsWith("/show ") ||
			message.content === "/compact" || message.content.startsWith("/compact ");

		// Only abort if the agent is active AND this is not a non-interrupting command.
		// Any new message aborts the running main turn: async background subagents
		// live in their own process group and keep running, so there is nothing to
		// wait for (waiting is what used to swallow messages behind a stuck turn).
		const shouldInterrupt = shouldInterruptForIncomingMessage({
			modelActive: discordSession.isModelActive(),
			nonInterruptingCommand: isNonInterruptingCommand,
		});
		if (shouldInterrupt) {
			// The run may be wedged rather than busy: a wedged run never settles, so
			// interrupting it only parks this prompt behind a queue nothing drains.
			// Same gates as the 60s sweep, so the two paths cannot disagree about
			// whether this silence is work.
			const healed = await recoverWedgedSessionOnFirstContact(channelId, discordSession);
			// Recovery either replaced the session or, when its rebuild failed, left the
			// channel with none: dispose() sets no flag, so prompt() on the old object
			// would run on an orphan the store no longer tracks. Re-read the store on
			// both outcomes instead of trusting the local reference.
			const storedSession = sessionStore.get(channelId);
			if (storedSession && storedSession !== discordSession) {
				discordSession = storedSession;
				session = storedSession.session;
				// The rebuild dropped this channel's Discord→session index, so re-register
				// the prompt at its place in the fresh transcript (message deletion and
				// reply branching read that index).
				const index = discordMessageToSession.get(channelId) ?? new Map();
				discordMessageToSession.set(channelId, index);
				index.set(message.id, { sessionIndex: session.messages.length, type: "user" });
			} else if (!storedSession) {
				// The watchdog disposed the wedged session and the rebuild failed (e.g.
				// getOrCreate threw): there is nothing left to deliver into, so park the
				// text durably and say so rather than dropping it on an orphan.
				console.error(`[${channelId}] Recovery left no session - parking message ${message.id}`);
				const undeliverableText = (message.content ?? "").trim();
				if (undeliverableText) {
					pendingMessages.add({
						channelId,
						discordMessageId: message.id,
						authorId: message.author?.id,
						authorName: message.author?.username,
						content: message.content ?? "",
						isReply: !!message.reference,
						queuedAt: Date.now(),
						parentDiscordMessageId: message.reference?.messageId,
						reason: "recovery-failed",
					});
				}
				applyTypingEvent(channelId, { type: "turn_end" });
				await sendToDiscord(
					channel as DMChannel | TextChannel | NewsChannel,
					"⚠️ Session recovery failed - your message is queued and will be retried."
				).catch(() => {});
				return;
			}
			if (!healed) {
				log(`[${channelId}] User interrupted - aborting current operation`);
				sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "🛑 Interrupted by user").catch(() => {});
				// Bounded: abort() can stay open for as long as the agent_end drain. The
				// send path below parks the message if the session is still busy.
				await abortModelActivitiesBounded(discordSession, channelId);
				// dont hide typing manager, fall through to sending the interrupted message to the agent
			} else {
				// A recovery that forgets the parked messages answers the wrong question:
				// this channel owes the user an answer to text it never delivered, and the
				// agent cannot know that. Production 2026-12-04 00:12: the user's real
				// question sat on disk while the recovered turn answered "status?" with
				// "nothing was running from my side". Replay what is owed first; this
				// prompt then follows (the send path parks it while the replayed turn
				// runs, which is the honest order).
				const replayDecision = decideRecoveryReplay({
					healed,
					parkedCount: pendingMessages.forChannel(channelId).length,
					draining: drain.isDraining(),
					replayInFlight: replaysInFlight.has(channelId),
				});
				if (replayDecision.replay) {
					console.warn(
						`[${channelId}] First-contact recovery: replaying parked message(s) before this prompt ` +
							`so the agent answers what this channel still owes`
					);
					try {
						// Bounded: the message that triggered the recovery must still get an
						// answer even if the replay itself wedges.
						await withTimeout(
							replayPendingMessages(channelId),
							SWEEP_REPLAY_STEP_TIMEOUT_MS,
							`recovery replay for ${channelId}`
						);
					} catch (err) {
						console.error(`[${channelId}] Recovery replay did not complete:`, err);
					}
				} else {
					log(`[${channelId}] Recovery replay skipped (${replayDecision.refusal})`);
				}
			}
		}

		// Subscribe to session events once
		// FIX: Add to set BEFORE calling subscribeToSession to prevent race condition
		// where two rapid messages could both pass the has() check before either adds
		if (recoveringChannels.has(channelId)) {
			// The watchdog is replacing this channel's session right now; it
			// re-subscribes when it is done. Subscribing here as well would leave two
			// listeners on one session and post every event twice.
			log(`[${channelId}] Session recovery in flight - subscription handled by the watchdog`);
		} else if (!subscribedSessions.has(channelId)) {
			subscribedSessions.add(channelId);
			subscribeCount++;
			log(`[${channelId}] Subscribing to session (total subscriptions: ${subscribeCount})`);
			const sub = subscribeToSession(session, channelId, channel as DMChannel | TextChannel | NewsChannel, typingManager, sessionDir, getChannelOutputSettings);
			sessionSubscriptions.set(channelId, sub);
		} else {
			log(`[${channelId}] Already subscribed, skipping`);
		}

		log(`[${channelId}] handleMessage complete. sendToDiscord called ${sendCount} times total so far`);

		// Update last activity
		sessionStore.touch(channelId);

		// Handle reply branching - update metadata before sending message
		const metadata = loadBranchMetadata(sessionDir, channelId);

		// Prepare content for the agent (text + images)
		const agentContent: any[] = [];
		if (message.content?.trim()) {
			agentContent.push({ type: "text", text: message.content });
		}

		// Add image attachments
		log(`[${channelId}] Processing ${message.attachments?.size ?? 0} attachments`);
		if (message.attachments) {
			for (const attachment of message.attachments.values()) {
				log(`[${channelId}] Attachment found: ${JSON.stringify({ id: attachment?.id, url: attachment?.url, contentType: attachment?.contentType })}`);
				if (!attachment || !attachment.url) {
					log(`[${channelId}] Attachment missing URL!`);
					continue;
				}

				const urlWithoutQuery = attachment.url.split('?')[0];
				const isImage = attachment.contentType?.startsWith('image/') || 
								 /\.(jpg|jpeg|png|gif|webp)$/i.test(urlWithoutQuery);
				
				if (isImage) {
					const mimeType = attachment.contentType || 
									 (urlWithoutQuery.endsWith('.png') ? 'image/png' : 
									  urlWithoutQuery.endsWith('.gif') ? 'image/gif' : 
									  urlWithoutQuery.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
					try {
						const response = await fetch(attachment.url);
						const buffer = await response.arrayBuffer();
						const base64Data = Buffer.from(buffer).toString('base64');
						log(`[${channelId}] Base64 conversion: length=${base64Data.length}, snippet=${base64Data.slice(0, 30)}...`);
						log(`[${channelId}] Adding image attachment: ${attachment.url} (MIME: ${mimeType})`);

						// Downscale/compress images before sending to the LLM. Discord
						// attachments are often multi-MB photos; sending them at full size
						// makes every request carry megabytes of base64 per image. Heavy
						// multimodal payloads make some providers (e.g. opencode-go) drop
						// the stream before it finishes ("Stream ended without
						// finish_reason"). Falls back to the original if resizing fails.
						const { downscaleImage } = await import("./image-utils.ts");
						const downscaled = await downscaleImage(base64Data, mimeType);
						const imageData = downscaled.data;
						const imageMime = downscaled.mimeType;
						if (downscaled.wasDownscaled) {
							log(`[${channelId}] Image downscaled: ${base64Data.length} → ${imageData.length} base64 chars (${imageMime})`);
						}

						const imagePart = {
							type: "image",
							data: imageData,
							mimeType: imageMime,
						};
						log(`[${channelId}] imagePart data starts with: ${imageData.startsWith('http') ? 'URL (WRONG)' : 'Base64 (CORRECT)'}`);
						agentContent.push(imagePart);
					} catch (e) {
						log(`[${channelId}] Failed to fetch image ${attachment.url}: ${e}`);
					}
				} else {
					log(`[${channelId}] Skipping non-image attachment: ${attachment.url} (MIME: ${attachment.contentType})`);
				}
			}
		}

		if (message.content === "/help") {
			const helpText = `📖 **pi-discord Help Guide**\n\n` +
				`**General Commands**\n` +
				`• \`/session [label]\` - Close current session and start fresh (label for /resume [label])\n` +
				`• \`/session\` - Show current session info and stats\n` +
				`• \`/stats\` - Show token utilization and changes\n` +
				`• \`/channel\` - Show current channel info (ID, name)\n` +
				`• \`/cwd\` - Show current working directory\n` +
				`• \`/cwd [path]\` - Change session working directory\n` +
				`• \`/queue [prompt]\` - Queue a prompt to run after current task\n` +
				`• \`/resume [id or label]\` - Resume a previously closed session\n` +
				`• \`/clear\` - Reset session and start fresh\n` +
				`• \`/reload\` - Reload extensions, skills, and themes\n` +
				`• \`/exit\` - Shut down the bot\n` +
				`• \`/stop\` - Stop current agent operation\n` +
				`• \`/compact [instructions]\` - Start a fresh session with a summary of this one (original stays resumable via /resume)\n\n` +
				`**Model & Settings**\n` +
				`• \`/models\` - List available models\n` +
				`• \`/model [provider/id]\` - Change current model\n` +
				`• \`/thinking [level]\` - Set thinking level (e.g., \`/thinking high\`)\n` +
				`• \`/settings\` - Show current agent settings\n` +
				`• \`/hide thinking|tools\` - Hide thinking/tool call blocks in this channel\n` +
				`• \`/show thinking|tools\` - Show thinking/tool call blocks in this channel\n\n` +
				`**Branching & History**\n` +
				`• \`/fork [label]\` - Create a NEW session (new id) with the full history copied in; original stays resumable via /resume\n` +
				`• \`/label [name]\` - Label current session for /resume [label]\n` +
				`• \`/labels\` - List all closed/labeled sessions\n` +
				`• \`/sessions\` - List resumable sessions with a preview of each\n` +
				`• \`/merge [name]\` - Merge branch from label or reply\n` +
				`• \`/summary [name]\` - Summarize changes from a branch\n\n` +
				`**Bash Integration**\n` +
				`• \`!command\` - Execute bash command (added to context)\n` +
				`• \`!!command\` - Execute bash command (hidden from context)`;
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, helpText);
			return;
		}

		if (message.content === "/channel") {
			const channelInfo = `📌 **Channel Info**\n` +
				`**ID:** \`${channelId}\`\n` +
				`**Name:** ${channel.type === ChannelType.DM ? 'DM' : `\`${(channel as TextChannel).name}\``}\n` +
				`**Type:** ${ChannelType[channel.type]}\n` +
				`**Session tracked:** ✅ (by channelId, survives renames)`;
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, channelInfo);
			return;
		}

		if (message.content === "/queue" || message.content.startsWith("/queue ")) {
			const prompt = message.content.slice("/queue ".length).trim();
			if (!prompt) {
				const queue = promptQueue.get(channelId) || [];
				if (queue.length === 0) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "📭 Queue is empty");
				} else {
					const queueText = queue.map((p, i) => `${i + 1}. ${p.length > 80 ? p.slice(0, 80) + '...' : p}`).join('\n');
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `📋 **Queued prompts** (${queue.length}):\n${queueText}`);
				}
				return;
			}

			// Add to queue
			if (!promptQueue.has(channelId)) {
				promptQueue.set(channelId, []);
			}
			promptQueue.get(channelId)!.push(prompt);
			const position = promptQueue.get(channelId)!.length;
			savePromptQueue();
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `📥 Prompt queued (#${position}): ${prompt.length > 100 ? prompt.slice(0, 100) + '...' : prompt}`);
			// No turn means no agent_end to drain this prompt. Start it here when
			// the channel is idle; an active turn keeps its existing drain.
			await dispatchQueuedPromptIfIdle(
				channelId,
				channel as DMChannel | TextChannel | NewsChannel,
				discordSession
			);
			return;
		}

		if (message.content === "/stop") {
			applyTypingEvent(channelId, { type: "turn_end" });
			return;
		}

		// Handle bash commands (!command or !!command)
		if (message.content.startsWith("!")) {
			const isExcluded = message.content.startsWith("!!");
			const command = isExcluded 
				? message.content.slice(2).trim()
				: message.content.slice(1).trim();

			if (!command) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Usage: `!command` or `!!command`");
				return;
			}

			log(`[${channelId}] Executing bash command: ${command}`);
			applyTypingEvent(channelId, { type: "turn_start" });

			try {
				const output: string[] = [];
				await session.executeBash(command, (chunk) => {
					output.push(chunk);
				}, { excludeFromContext: isExcluded });

				const fullOutput = output.join("");
				if (fullOutput) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `📄 Output:\n\`\`\`\n${escapeForCodeBlock(fullOutput)}\n\`\`\``);
				} else {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "✅ Command executed (no output)");
				}
			} catch (error) {
				console.error(`[${channelId}] Bash error:`, error);
				// Truncate error message to avoid exceeding Discord's limit
				const errorStr = String(error);
				const truncatedError = errorStr.length > 1800 ? errorStr.substring(0, 1800) + "... (truncated)" : errorStr;
				const errorMessage = `❌ Bash error: ${truncatedError}`;
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, errorMessage);
			} finally {
				// Bash execution doesn't emit agent events — end the turn explicitly.
				applyTypingEvent(channelId, { type: "turn_end" });
			}
			return;
		}

		// Handle /cwd command
		if (message.content === "/cwd" || message.content.startsWith("/cwd ")) {
			if (message.content === "/cwd") {
				const cwd = session.sessionManager.getCwd();
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `📂 Current working directory:\n\`${cwd}\``);
			} else {
				const newCwd = message.content.slice("/cwd ".length).trim();
				if (!newCwd) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ Usage: `/cwd [path]`");
				} else {
					try {
						const expandedPath = await sessionStore.changeCwd(channelId, newCwd);
						// changeCwd recreates the session — rebind scheduled jobs to the
						// recreated session's UUID (it can drift if the file is gone).
						rebindChannelJobsToLiveSession(channelId);
						await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `✅ Changed working directory to:\n\`${expandedPath}\``);

						// changeCwd recreates the session with the new cwd — clear the
						// subscription/tracking state so the recreated session gets
						// subscribed on the next message.
						subscribedSessions.delete(channelId);
						sessionSubscriptions.delete(channelId);
						sessionMessageIndex.delete(channelId);
						discordMessageToSession.delete(channelId);
					} catch (error) {
						console.error(`[${channelId}] /cwd error:`, error);
						await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Error changing directory: ${error}`);
					}
				}
			}
			return;
		}

		if (message.content === "/stats") {
			const statsResult = generateTokenStatsMessage(channelId, session, previousTokens);
			if (statsResult) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, statsResult.message);
			} else {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "❌ No token stats available for this session.");
			}
			return;
		}

		// /exit is handled at the top of handleMessage, before the session is
		// touched, so a wedged turn can never swallow it.

		// Handle /session command
		// /session - Close current session and start fresh (no label)
		// /session [label] - Close current session and start fresh with a label
		if (message.content === "/session" || message.content.startsWith("/session ")) {
			const label = message.content.slice("/session".length).trim();

			try {
				// Capture old session stats BEFORE closing (session is disposed after)
				const oldStats = session.getSessionStats();
				const oldStatsResult = generateTokenStatsMessage(channelId, session, previousTokens);
				const oldSessionId = oldStats.sessionId;

				await sessionStore.closeAndNewSession(channelId, label || undefined);

				// Create the new session, then rebind scheduled jobs to its UUID.
				// The old dispose/recreate "restart dance" was unreliable: a brand-
				// new session doesn't flush its file until the first message, so
				// every getOrCreate minted a NEW random UUID and the job ended up
				// bound to a ghost session — silently skipped by both the extension
				// and the keeper. We bind once to whatever UUID is actually live;
				// the session keeper re-checks and self-heals every 60s anyway and
				// catches up any missed runs.
				// CRITICAL: We DO NOT delete job.session first — doing so would make
				// the job fire in ALL channels (isLoadedFor returns true for undefined).
				await sessionStore.getOrCreate(channelId);
				rebindChannelJobsToLiveSession(channelId);

				// If a label was provided, label the new active session too
				if (label) {
					sessionLabels.set(channelId, label);
				}

				// Clear branch metadata for new session
				const meta = loadBranchMetadata(sessionDir, channelId);
				meta.discordMsgToPiEntryId.clear();
				meta.discordMsgParent.clear();
				meta.mainBranchTip = null;
				meta.labelCounter = 0;
				meta.labels.clear();
				saveBranchMetadata(sessionDir, channelId, meta);

				// Remove this channel from subscribed sessions so the new session gets subscribed
				subscribedSessions.delete(channelId);
				sessionSubscriptions.delete(channelId);
				sessionMessageIndex.delete(channelId);
				discordMessageToSession.delete(channelId);

				// Build message: stats first, then resume hint, then new session confirmation
				const resumeArg = label || oldSessionId;
				const resumeHint = `Use \`/resume ${resumeArg}\` to resume this session.`;

				let msg = '';
				if (oldStatsResult) {
					msg += oldStatsResult.message + '\n\n';
				} else {
					// Fallback basic stats when context usage data is unavailable
					msg += `📊 **Token Utilization**\n`;
					msg += `**In:** ${oldStats.tokens.input.toLocaleString()} tok\n`;
					msg += `**Out:** ${oldStats.tokens.output.toLocaleString()} tok\n`;
					msg += `**Messages:** ${oldStats.totalMessages ?? '?'}\n`;
					msg += `\n`;
				}
				msg += `${resumeHint}\n\n`;
				msg += `✅ New session started.`;

				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, msg);
			} catch (error) {
				console.error(`[${channelId}] /session error:`, error);
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`❌ Error: ${error}`
				);
			}
			return;
		}

		// Handle /fork command
		// /fork - Fork the pi-native way: create a NEW session (fresh UUID) via
		//         SessionManager.createBranchedSession() with the full history
		//         (root → current position, incl. tool calls and labels)
		//         replayed into it, and continue working there. The ORIGINAL
		//         pre-fork session becomes a resumable snapshot.
		// /fork [label] - Same, with a label for the snapshot
		if (message.content === "/fork" || message.content.startsWith("/fork ")) {
			const label = message.content.slice("/fork".length).trim();

			try {
				// Capture old session stats BEFORE forking (the manager is
				// transformed to the new session inside forkSession)
				const oldStats = session.getSessionStats();
				const oldStatsResult = generateTokenStatsMessage(channelId, session, previousTokens);
				const oldSessionId = oldStats.sessionId;

				await sessionStore.forkSession(channelId, label || undefined);

				const newSessionId = session.getSessionStats().sessionId;

				// The same AgentSession now represents the forked session (new
				// UUID) — rebind scheduled jobs to the new UUID.
				rebindChannelJobsToLiveSession(channelId);

				// The forked session replays history with FRESH entry ids, so the
				// old Discord-side branch metadata (labels, reply tree,
				// mainBranchTip) no longer resolves — clear it like /session does.
				// Replies to pre-fork bot messages can't branch across the fork.
				const meta = loadBranchMetadata(sessionDir, channelId);
				meta.discordMsgToPiEntryId.clear();
				meta.discordMsgParent.clear();
				meta.mainBranchTip = null;
				meta.labelCounter = 0;
				meta.labels.clear();
				saveBranchMetadata(sessionDir, channelId, meta);

				// Message-index tracking is invalidated by the replayed history —
				// rebuild it fresh on the next messages. The session subscription
				// is intentionally KEPT: the same AgentSession keeps streaming.
				sessionMessageIndex.delete(channelId);
				discordMessageToSession.delete(channelId);

				// Build message: stats first, then resume hint, then fork confirmation
				const resumeArg = label || oldSessionId;
				const resumeHint = `Use \`/resume ${resumeArg}\` to return to the pre-fork session.`;

				let msg = '';
				if (oldStatsResult) {
					msg += oldStatsResult.message + '\n\n';
				} else {
					// Fallback basic stats when context usage data is unavailable
					msg += `📊 **Token Utilization**\n`;
					msg += `**In:** ${oldStats.tokens.input.toLocaleString()} tok\n`;
					msg += `**Out:** ${oldStats.tokens.output.toLocaleString()} tok\n`;
					msg += `**Messages:** ${oldStats.totalMessages ?? '?'}\n`;
					msg += `\n`;
				}
				msg += `${resumeHint}\n\n`;
				msg += `🌿 Forked — new session \`${newSessionId}\` created with the full history copied in.`;

				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, msg);
			} catch (error) {
				console.error(`[${channelId}] /fork error:`, error);
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`❌ Error: ${error}`
				);
			}
			return;
		}

		// Handle /sessions command - list all resumable sessions with previews
		if (message.content === "/sessions") {
			await handleSessions(channel);
			return;
		}

		// Handle /resume command - resume a previously closed session
		if (message.content === "/resume" || message.content.startsWith("/resume ")) {
			const arg = message.content.slice("/resume".length).trim();

			if (!arg) {
				// List closed sessions for this channel
				const closed = sessionStore.getClosedSessions(channelId);
				if (closed.length === 0) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
						"📭 No previously closed sessions for this channel. Use `/session` first."
					);
				} else {
					const lines = closed.map(s => {
						const date = new Date(s.closedAt).toLocaleString();
						const lab = s.label ? ` [${s.label}]` : "";
						return `• \`${s.sessionId}\`${lab} — ${s.sessionName} (closed ${date})`;
					});
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
						`**Closed sessions for this channel:**\n${lines.join("\n")}\n\nUse \`/resume <id or label>\` to resume one.`
					);
				}
				return;
			}

			const sessionId = arg;
			try {
				const resumed = await sessionStore.resumeSession(channelId, sessionId);
				if (!resumed) {
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
						`❌ Session \`${sessionId}\` not found in closed sessions. Use \`/resume\` to list available sessions.`
					);
					return;
				}

				// Load the restored session and rebind scheduled jobs to its UUID.
				// (The restored file exists on disk, so its UUID is stable here;
				// the session keeper also self-heals and catches up missed runs.)
				// CRITICAL: We do NOT delete job.session first — doing so would make
				// the job fire in ALL channels (isLoadedFor returns true for undefined).
				await sessionStore.getOrCreate(channelId);
				rebindChannelJobsToLiveSession(channelId);

				// Clear tracking state for the resumed session
				subscribedSessions.delete(channelId);
				sessionSubscriptions.delete(channelId);
				sessionMessageIndex.delete(channelId);
				discordMessageToSession.delete(channelId);

				// Clear branch metadata for the resumed session (starts fresh tracking)
				const meta = loadBranchMetadata(sessionDir, channelId);
				meta.discordMsgToPiEntryId.clear();
				meta.discordMsgParent.clear();
				meta.mainBranchTip = null;
				meta.labelCounter = 0;
				meta.labels.clear();
				saveBranchMetadata(sessionDir, channelId, meta);

				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`✅ Resumed session \`${sessionId}\``
				);
			} catch (error) {
				console.error(`[${channelId}] /resume error:`, error);
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`❌ Error resuming session: ${error}`
				);
			}
			return;
		}

		// Handle /clear command - start a new session (no confirmation)
		if (message.content === "/clear") {
			log(`[${channelId}] Starting new session`);
			sessionStore.reset(channelId);
			// reset() mints a fresh session UUID in place — rebind scheduled jobs to
			// it or every job stays orphaned (silently skipped) until restart.
			rebindChannelJobsToLiveSession(channelId);
			metadata.discordMsgToPiEntryId.clear()
			metadata.discordMsgParent.clear()
			metadata.mainBranchTip = null;
			metadata.labelCounter = 0;
			metadata.labels.clear();
			promptQueue.delete(channelId); // Clear queued prompts
			savePromptQueue();
			saveBranchMetadata(sessionDir, channelId, metadata);
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "✅ Started new session. What would you like to work on?");
			return;
		}

		// Handle /reload command - reload extensions/skills/themes
		if (message.content === "/reload") {
			log(`[${channelId}] Reloading extensions`);
			try {
				await session.reload();
				// Re-apply settings overrides after reload as it wipes in-memory settings
				const discordSession = sessionStore.get(channelId);
				if (discordSession) {
					discordSession.applySessionSettingsOverrides();
					// /reload rebuilds the base system prompt, but the
					// before_agent_start memory hook is part of the reloaded
					// extension set — no re-application needed.
				}
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "✅ Extensions, skills, and themes reloaded.");
			} catch (error) {
				console.error(`[${channelId}] /reload error:`, error);
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `❌ Reload failed: ${error}`);
			}
			return;
		}

		if (message.content === "/models") {
			const available = (await session.modelRuntime.getAvailable()).map(({provider,id}) =>`${provider}/${id}`);
			const availableJson = escapeForCodeBlock(JSON.stringify(available, null, 2));
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `🤖 Models:\n\`\`\`json\n${availableJson}\n\`\`\``);
			return;
		}

		if (message.content === "/settings") {
			const settings = (session.settingsManager)
			const settingsJSON = escapeForCodeBlock(JSON.stringify(settings, null, 2));
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `⚙️ Settings:\n\`\`\`json\n${settingsJSON}\n\`\`\``);
			return;
		}

		// Handle /hide and /show — per-channel output visibility for thinking/tool blocks
		if (message.content === "/hide" || message.content.startsWith("/hide ") ||
			message.content === "/show" || message.content.startsWith("/show ")) {
			const isHide = message.content.startsWith("/hide");
			const target = message.content.slice(isHide ? "/hide".length : "/show".length).trim().toLowerCase();
			const settings = getChannelOutputSettings(channelId);

			const targets: Record<string, keyof ChannelOutputSettings> = {
				thinking: "hideThinking",
				tools: "hideTools",
				thinkingmode: "hideThinkingMode",
			};

			// No target — show current state
			if (!target) {
				const state =
					`👁 **Output visibility in this channel**\n` +
					`• 💭 Thinking: ${settings.hideThinking ? "🔴 hidden" : "🟢 shown"}\n` +
					`• 🔧 Tools: ${settings.hideTools ? "🔴 hidden" : "🟢 shown"}\n` +
					`• 🧠 Thinking-mode notifications: ${settings.hideThinkingMode ? "🔴 hidden" : "🟢 shown"}\n\n` +
					`Use \`/hide thinking|tools|thinkingmode\` or \`/show thinking|tools|thinkingmode\` to change.`;
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, state);
				return;
			}

			const key = targets[target];
			if (!key) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`❌ Unknown target \`${target}\`. Use \`thinking\`, \`tools\`, or \`thinkingmode\`.`);
				return;
			}

			settings[key] = isHide;
			saveChannelOutputSettings();
			const label =
				target === "thinking" ? "💭 thinking blocks"
				: target === "thinkingmode" ? "🧠 thinking-mode notifications"
				: "🔧 tool call blocks";
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
				`✅ ${isHide ? "Hidden" : "Showing"} ${label} in this channel.`);
			return;
		}

		if (message.content.startsWith("/thinking ")) {
			const thinking = message.content.replace('/thinking ', '')
			try {
				console.log('setting thinking ' + thinking)
				session.setThinkingLevel(thinking)
				// Keep the manual /thinking command and the model-controlled
				// `thinkingmode` tool in sync by persisting the choice per-channel.
				saveChannelThinkingMode(sessionDir, channelId, session.thinkingLevel)
				const available = session.getAvailableThinkingLevels()
				await sendToDiscord(channel as TextChannel, `🧠 Thinking level: ${session.thinkingLevel}. Available levels: ${available.join(', ')}`)
			} catch (error) {
				console.error(`[${channelId}] Error setting thinking mode "${thinking}":`, error);
				await (channel as DMChannel | TextChannel | NewsChannel).send(
					`❌ Sorry, I encountered an error while setting thinking level "${thinking}".\n\`\`\`json\n${error}\`\`\``
				);
			}
			return;
		}

		if (message.content == "/thinking") {
			const available = session.getAvailableThinkingLevels()
			await sendToDiscord(channel as TextChannel, `🧠 Thinking level: ${session.thinkingLevel}. Available levels: ${available.join(', ')}`)
			return;
		}

		// /thinkingmode on|off — enable/disable the model's ability to change its
		// own thinking level via the `thinkingmode` tool. The enabled state is
		// persisted per channel and reflected in the tool's description + output.
		if (message.content === "/thinkingmode" || message.content.startsWith("/thinkingmode ")) {
			const arg = message.content.replace("/thinkingmode", "").trim().toLowerCase();
			const enabled = isThinkingModeEnabled(sessionDir, channelId);
			const current = session.thinkingLevel || loadChannelThinkingMode(sessionDir, channelId) || DEFAULT_THINKING_MODE;

			if (arg === "") {
				// No argument — report current state.
				await sendToDiscord(channel as TextChannel,
					enabled
						? `🧠 The model **may** change its own thinking level (thinkingmode tool enabled). Current level: ${current}. Use \`/thinkingmode off\` to disable.`
						: `🧠 The model may **NOT** change its own thinking level (thinkingmode tool disabled). Current level: ${current}. Use \`/thinkingmode on\` to enable.`);
				return;
			}

			if (arg === "on" || arg === "off") {
				const newState = arg === "on";
				setThinkingModeEnabled(sessionDir, channelId, newState);
				await sendToDiscord(channel as TextChannel,
					newState
						? `✅ The model may **now** change its own thinking level (thinkingmode tool enabled). Current level: ${current}.`
						: `🛑 The model may **not** change its own thinking level (thinkingmode tool disabled). Current level: ${current}. The tool's description now tells the model it is disabled.`);
				return;
			}

			await sendToDiscord(channel as TextChannel,
				`❌ Unknown argument \`${arg}\`. Use \`/thinkingmode on\` to enable or \`/thinkingmode off\` to disable the model's ability to change its thinking level.`);
			return;
		}

		if (message.content.startsWith("/models ")) {
			const search = message.content.replace("/models ", "").trim();
			const available = await session.modelRuntime.getAvailable();
			const { filterModels } = await import("./model-utils.ts");
			const found = filterModels(available, search).map(({provider,id}) =>`${provider}/${id}`);
			const foundJson = escapeForCodeBlock(JSON.stringify(found, null, 2));
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `🤖 Models:\n\`\`\`json\n${foundJson}\n\`\`\``);
			return;
		}

		if (message.content === "/model") {
			const modelData = escapeForCodeBlock(JSON.stringify(session.model, null, 2));
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `🤖 Model data:\n\`\`\`json\n${modelData}\n\`\`\``);
			return;
		}

		if (message.content.startsWith("/model ")) {
			const search = message.content.replace("/model ", "").trim();
			try {
				const available = await session.modelRuntime.getAvailable();
				const { findModel } = await import("./model-utils.ts");
				const m = findModel(available, search);

				if (!m) {
					throw new Error(`No model matching "${search}" found among available models`);
				}

				await discordSession.setModel(m.provider, m.id);
				sessionStore.updateModel(channelId, `${m.provider}/${m.id}`);
				const modelData = escapeForCodeBlock(JSON.stringify(session.model, null, 2));
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, `🤖 Changed to ${m.provider}/${m.id}:\n\`\`\`json\n${modelData}\n\`\`\``);
			} catch (error) {
				console.error(`[${channelId}] Error setting model from "${search}":`, error);
				try {
					await (channel as DMChannel | TextChannel | NewsChannel).send(
						`❌ Sorry, I encountered an error while setting your model "${search}".\n\`\`\`json\n${error}\`\`\``
					);
				} catch {
					// Channel might be unavailable
				}
			}
			return;
		}

		// Handle branch commands
		// Session label: /label shows current, /label [name] sets it
		if (message.content === "/label") {
			const currentLabel = sessionLabels.get(channelId);
			if (currentLabel) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`🏷 Session label: \`${currentLabel}\` (use \`/resume ${currentLabel}\` to return later)`
				);
			} else {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					"🏷 No session label set. Use `/label <name>` to set one, then `/session` to close and label it."
				);
			}
			return;
		}

		if (message.content.startsWith("/label ")) {
			const labelName = message.content.slice("/label ".length).trim();
			sessionLabels.set(channelId, labelName);
			await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
				`🏷 Session labeled \`${labelName}\`. Use \`/session\` to close and save, then \`/resume ${labelName}\` to return.`
			);
			return;
		}

		if (message.content === "/labels") {
			await handleLabels(channel);
			return;
		}

		if (message.content === "/merge") {
			await handleMerge(channel, message);
			return;
		}

		if (message.content.startsWith("/merge ")) {
			const labelName = message.content.slice("/merge ".length).trim();
			await handleMerge(channel, message, labelName);
			return;
		}

		if (message.content === "/summary") {
			await handleSummary(channel, message);
			return;
		}

		if (message.content.startsWith("/summary ")) {
			const labelName = message.content.slice("/summary ".length).trim();
			await handleSummary(channel, message, labelName);
			return;
		}

		// Handle /compact command
		// /compact - Start a FRESH session seeded with a summary of the current
		// one. The original session is left unchanged on disk and stays
		// resumable via /resume <session id>.
		// /compact [instructions] - Add custom focus for the summary
		if (message.content === "/compact" || message.content.startsWith("/compact ")) {
			const instructions = message.content.slice("/compact".length).trim();
			if (session.isCompacting) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel, "📦 Already compacting, please wait...");
				return;
			}
			try {
				// Typing during the (potentially slow) summarization LLM call: this is
				// main-agent work, not delegation.
				applyTypingEvent(channelId, { type: "generating" });

				// 1) Stop anything still running (the agent may be mid-turn since
				//    /compact is a non-interrupting command).
				await discordSession.abortModelActivities();

				// 2) Generate the summary WITHOUT mutating the current session:
				//    the original must stay byte-for-byte intact so /resume can
				//    restore it. prepareBranchEntries skips tool results, so the
				//    summarization input is much smaller than the real context.
				const entries = session.sessionManager.getBranch();
				const { messages } = prepareBranchEntries(entries);
				const settings = session.settingsManager.getCompactionSettings();
				const currentModel = session.model;
				if (!currentModel) throw new Error("No model is selected for this session");
				const authResult = await session.modelRuntime.getAuth(currentModel);
				if (!authResult) throw new Error(`Failed to resolve auth for provider ${currentModel.provider}`);
				const apiKey = authResult.auth.apiKey;
				if (!apiKey) throw new Error(`No API key found for provider ${currentModel.provider}`);
				const headers = authResult.auth.headers
					? Object.fromEntries(Object.entries(authResult.auth.headers).filter((entry): entry is [string, string] => entry[1] !== null))
					: undefined;
				const requestModel = authResult.auth.baseUrl ? { ...currentModel, baseUrl: authResult.auth.baseUrl } : currentModel;
				const summary = await generateSummary(
					messages,
					requestModel,
					settings.reserveTokens,
					apiKey,
					headers,
					undefined, // signal
					instructions || undefined,
					undefined, // previousSummary
					session.thinkingLevel
				);

				// 3) Capture old session stats, then close it — it's preserved on
				//    disk (timestamped backup) and listed for /resume. `remember`
				//    memory is channel-scoped (channel-memory-<channelId>.json),
				//    so it survives the close/recreate automatically — nothing to
				//    carry over here.
				const oldStats = session.getSessionStats();
				const oldSessionId = oldStats.sessionId;
				await sessionStore.closeAndNewSession(channelId);

				// 4) Create the new session and rebind scheduled jobs to its UUID.
				//    (Same reasoning as /session: the old dispose/recreate dance
				//    minted fresh random UUIDs because unflushed sessions don't
				//    write their file; the keeper self-heals + catches up anyway.)
				await sessionStore.getOrCreate(channelId);
				rebindChannelJobsToLiveSession(channelId);

				// 5) Seed the new session with ONLY the compacted context — silent
				//    injection (no agent turn), so the summary is the opening context.
				const compactedSession = sessionStore.get(channelId)!.session;
				// (Channel-scoped remember memory is picked up automatically by the
				// before_agent_start hook on the first turn — no UUID carry needed.)
				compactedSession.sessionManager.appendMessage({
					role: "user",
					content: `[Previous conversation summary — the full history was closed and can be restored with /resume ${oldSessionId}]\n\n${summary}`,
					timestamp: Date.now(),
				});
				// Force-persist the seeded session to disk. The pi SDK's
				// SessionManager._persist() defers ALL file writes until an
				// assistant message exists in the session (see its hasAssistant
				// guard). Without this, a fresh compacted session containing only
				// the seeded summary (a user message) is never written to disk —
				// if the bot restarts before the first real assistant response,
				// the whole compacted context is silently lost and the channel
				// comes back as an empty session (observed 2026-08-14 in the
				// forth channel: /compact 22:48 → bot restart 09:32 → fresh
				// empty session 09:58). Appending this minimal assistant marker
				// triggers the flush so the summary survives restarts.
				compactedSession.sessionManager.appendMessage({
					role: "assistant",
					// A real AssistantMessage also carries the model identity; SDK session
					// readers (stats, resume, compaction checks) expect these fields.
					api: currentModel.api,
					provider: currentModel.provider,
					model: currentModel.id,
					// Content must be an ARRAY (not a string): getSessionStats() and
					// other SDK paths call content.filter() on assistant messages.
					content: [{ type: "text", text: `[Session compacted, previous conversation summarized above. The full history is available in session ${oldSessionId}]` }],
					timestamp: Date.now(),
					// The marker is a real assistant message in the session, so the
					// SDK's next-prompt compaction check (_checkCompaction) reads its
					// usage/stopReason, and getSessionStats() reads usage.cost.total.
					// Without these, the next user message crashes ("TypeError:
					// undefined is not an object (evaluating 'usage.totalTokens')") or
					// /resume crashes ("assistantMsg.content.filter is not a
					// function"). Zeroed usage keeps shouldCompact() at 0 → no
					// false threshold compaction.
					stopReason: "stop",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				});
				const ctx = compactedSession.sessionManager.buildSessionContext();
				compactedSession.agent.state.messages = ctx.messages;

				// 6) Reset Discord-side tracking for the new session (like /session)
				subscribedSessions.delete(channelId);
				sessionSubscriptions.delete(channelId);
				sessionMessageIndex.delete(channelId);
				discordMessageToSession.delete(channelId);
				const meta = loadBranchMetadata(sessionDir, channelId);
				meta.discordMsgToPiEntryId.clear();
				meta.discordMsgParent.clear();
				meta.mainBranchTip = null;
				meta.labelCounter = 0;
				meta.labels.clear();
				saveBranchMetadata(sessionDir, channelId, meta);

				// 7) Confirm — no need to dump the summary into Discord; the new
				//    session has it in context and /resume restores the full history.
				const totalTokens = oldStats.tokens.input + oldStats.tokens.output;
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`✅ **Session compacted** — started a fresh session seeded with a summary of the previous one (~${totalTokens.toLocaleString()} tokens of history → summary).\n\nUse \`/resume ${oldSessionId}\` to go back to the original session.`);
			} catch (error) {
				console.error(`[${channelId}] /compact error:`, error);
				applyTypingEvent(channelId, { type: "turn_end" });
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					`❌ Compaction failed:\n${escapeForCodeBlock(String(error))}`);
			}
			return;
		}
		
		// Branching mutates the shared session tree, so it happens only once this
		// channel's delivery slot is held and the message is actually being sent.
		const branchAndSync = (entryId: string) => {
			try {
				session.sessionManager.branch(entryId);
				const ctx = session.sessionManager.buildSessionContext();
				session.agent.state.messages = ctx.messages;
				return true;
			} catch {
				return false;
			}
		};

		const finalContent: any[] = [];
		if (agentContent.length > 0) {
			finalContent.push(...agentContent);
		} else if (message.content) {
			finalContent.push({ type: "text", text: message.content });
		} else {
			finalContent.push({ type: "text", text: " " });
		}

		log(`[${channelId}] Sending content to agent. Type: array (length ${finalContent.length})`);
		finalContent.forEach((part, i) => {
			if (part.type === "image") {
				log(`[${channelId}] Part ${i} (image) data snippet: ${part.data?.slice(0, 50)}...`);
			}
		});

		const parkForReplay = (reason: string): boolean => {
			const parked = parkUserMessage(channelId, message, reason);
			if (!parked) {
				log(`[${channelId}] Message ${message.id} has no text (attachments only) and cannot be parked for replay`);
			}
			return parked;
		};

		const deliver = async (): Promise<void> => {
			// The watchdog may have rebuilt the session while this channel waited
			// for its slot; prompting the disposed object would silently vanish.
			const storedSession = sessionStore.get(channelId);
			if (storedSession) {
				discordSession = storedSession;
				session = storedSession.session;
			}

			// Admission first: a message that will be parked must not branch the
			// tree at all. That stale branch is what made later prompts lose the
			// messages sent while an old turn was still draining.
			if (discordSession.isModelActive()) {
				parkForReplay("run-still-active");
				log(`[${channelId}] Message ${message.id} parked for replay - not queued in the session`);
				applyTypingEvent(channelId, { type: "turn_end" });
				return;
			}

			const activeMetadata = loadBranchMetadata(sessionDir, channelId);
			if (message.reference) {
				const parentMsgId = message.reference.messageId;
				const parentPiEntryId = activeMetadata.discordMsgToPiEntryId.get(parentMsgId);
				if (parentPiEntryId && branchAndSync(parentPiEntryId)) {
					log(`[${channelId}] Branched to parent entry ${parentPiEntryId}`);
				} else {
					log(`[${channelId}] Warning: Parent message ${parentMsgId} not tracked in session`);
					await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
						`⚠️ Parent message not found in session history, continuing in main branch`);
				}
			} else {
				const mainTip = activeMetadata.mainBranchTip;
				if (mainTip && branchAndSync(mainTip)) {
					log(`[${channelId}] Branched to main branch tip ${mainTip}`);
				} else if (mainTip) {
					const leafId = session.sessionManager.getLeafId();
					if (leafId && branchAndSync(leafId)) {
						log(`[${channelId}] mainBranchTip stale, branched to latest leaf ${leafId}`);
					} else {
						log(`[${channelId}] Tree is empty, creating new root`);
					}
				} else {
					log(`[${channelId}] Tree is empty, creating new root`);
				}
			}

			// Attribution is per Discord message id, set only for the message whose
			// slot is active. Replay sets its own id before its send.
			const subscription = sessionSubscriptions.get(channelId);
			subscription?.setPendingDiscordMessageId(message.id, !!message.reference);
			applyTypingEvent(channelId, { type: "turn_start" });

			// The session this turn belongs to. Recovery replaces it, and a turn that is
			// still draining must then stop writing branch metadata: it would be writing
			// about the disposed transcript, from a leaf id that no longer means anything.
			const owningSession = session;
			const leafBefore = session.sessionManager.getLeafId();
			let delivered = false;
			let recorded = false;
			// `userEntryId` is passed whenever it is known. Leaning on the inference below
			// at delivery time would pick the user entry's *parent*: at `message_end` the
			// user entry is still the leaf, so "the parent of the leaf" is the pre-turn tip.
			const record = (userEntryId?: string): void => {
				if (recorded) return;
				if (sessionStore.get(channelId)?.session !== owningSession) {
					log(`[${channelId}] Skipping branch metadata for ${message.id}: session was replaced`);
					return;
				}
				recorded = true;
				recordDeliveredMessage({
					sessionDir,
					channelId,
					sessionManager: owningSession.sessionManager,
					leafBefore,
					discordMessageId: message.id,
					isReply: !!message.reference,
					...(userEntryId ? { userEntryId } : {}),
				});
			};
			// Delivery is observable long before the settle: `message_end` appends the
			// user entry and the SDK's `sendUserMessage()` returns only after
			// `agent_end`, which a detached subagent run can hold open indefinitely.
			// Recording here keeps the turn attributable (and its tip advancing) even
			// when the settle never comes.
			subscription?.onUserMessageDelivered(message.id, (userEntryId) => {
				delivered = true;
				record(userEntryId);
			});
			try {
				await session.sendUserMessage(finalContent);
				delivered = true;
				record();
			} catch (error) {
				console.error(`[${channelId}] Error sending message:`, error);
				applyTypingEvent(channelId, { type: "turn_end" });
				const undeliveredText = (message.content ?? "").trim();
				if (!delivered && undeliveredText) {
					pendingMessages.add({
						channelId,
						discordMessageId: message.id,
						authorId: message.author?.id,
						authorName: message.author?.username,
						content: message.content ?? "",
						isReply: !!message.reference,
						queuedAt: Date.now(),
						parentDiscordMessageId: message.reference?.messageId,
						reason: "send-failed",
					});
				}
				try {
					await (channel as DMChannel | TextChannel | NewsChannel).send(
						!delivered && undeliveredText
							? "⏳ The previous turn is still winding down, so I queued your message — it will be delivered automatically."
							: "❌ Sorry, I encountered an error processing your message."
					);
				} catch {
					// Channel might be unavailable
				}
			}
		};

		// Bound the wait: a wedged run must not block this prompt forever. When
		// the slot cannot be acquired in time the durable store owns delivery.
		//
		// The holder is bounded too, and for the same reason one layer down: the slot
		// stays held until `deliver()` settles, and `deliver()` waits on a send that
		// returns after `agent_end` - which a detached subagent run can hold open for
		// longer than the turn deserves. Releasing the slot early is safe: a prompt
		// arriving while that run is still active is parked by the admission check
		// at the top of deliver(), not by the gate.
		const outcome = await channelDeliveryGate.tryRun(channelId, abortWaitTimeoutMs, async () => {
			// Bounded hold: the run itself is left to the watchdog, which owns abort
			// and recovery for a turn that will not settle. Parking nothing here is
			// deliberate - the message may already have reached the session, and the
			// released slot is what lets the replay sweep reach the *next* message.
			await boundUserTurnDelivery(deliver, {
				channelId,
				messageId: message.id,
				timeoutMs: userTurnDeliveryTimeoutMs,
			});
		});
		if (!outcome.acquired) {
			const parked = parkForReplay("delivery-gate-busy");
			log(`[${channelId}] Delivery slot busy; message ${message.id} ${parked ? "parked for replay" : "could not be parked"}`);
			applyTypingEvent(channelId, { type: "turn_end" });
			if (!parked) {
				await sendToDiscord(channel as DMChannel | TextChannel | NewsChannel,
					"⏳ The previous turn is still winding down — please resend your message.").catch(() => {});
			}
		}
	}

	// =========================================================================
	// Graceful Shutdown
	// =========================================================================
	async function shutdown() {
		log("Shutting down...");

		// The marker is a claim about a live process; a dead process must not leave
		// one behind or the next deploy waits on a bot that is already gone.
		leaveDrain("shutdown");

		// Flush anything that only lives in memory. Parked user messages are
		// already on disk (persisted before they reached the SDK); the /queue
		// prompt list is only written on mutation, so flush it here to be safe.
		const parkedCount = pendingMessages.size();
		savePromptQueue();
		if (parkedCount > 0) {
			log(`${parkedCount} parked user message(s) stay on disk and will be replayed on startup`);
		}

		// Dispose typing manager (stops all typing indicators) and drop the
		// per-channel typing state so a restart cannot resume a stale one.
		for (const typingChannelId of [...typingStates.keys()]) {
			resetTypingState(typingChannelId);
		}
		typingManager.dispose();

		// Dispose all sessions (saves index)
		sessionStore.disposeAll();

		// Flush queued output before the socket dies, so a reply already accepted
		// for sending is not lost mid-restart. Bounded: a stuck send must not block
		// shutdown past the unit's TimeoutStopSec.
		await sendQueue.releaseAll(10_000);

		// Destroy Discord client
		discordClient?.destroy();

		console.log("[discord] Shutdown complete");
		process.exit(0);
	}

	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);

	// Deploy signals. SIGUSR1 is raised by scripts/deploy.sh before it waits for
	// idleness, SIGUSR2 lowers it again when the deploy aborts before the restart.
	// Both have a *terminating* default action in POSIX, so they are handled here
	// unconditionally: a handler is what makes them safe, not the drain logic.
	process.on("SIGUSR1", () => enterDrain("SIGUSR1"));
	process.on("SIGUSR2", () => leaveDrain("SIGUSR2"));

	// Restore persisted prompt queues from disk
	loadPromptQueue();

	// Restore per-channel output visibility settings (/hide, /show) from disk
	loadChannelOutputSettings();

	// Restore sessions for channels with scheduled prompts
	restoreScheduledSessions();

	// Keep sessions alive for enabled cron jobs (pi-schedule-prompt only fires
	// while a session is open) and catch up runs missed while the bot was down.
	startSessionKeeper({ subscribedSessions, sessionSubscriptions, recoveringChannels });

	// Pre-create sessions for channels with queued prompts so they survive restarts
	for (const chId of promptQueue.keys()) {
		console.log(`[discord] Pre-creating session for channel ${chId} (${promptQueue.get(chId)?.length || 0} queued prompts)`);
		sessionStore.getOrCreate(chId).catch((err) => {
			console.error(`[discord] Failed to pre-create session for ${chId}:`, err);
		});
	}

	// Re-deliver user messages that were parked behind background subagent work
	// when the process last stopped. They were persisted for exactly this case.
	log(
		`Parked-message store armed: ${pendingMessages.size()} message(s) on disk, ` +
			`orphaned background work released after ${STALE_ASYNC_WORK_TIMEOUT_MS / 60_000} min`
	);
	const restartParkedChannels = [...new Set(pendingMessages.all().map((entry) => entry.channelId))];
	for (const chId of restartParkedChannels) {
		const count = pendingMessages.forChannel(chId).length;
		console.log(`[discord] Replaying ${count} parked message(s) for channel ${chId} after restart`);
		try {
			await sessionStore.getOrCreate(chId);
			await replayPendingMessages(chId);
		} catch (err) {
			console.error(`[discord] Replay after restart failed for ${chId} (stays parked):`, err);
		}
	}

	// One catch-up pass for background completions that were written to a transcript
	// but never announced: a restart while a workflow was still running is how that
	// happens, and without this the channel stays silent until a human prompts it.
	//
	// Bounded like the sweep's own pass: startup must reach the message loop even
	// when a wake cannot settle.
	try {
		await withTimeout(
			runOrphanCompletionSweep(),
			SWEEP_ORPHAN_PASS_TIMEOUT_MS,
			"orphan completion sweep at startup"
		);
	} catch (err) {
		console.error("[discord] Orphan completion sweep at startup failed:", err);
	}

	// Self-heal: release orphaned background subagent runs (completion event never
	// arrived), recover channels whose run wedged between agent_end and the SDK's
	// settle path, and replay anything parked. Runs without user input, so a
	// wedged channel recovers on its own instead of silently swallowing every
	// message until the process is restarted.
	async function runSelfHealSweep(): Promise<void> {
		// Drain (deploy in progress): recovery disposes sessions and replay starts
		// runs, so the whole sweep stands down. A wedged channel is exactly what the
		// restart is for, and the next process picks the work up from disk.
		if (drain.isDraining()) {
			log("[drain] skipped self-heal sweep: draining for deploy");
			return;
		}
		const sweepStartedAt = Date.now();
		const releasedChannels = sweepStaleBackgroundWork();
		const candidates = new Set([
			...releasedChannels,
			...subscribedSessions,
			...pendingMessages.all().map((entry) => entry.channelId),
		]);

		// Ordered passes, not one loop: recovery MUST complete for every candidate
		// before any replay starts (see the guard in replayPendingMessages). A
		// session whose run never settles still reports its own followUps as queued,
		// so replaying first would leave the parked messages parked behind a queue
		// nothing can drain. The replay pass also clears a queue left behind by a run
		// that already ended: see clearStaleIdleQueue().
		for (const chId of candidates) {
			const discordSession = sessionStore.get(chId);
			if (!discordSession) {
				stuckRunConfirmations.delete(chId);
				terminalMessageAt.delete(chId);
				continue;
			}

			// Fast path: the turn's final assistant message is on disk and nothing has
			// happened since, so the run is settling and never will. Precise enough to
			// act without the idle threshold or the confirmation streak — the generic
			// watchdog below stays for every other shape of wedge.
			const stall = await evaluatePostCompletionStallForChannel(chId, discordSession);
			if (stall.refusal === null) {
				const terminalAt = terminalMessageAt.get(chId) ?? transcriptTerminalAt(chId, discordSession) ?? Date.now();
				console.warn(
					`[watchdog] ${chId} post-completion stall ${Date.now() - terminalAt}ms after final message - recovering`
				);
				try {
					if (await recoverStuckSession(chId)) await finishRecoveredTurn(chId);
				} catch (err) {
					console.error(`[discord] Post-completion recovery failed for ${chId}:`, err);
				} finally {
					stuckRunConfirmations.delete(chId);
				}
				continue;
			}

			logStallRefusal(chId, stall.refusal);

			// A refusal that never changes is itself evidence. The escalatable gates rest
			// on bookkeeping and clocks our own interrupt can corrupt, so after a few
			// identical sweeps the answer says more about our inputs than about the run.
			// The child probe still applies: a live child is work, never a wedge.
			const refusalStreak = recordStallRefusal(chId, stall.refusal);
			if (shouldEscalateStallRefusal(stall.refusal, refusalStreak)) {
				// Progressing subagent work is real work, whatever the refusal said: a
				// ten-minute drain is legitimate, and the gate that reports it cannot tell
				// "still working" from "never released". Only the run store can, and it
				// already decided here.
				if (subagentWorkLiveness(discordSession).async) {
					continue;
				}
				const escalatedChildPids = await findLiveChildPids();
				if (escalatedChildPids.length > 0) {
					console.warn(
						`[watchdog] ${chId} escalation refused despite ${refusalStreak} x ${stall.refusal}: ` +
							`${escalatedChildPids.length} child process(es) alive (pids ${escalatedChildPids.join(",")})`
					);
					continue;
				}
				const evidenceAt = terminalMessageAt.get(chId) ?? transcriptTerminalAt(chId, discordSession);
				const ageMs = evidenceAt === undefined ? undefined : Date.now() - evidenceAt;
				console.warn(
					`[watchdog] ${chId} escalating after ${refusalStreak} consecutive refusals by ${stall.refusal} ` +
						`(requires ${STALL_ESCALATION_SWEEPS})` +
						(ageMs === undefined ? " - recovering" : `, ${ageMs}ms after final message - recovering`)
				);
				try {
					if (await recoverStuckSession(chId)) await finishRecoveredTurn(chId);
				} catch (err) {
					console.error(`[discord] Escalated recovery failed for ${chId}:`, err);
				} finally {
					stallRefusalStreaks.delete(chId);
					stuckRunConfirmations.delete(chId);
				}
				continue;
			}

			const idleMs = Date.now() - (lastSdkEventAt.get(chId) ?? Date.now());
			const evaluation = evaluateStuckRunForChannel(chId, discordSession);

			// Only a session that looks wedged but is not yet confirmed accrues
			// evidence; every other outcome clears it (a live signal was seen).
			if (!evaluation.candidate) {
				stuckRunConfirmations.delete(chId);
				continue;
			}
			const confirmations = (stuckRunConfirmations.get(chId) ?? 0) + 1;
			stuckRunConfirmations.set(chId, confirmations);

			if (!evaluation.shouldRecover) {
				console.warn(
					`[watchdog] ${chId} idle ${Math.round(idleMs / 1000)}s, recovery refused by ${evaluation.refusedBy} ` +
						`(confirmation ${confirmations}/${REQUIRED_CONFIRMING_SWEEPS})`
				);
				continue;
			}

			// Last resort before the destructive path: a live child process is work
			// (a sync subagent child emits no events for its whole duration), so the
			// gate accounting above being wrong must not cost a healthy turn.
			//
			// Accepted tradeoff: this refuses on ANY child, so a long-lived child
			// started by a tool (dev server, daemon) keeps recovery disabled for that
			// channel until it exits. That is the safe direction - a stale run left in
			// place, never a destroyed turn - and the pids are logged so an operator
			// can see exactly what held it off.
			const childPids = await findLiveChildPids();
			if (childPids.length > 0) {
				console.warn(
					`[watchdog] ${chId} idle ${Math.round(idleMs / 1000)}s, but ${childPids.length} child process(es) are alive ` +
						`(pids ${childPids.join(",")}) - not recovering`
				);
				stuckRunConfirmations.delete(chId);
				continue;
			}

			try {
				await recoverStuckSession(chId);
			} catch (err) {
				console.error(`[discord] Watchdog recovery failed for ${chId}:`, err);
			} finally {
				stuckRunConfirmations.delete(chId);
			}
		}

		// Announce completions that were written to a transcript but never delivered.
		// After the recovery pass (a rebuilt session is idle by then) and before the
		// replay pass, which owns any channel that still has parked messages.
		//
		// Bounded: a wake holds the delivery slot until its turn settles, so awaiting
		// this pass unbounded starved the replay pass - and with it every parked
		// message - for the whole wake budget (13 minutes in production on
		// 2026-12-04). An overrunning pass is logged and left running; the sweep goes
		// on to replay, which is the work the user can observe.
		try {
			await withTimeout(
				runOrphanCompletionSweep(),
				SWEEP_ORPHAN_PASS_TIMEOUT_MS,
				"orphan completion sweep"
			);
		} catch (err) {
			console.warn(
				`[discord] orphan completion sweep did not finish within ${SWEEP_ORPHAN_PASS_TIMEOUT_MS}ms - ` +
					`continuing to the replay pass: ${String(err)}`
			);
		}

		for (const chId of candidates) {
			if (sessionStore.get(chId)?.hasPendingBackgroundWork()) continue; // legitimately draining still			// A channel mid-rebuild is being handled by the recovery pass; replaying
			// against a session that is about to be disposed would post into nowhere.
			if (recoveringChannels.has(chId)) continue;
			// Without a subscription the replayed prompt is answered into the void and
			// the parked copy is dropped after the send, so wait for the next message
			// (or the keeper) to re-subscribe instead of losing it.
			if (!sessionSubscriptions.has(chId)) continue;
			// This pass is also where an idle session's stale queue is cleared: replay
			// asks clearStaleIdleQueue() before its own queue guard, so the two cannot
			// disagree about what is deliverable.
			// Bounded: a replay that hangs must not keep this channel's replay latch
			// set forever (replayPendingMessages clears it in its own finally, but the
			// sweep still needs to reach the next tick).
			withTimeout(
				replayPendingMessages(chId),
				SWEEP_REPLAY_STEP_TIMEOUT_MS,
				`replay for ${chId}`
			).catch((err) => {
				console.error(`[discord] Replay sweep error for ${chId}:`, err);
			});
		}

		// Duration + channel count only when the sweep was slow: a fast sweep is
		// housekeeping, a slow one is the only evidence of which await is stuck.
		const sweepElapsedMs = Date.now() - sweepStartedAt;
		if (sweepElapsedMs > SWEEP_SLOW_LOG_MS) {
			console.warn(
				`[discord] Self-heal sweep took ${sweepElapsedMs}ms for ${candidates.size} channel(s)`
			);
		}
	}

	// A sweep can outlive its own 60s interval (recovery awaits a bounded abort per
	// channel), and two overlapping sweeps would let one channel accrue both of its
	// confirming ticks inside a single idle window.
	//
	// A single boolean was not enough: a sweep whose await never returns kept it
	// set for the process lifetime, so every later tick was skipped and no channel
	// could ever replay again. The guard abandons a sweep that overruns its ceiling
	// and lets the next tick take over the latch; a generation number stops the
	// abandoned sweep from clearing the latch that now belongs to its replacement.
	const sweepGuard = createSweepGuard({ hardCeilingMs: SELF_HEAL_SWEEP_HARD_CEILING_MS });
	setInterval(() => {
		const admission = sweepGuard.admit(Date.now());
		if (admission.kind === "skipped") {
			console.warn(
				`[discord] Self-heal sweep still running from the previous tick - skipping this one ` +
					`(in flight ${Math.round(admission.ageMs / 1000)}s, ceiling ${Math.round(
						SELF_HEAL_SWEEP_HARD_CEILING_MS / 1000
					)}s)`
			);
			return;
		}
		if (admission.kind === "overran") {
			console.warn(
				`[discord] Self-heal sweep overran its ${SELF_HEAL_SWEEP_HARD_CEILING_MS}ms ceiling ` +
					`(generation ${admission.abandonedGeneration} in flight ${Math.round(
						admission.ageMs / 1000
					)}s) - abandoning it and starting a fresh sweep; parked messages must not ` +
					`wait for a dead sweep`
			);
		}
		const generation = admission.generation;
		runSelfHealSweep()
			.catch((err) => {
				console.error("[discord] Self-heal sweep error:", err);
			})
			.finally(() => {
				if (sweepGuard.finish(generation) === "stale") {
					console.warn(
						`[discord] Self-heal sweep generation ${generation} finished after being abandoned - ` +
							`leaving the latch to the current sweep`
					);
				}
			});
	}, 60_000);

	console.log("[discord] Bot is ready and listening for messages!");
}

// ============================================================================
// Run
// ============================================================================

main().catch((error) => {
	console.error("[discord] Fatal error:", error);
	process.exit(1);
});
