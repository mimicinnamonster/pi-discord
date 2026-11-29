import { describe, it, expect, beforeEach } from "vitest";
import {
	findCommonAncestor,
	getMessagesBetween,
	getLastDeepestLeaf,
	getLastRootDeepestLeaf,
	formatMergedMessages,
	isOrphanedBranch,
	getRootEntries,
	areOnSameBranch,
	loadBranchMetadata,
	saveBranchMetadata,
	isAncestorEntry,
	recordDeliveredMessage,
} from "../src/branch-manager.ts";
import { mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { SessionManager, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

// ============================================================================
// Mocks
// ============================================================================

// `SessionManager` is a class, so it cannot be `implements`-ed without
// inheriting its private members. The mock is cast at the assignment site below.
class MockSessionManager {
	private entries = new Map<string, SessionEntry>();
	currentLeafId: string | null = null;

	addEntry(entry: SessionEntry) {
		this.entries.set(entry.id, entry);
		this.currentLeafId = entry.id;
	}

	getLeafId(): string | null {
		return this.currentLeafId;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.entries.get(id);
	}

	getBranch(entryId: string): SessionEntry[] {
		const path: SessionEntry[] = [];
		let current: string | null = entryId;
		while (current) {
			const entry = this.getEntry(current);
			if (!entry) break;
			path.unshift(entry);
			current = entry.parentId;
		}
		return path;
	}

	// Other SessionManager methods not needed for branch-manager
	async createSession() {}
	async getSession() {}
	async deleteSession() {}
	async listSessions() {}
}

// Helper to create a message entry
function createMsg(id: string, parentId: string | null, role: string, content: string): SessionMessageEntry {
	return {
		id,
		parentId,
		type: "message",
		message: {
			role,
			content: role === "assistant" ? [{ type: "text", text: content }] : content,
		},
	} as any;
}

// ============================================================================
// Tests
// ============================================================================

describe("Branch Manager Unit Tests", () => {
	// The mock implements only the subset branch-manager reads. The intersection
	// keeps `addEntry` available while letting tests pass it wherever a full
	// `SessionManager` is expected.
	let sm: SessionManager & MockSessionManager;

	beforeEach(() => {
		sm = new MockSessionManager() as unknown as SessionManager & MockSessionManager;
	});

	describe("findCommonAncestor", () => {
		it("finds the same entry if they are the same", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			expect(findCommonAncestor("1", "1", sm)).toBe("1");
		});

		it("finds the parent as common ancestor", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "2", "user", "how are you"));
			sm.addEntry(createMsg("4", "2", "user", "what time is it"));

			expect(findCommonAncestor("3", "4", sm)).toBe("2");
		});

		it("finds the root as common ancestor for distant branches", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "2", "user", "a"));
			sm.addEntry(createMsg("4", "1", "user", "b"));
			sm.addEntry(createMsg("5", "4", "assistant", "c"));

			expect(findCommonAncestor("3", "5", sm)).toBe("1");
		});
	});

	describe("getMessagesBetween", () => {
		it("returns entries from fork point to leaf", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "2", "user", "a"));
			sm.addEntry(createMsg("4", "3", "assistant", "b"));

			const between = getMessagesBetween("2", "4", sm);
			expect(between.map(e => e.id)).toEqual(["2", "3", "4"]);
		});

		it("returns empty array if fromEntryId is not an ancestor", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "1", "user", "b"));

			const between = getMessagesBetween("2", "3", sm);
			expect(between).toEqual([]);
		});
	});

	describe("Tree Leaf Utilities", () => {
		const node1: any = {
			entry: { id: "1" },
			children: [
				{
					entry: { id: "2" },
					children: [
						{ entry: { id: "3" }, children: [] }
					]
				},
				{
					entry: { id: "4" },
					children: [
						{
							entry: { id: "5" },
							children: [
								{ entry: { id: "6" }, children: [] }
							]
						}
					]
				}
			]
		};

		it("getLastDeepestLeaf finds the last leaf of the last child", () => {
			expect(getLastDeepestLeaf(node1)).toBe("6");
		});

		it("getLastDeepestLeaf returns null for undefined", () => {
			expect(getLastDeepestLeaf(undefined)).toBeNull();
		});

		it("getLastRootDeepestLeaf finds deepest leaf of the last root", () => {
			const tree: any[] = [
				{
					entry: { id: "root1", parentId: null },
					children: [{ entry: { id: "leaf1" }, children: [] }]
				},
				{
					entry: { id: "root2", parentId: null },
					children: [{ entry: { id: "leaf2" }, children: [] }]
				}
			];
			expect(getLastRootDeepestLeaf(tree)).toBe("leaf2");
		});
	});

	describe("formatMergedMessages", () => {
		it("formats user and assistant messages correctly", () => {
			const entries = [
				createMsg("1", null, "user", "Hello there"),
				createMsg("2", "1", "assistant", "Hi! How can I help?"),
			];
			const result = formatMergedMessages(entries);
			expect(result).toBe("[user]: Hello there\n\n[assistant]: Hi! How can I help?");
		});

		it("handles assistant messages with array content", () => {
			const assistantMsg: SessionMessageEntry = {
				id: "2",
				parentId: "1",
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Part 1 " },
						{ type: "text", text: "Part 2" },
						{ type: "image", url: "..." }
					]
				}
			} as any;
			const entries = [
				createMsg("1", null, "user", "Hi"),
				assistantMsg,
			];
			const result = formatMergedMessages(entries);
			expect(result).toBe("[user]: Hi\n\n[assistant]: Part 1 Part 2");
		});

		it("skips non-message entries", () => {
			const entries = [
				createMsg("1", null, "user", "Hi"),
				{ id: "2", parentId: "1", type: "compaction" } as any,
				createMsg("3", "2", "assistant", "Hello"),
			];
			const result = formatMergedMessages(entries);
			expect(result).toBe("[user]: Hi\n\n[assistant]: Hello");
		});
	});

	describe("isOrphanedBranch", () => {
		it("returns false if no parent recorded", () => {
			const meta: any = { discordMsgParent: new Map() };
			expect(isOrphanedBranch("msg1", meta, sm)).toBe(false);
		});

		it("returns true if parent discord msg is not mapped to a pi entry", () => {
			const meta: any = {
				discordMsgParent: new Map([["msg2", "msg1"]]),
				discordMsgToPiEntryId: new Map(),
			};
			expect(isOrphanedBranch("msg2", meta, sm)).toBe(true);
		});

		it("returns false if parent exists in session", () => {
			const meta: any = {
				discordMsgParent: new Map([["msg2", "msg1"]]),
				discordMsgToPiEntryId: new Map([["msg1", "entry1"]]),
			};
			expect(isOrphanedBranch("msg2", meta, sm)).toBe(false);
		});
	});

	describe("areOnSameBranch", () => {
		it("returns true for ancestor and descendant", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "2", "user", "a"));

			expect(areOnSameBranch("1", "3", sm)).toBe(true);
			expect(areOnSameBranch("3", "1", sm)).toBe(true);
		});

		it("returns false for siblings", () => {
			sm.addEntry(createMsg("1", null, "user", "hi"));
			sm.addEntry(createMsg("2", "1", "assistant", "hello"));
			sm.addEntry(createMsg("3", "1", "user", "b"));

			expect(areOnSameBranch("2", "3", sm)).toBe(false);
		});
	});

	describe("Persistence", () => {
		let sessionDir: string;
		const channelId = "test-channel";

		beforeEach(() => {
			sessionDir = mkdtempSync(join(tmpdir(), "pi-branch-meta-test-"));
		});

		it("saves and loads metadata correctly", () => {
			const meta: any = {
				discordMsgToPiEntryId: new Map([["msg1", "entry1"]]),
				discordMsgParent: new Map([["msg2", "msg1"]]),
				labels: new Map([["label1", { piEntryId: "entry1", discordMessageId: "msg1", timestamp: 123 }]]),
				labelCounter: 5,
				mainBranchTip: "entry1",
			};

			saveBranchMetadata(sessionDir, channelId, meta);
			const loaded = loadBranchMetadata(sessionDir, channelId);

			expect(loaded.discordMsgToPiEntryId.get("msg1")).toBe("entry1");
			expect(loaded.discordMsgParent.get("msg2")).toBe("msg1");
			expect(loaded.labels.get("label1")).toEqual({ piEntryId: "entry1", discordMessageId: "msg1", timestamp: 123 });
			expect(loaded.labelCounter).toBe(5);
			expect(loaded.mainBranchTip).toBe("entry1");
		});

		it("returns defaults when file does not exist", () => {
			const loaded = loadBranchMetadata(sessionDir, channelId);
			expect(loaded.discordMsgToPiEntryId).toBeInstanceOf(Map);
			expect(loaded.labelCounter).toBe(0);
			expect(loaded.mainBranchTip).toBeNull();
		});
	});

	describe("recording a delivered message", () => {
		let sessionDir: string;
		const channelId = "delivery-channel";

		beforeEach(() => {
			sessionDir = mkdtempSync(join(tmpdir(), "pi-delivery-meta-test-"));
		});

		it("maps the Discord message and advances the main tip from the leaf before the send", () => {
			sm.addEntry(createMsg("root", null, "user", "first"));
			sm.currentLeafId = "root";
			const userEntry = createMsg("user-2", "root", "user", "second");
			sm.addEntry(userEntry);
			sm.addEntry(createMsg("assistant-2", "user-2", "assistant", "reply"));

			expect(recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: sm,
				leafBefore: "root",
				discordMessageId: "msg-2",
				isReply: false,
			})).toBe(true);

			const meta = loadBranchMetadata(sessionDir, channelId);
			expect(meta.discordMsgToPiEntryId.get("msg-2")).toBe("user-2");
			expect(meta.mainBranchTip).toBe("assistant-2");
		});

		it("does not advance the tip when the new leaf is on a stale branch", () => {
			sm.addEntry(createMsg("root", null, "user", "first"));
			sm.addEntry(createMsg("main", "root", "assistant", "main reply"));
			sm.addEntry(createMsg("old", "root", "user", "old branch"));
			sm.currentLeafId = "old";
			sm.addEntry(createMsg("stale-leaf", "old", "assistant", "stale reply"));
			const persisted = loadBranchMetadata(sessionDir, channelId);
			persisted.mainBranchTip = "main";
			saveBranchMetadata(sessionDir, channelId, persisted);

			recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: sm,
				leafBefore: "old",
				discordMessageId: "stale-msg",
				isReply: false,
			});

			const meta = loadBranchMetadata(sessionDir, channelId);
			expect(meta.mainBranchTip).toBe("main");
			expect(meta.discordMsgToPiEntryId.get("stale-msg")).toBe("old");
		});

		it("skips metadata when no entry was appended (queued follow-up)", () => {
			sm.addEntry(createMsg("root", null, "user", "first"));
			sm.currentLeafId = "root";

			expect(recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: sm,
				leafBefore: "root",
				discordMessageId: "not-appended",
				isReply: false,
			})).toBe(false);

			const meta = loadBranchMetadata(sessionDir, channelId);
			expect(meta.discordMsgToPiEntryId.has("not-appended")).toBe(false);
			expect(meta.mainBranchTip).toBeNull();
		});

		it("records a user entry without advancing the tip before a reply exists", () => {
			sm.addEntry(createMsg("root", null, "user", "first"));
			sm.currentLeafId = "root";
			sm.addEntry(createMsg("user-3", "root", "user", "third"));
			sm.currentLeafId = "user-3";

			expect(recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: sm,
				leafBefore: "user-3",
				discordMessageId: "msg-3",
				isReply: false,
				userEntryId: "user-3",
				advanceTip: false,
			})).toBe(true);

			const meta = loadBranchMetadata(sessionDir, channelId);
			expect(meta.discordMsgToPiEntryId.get("msg-3")).toBe("user-3");
			expect(meta.mainBranchTip).toBeNull();
		});

		it("never makes a reply branch the main tip", () => {
			sm.addEntry(createMsg("root", null, "user", "first"));
			sm.currentLeafId = "root";
			sm.addEntry(createMsg("reply-user", "root", "user", "reply"));
			sm.addEntry(createMsg("reply-assistant", "reply-user", "assistant", "reply"));

			recordDeliveredMessage({
				sessionDir,
				channelId,
				sessionManager: sm,
				leafBefore: "root",
				discordMessageId: "reply-msg",
				isReply: true,
			});

			expect(loadBranchMetadata(sessionDir, channelId).mainBranchTip).toBeNull();
			expect(isAncestorEntry("root", "reply-assistant", sm)).toBe(true);
		});
	});
});
