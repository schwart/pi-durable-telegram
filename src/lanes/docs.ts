import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

export const BOT_NOTE = "bot_note";

/** Engine-wide passport journal: one record per admitted id, written once in the admitting commit (`lane.ledger`). */
export type LedgerRecord = {
	lane?: "pi" | "sh";
	cls?: string;
	src?: string;
	id?: string;
	bodySha256?: string;
	stream?: string;
	from?: string;
	pos?: string;
	submissionId?: number;
	at?: number;
};
export const LaneLedger = defineDocFamily<LedgerRecord, null>({
	kind: "lanes.ledger",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});

/** Index from bare input `id` to its `src`-scoped staff-lane ledger keys so `escalate(about)` resolves unambiguously. */
export const LaneStaffById = defineDocFamily<{ keys: string[] }, null>({
	kind: "lanes.sh-by-id",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({ keys: [] }),
});

/** Source positions (`<src>/<stream>`), written in the same commit as the admit they belong to (`lane.positions`). */
export const LanePosition = defineDocFamily<{ pos?: string }, null>({
	kind: "lanes.position",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});

/** The staff lane's conversation, created once at start (`lane.map`). */
export const LaneMap = defineDoc<{ sh?: number }>({
	kind: "lanes.map",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({}),
});

/** Next Telegram offset, scoped to a public bot id. Committed with the owner submission and delivery task. */
export const LaneBotCursor = defineDocFamily<{ next?: number; receivedAt?: number }, null>({
	kind: "lanes.bot-cursor",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});

/** Durable mapping from a staff-lane submission id to its originating stable input scope (written at admit / helper report). */
export type SubmissionScopeRecord = {
	scope?: string;
	src?: string;
	id?: string;
	kind?: "input" | "helper-report";
	helperTaskId?: number;
};
export const LaneSubmissionScope = defineDocFamily<SubmissionScopeRecord, null>({
	kind: "lanes.submission-scope",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});

/** Durable record of the active or most recent staff-lane input scope so `continue` after `/stop` keeps the exact scope. */
export type ShActiveScopeRecord = {
	scope?: string;
	submissionId?: number;
	runTaskId?: number;
};
export const LaneShActiveScope = defineDoc<ShActiveScopeRecord>({
	kind: "lanes.sh-active-scope",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

/** Durable binding stored on a staff-lane helper's child conversation (owner, originating input scope, workdir). */
export type HelperConvRecord = {
	ownerShId?: number;
	helperTaskId?: number;
	scope?: string;
	parentRunTaskId?: number;
	parentSubmissionId?: number;
	shWorkdir?: string;
};
export const LaneHelperConv = defineDoc<HelperConvRecord>({
	kind: "lanes.helper-conv",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

/** Durable binding stored on a staff-lane `tg.helper` task (originating scope, child conversation, stop/abort metadata). */
export type HelperTaskRecord = {
	ownerShId?: number;
	childId?: number;
	scope?: string;
	parentRunTaskId?: number;
	parentSubmissionId?: number;
	shWorkdir?: string;
	suppressWake?: boolean;
	abortReason?: string;
	abortDetail?: string;
};
export const LaneHelperTask = defineDoc<HelperTaskRecord>({
	kind: "lanes.helper-task",
	version: 1,
	checkpointWhen: () => false,
	scope: "task",
	initial: () => ({}),
});

/** Durable intent recorded before a staff-lane external-effect tool executes, preventing double execution across /stop and restarts. */
export type ActionIntentRecord = {
	tool?: string;
	taskId?: number;
	callId?: string;
	scope?: string;
	status?: "started" | "completed" | "failed";
	at?: number;
};
export const LaneActionIntent = defineDocFamily<ActionIntentRecord, null>({
	kind: "lanes.action-intent",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});
