import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type DocumentReader,
	type Harness,
	type HookApi,
	LiveDoc,
	type Storage,
	type SubmissionId,
	type SubmissionRecord,
	type ToolExecutionResult,
	type ToolHookCall,
} from "@earendil-works/pi-durable";
import { ChatInfo } from "../channel/docs.ts";
import { HELPER_TASK } from "../plugins/helper-task.ts";
import { staffName } from "../runtime/texts.ts";
import { sameDirectory } from "./auth.ts";
import {
	type ActionIntentRecord,
	BOT_NOTE,
	LaneActionIntent,
	LaneHelperConv,
	LaneHelperTask,
	LaneLedger,
	LaneMap,
	LaneShActiveScope,
	LaneSubmissionScope,
} from "./docs.ts";

/** Tools exempt from the external-action intent guard: read-only, or carrying their own commit-level idempotency. */
const EXEMPT_TOOLS: ReadonlySet<string> = new Set(["read", "escalate", BOT_NOTE]);

/** Tools that talk to Telegram directly: always refused in the quiet staff lane (0 Telegram calls). */
const TELEGRAM_TOOLS: ReadonlySet<string> = new Set(["telegram_send_file", "ask_approval"]);

const INTENT_MEMO_KEY = "lanes.action-intent";

export type IntentHost = {
	readonly harness: Harness;
	readonly shWorkdir?: string;
	now(): number;
};

export type ScopeReader = {
	readonly snapshot: DocumentReader["snapshot"];
	getSubmission(id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined>;
};

export type ResolvedShScope = {
	readonly scope: string;
	readonly submissionId?: number;
	readonly runTaskId?: number;
	readonly fromLiveInput: boolean;
};

/** Injective `(src, id)` scope key for durable input bindings and ledger entries. */
export function inputScopeKey(src: string, id: string): string {
	return `in:${encodeURIComponent(src)}:${id}`;
}

/** Deterministic JSON encoding with sorted object keys so equivalent argument objects share one intent key. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function actionIntentKey(scope: string, tool: string, args: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify([scope, tool, canonicalJson(args)]), "utf8")
		.digest("hex");
}

/** Resolve whether `conversationId` is the staff-lane conversation or a helper owned by the staff lane. */
export async function belongsToStaff(
	harness: Harness,
	conversationId: ConversationId,
	shId: number,
	context: Context,
): Promise<boolean> {
	if ((conversationId as number) === shId) return true;
	const helperMeta = await harness.snapshot(LaneHelperConv, conversationId, context);
	if (helperMeta?.ownerShId === shId) return true;
	return harness.commit(async (tx) => {
		const conv = await tx.conversation(conversationId);
		return (conv?.owner?.conversationId as number | undefined) === shId;
	}, context);
}

type ScopeLookup =
	| { readonly kind: "bound"; readonly binding: ResolvedShScope }
	| { readonly kind: "ambiguous"; readonly scopes: readonly string[] }
	| { readonly kind: "missing" };

async function scopeFromSubmissions(
	reader: ScopeReader,
	submissions: readonly SubmissionId[],
	runTaskId: number | undefined,
	fromLiveInput: boolean,
	context: Context,
): Promise<ScopeLookup> {
	const scopes = new Set<string>();
	let first: { readonly scope: string; readonly submissionId: number } | undefined;
	for (const subId of submissions) {
		const bound = await reader.snapshot(LaneSubmissionScope, String(subId), context);
		if (bound?.scope === undefined) continue;
		scopes.add(bound.scope);
		first ??= { scope: bound.scope, submissionId: subId as number };
	}
	if (scopes.size > 1) return { kind: "ambiguous", scopes: [...scopes] };
	if (first === undefined) return { kind: "missing" };
	return {
		kind: "bound",
		binding: { scope: first.scope, submissionId: first.submissionId, runTaskId, fromLiveInput },
	};
}

async function hasContinueSubmission(
	reader: ScopeReader,
	submissions: readonly SubmissionId[],
	context: Context,
): Promise<boolean> {
	for (const subId of submissions) {
		const sub = await reader.getSubmission(subId, context);
		if (sub?.type === "continue") return true;
	}
	return false;
}

async function resolveShRunBindingDetailed(
	reader: ScopeReader,
	shId: ConversationId,
	context: Context,
): Promise<ScopeLookup> {
	const live = await reader.snapshot(LiveDoc, shId, context);
	const runTaskId = live?.run?.taskId as number | undefined;
	const inputs = live?.run?.inputs ?? [];
	const direct = await scopeFromSubmissions(reader, inputs, runTaskId, true, context);
	if (direct.kind !== "missing") return direct;
	if (inputs.length > 0 && !(await hasContinueSubmission(reader, inputs, context))) return { kind: "missing" };
	const active = await reader.snapshot(LaneShActiveScope, shId, context);
	if (active?.scope !== undefined) {
		return {
			kind: "bound",
			binding: {
				scope: active.scope,
				...(active.submissionId === undefined ? {} : { submissionId: active.submissionId }),
				runTaskId,
				fromLiveInput: false,
			},
		};
	}
	return scopeFromSubmissions(reader, live?.runFailure?.inputs ?? [], runTaskId, false, context);
}

/**
 * Resolve the durable input scope for the staff-lane conversation's current run without scanning transcript entries.
 * Direct inputs and helper reports carry an explicit `LaneSubmissionScope`; `continue` runs inherit `LaneShActiveScope`
 * (or the failed run's input scope). Raw unbound `input` submissions and multi-scope runs return `undefined` (fail closed).
 */
export async function resolveShRunBinding(
	reader: ScopeReader,
	shId: ConversationId,
	context: Context,
): Promise<ResolvedShScope | undefined> {
	const resolved = await resolveShRunBindingDetailed(reader, shId, context);
	return resolved.kind === "bound" ? resolved.binding : undefined;
}

function harnessScopeReader(harness: Harness): ScopeReader {
	return {
		snapshot: harness.snapshot.bind(harness),
		getSubmission: (id, context) => harness.commit((tx) => tx.submission(id), context),
	};
}

/** Persist the current staff-lane run's durable input scope on `LaneShActiveScope` before model requests run. */
export async function syncStaffRunScope(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
): Promise<void> {
	const shId = (await harness.snapshot(LaneMap, context))?.sh;
	if (shId === undefined || (conversationId as number) !== shId) return;
	const binding = await resolveShRunBinding(harnessScopeReader(harness), shId as ConversationId, context);
	if (binding === undefined || !binding.fromLiveInput) return;
	const active = await harness.snapshot(LaneShActiveScope, shId as ConversationId, context);
	if (
		active?.scope === binding.scope &&
		active?.submissionId === binding.submissionId &&
		active?.runTaskId === binding.runTaskId
	) {
		return;
	}
	await harness.commit(async (tx) => {
		const doc = await tx.doc(LaneShActiveScope, shId as ConversationId);
		doc.scope = binding.scope;
		if (binding.submissionId !== undefined) doc.submissionId = binding.submissionId;
		if (binding.runTaskId !== undefined) doc.runTaskId = binding.runTaskId;
	}, context);
}

type ResolvedToolTarget =
	| { readonly kind: "skip" }
	| { readonly kind: "block"; readonly message: string }
	| { readonly kind: "record"; readonly shId: number; readonly scope: string; readonly syncBinding?: ResolvedShScope };

async function resolveToolTarget(
	host: IntentHost,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
): Promise<ResolvedToolTarget> {
	const chat = await api.snapshot(ChatInfo, api.conversationId, context);
	if (chat !== undefined && chat.chatId !== 0) return { kind: "skip" };
	const shId = (await api.snapshot(LaneMap, context))?.sh;
	if (shId === undefined) return { kind: "skip" };
	const isSh = (api.conversationId as number) === shId;
	if (!isSh && !(await belongsToStaff(host.harness, api.conversationId, shId, context))) return { kind: "skip" };
	if (TELEGRAM_TOOLS.has(call.name))
		return { kind: "block", message: `Telegram tools are disabled in the quiet ${staffName()} lane.` };
	if (EXEMPT_TOOLS.has(call.name)) return { kind: "skip" };
	return isSh
		? resolveParentToolTarget(host, call, shId, context)
		: resolveHelperToolTarget(host, call, api, shId, context);
}

async function resolveParentToolTarget(
	host: IntentHost,
	call: ToolHookCall,
	shId: number,
	context: Context,
): Promise<ResolvedToolTarget> {
	const resolved = await resolveShRunBindingDetailed(harnessScopeReader(host.harness), shId as ConversationId, context);
	if (resolved.kind === "ambiguous") {
		return {
			kind: "block",
			message: `External action ${call.name} refused: run binds multiple distinct ${staffName()} input scopes (${resolved.scopes.join(", ")}).`,
		};
	}
	if (resolved.kind === "missing") {
		return {
			kind: "block",
			message: `External action ${call.name} refused: missing durable ${staffName()} input binding.`,
		};
	}
	const { binding } = resolved;
	return { kind: "record", shId, scope: binding.scope, ...(binding.fromLiveInput ? { syncBinding: binding } : {}) };
}

async function resolveHelperToolTarget(
	host: IntentHost,
	call: ToolHookCall,
	api: HookApi,
	shId: number,
	context: Context,
): Promise<ResolvedToolTarget> {
	const meta = await api.snapshot(LaneHelperConv, api.conversationId, context);
	if (meta?.ownerShId !== shId || meta.scope === undefined) {
		return {
			kind: "block",
			message: `External action ${call.name} refused: missing durable ${staffName()} input binding.`,
		};
	}
	if (host.shWorkdir !== undefined && meta.shWorkdir !== undefined && !sameDirectory(meta.shWorkdir, host.shWorkdir)) {
		return {
			kind: "block",
			message: `External action ${call.name} refused: helper workdir (${meta.shWorkdir}) does not match current PI_LANES_SH_WORKDIR (${host.shWorkdir}).`,
		};
	}
	return { kind: "record", shId, scope: meta.scope };
}

async function syncActiveScopeInTx(
	tx: Parameters<Parameters<Harness["commit"]>[0]>[0],
	shId: number,
	binding: ResolvedShScope | undefined,
): Promise<void> {
	if (binding === undefined) return;
	const active = await tx.doc(LaneShActiveScope, shId as ConversationId);
	active.scope = binding.scope;
	if (binding.submissionId !== undefined) active.submissionId = binding.submissionId;
	if (binding.runTaskId !== undefined) active.runTaskId = binding.runTaskId;
}

async function recordIntentTx(
	host: IntentHost,
	target: Extract<ResolvedToolTarget, { readonly kind: "record" }>,
	key: string,
	call: ToolHookCall,
	taskId: number,
	context: Context,
): Promise<string | undefined> {
	return host.harness.commit(async (tx) => {
		await syncActiveScopeInTx(tx, target.shId, target.syncBinding);
		const record = await tx.doc(LaneActionIntent, key, null);
		if (record.taskId !== undefined && record.taskId !== taskId) {
			const state = record.status ?? "started";
			return `External action ${call.name} already recorded for this ${staffName()} input (status: ${state}, task ${record.taskId}); refusing duplicate execution.`;
		}
		Object.assign(record, {
			tool: call.name,
			taskId,
			callId: call.id,
			scope: target.scope,
			status: "started" as const,
			at: host.now(),
		});
		return undefined;
	}, context);
}

/**
 * `beforeTool` hook for the staff lane (and its helpers): blocks Telegram tools outright, resolves the durable input scope
 * (failing closed if missing), and atomically records intent in `LaneActionIntent` BEFORE execution. A repeat call
 * (after /stop, restart, 51+ passive entries, or helper report) finds the existing intent and is blocked.
 */
export async function beforeStaffTool(
	host: IntentHost,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
): Promise<{ readonly block?: string } | undefined> {
	const target = await resolveToolTarget(host, call, api, context);
	if (target.kind === "skip") return undefined;
	if (target.kind === "block") return { block: target.message };
	const key = actionIntentKey(target.scope, call.name, call.arguments);
	const blocked = await recordIntentTx(host, target, key, call, api.taskId as number, context);
	if (blocked !== undefined) return { block: blocked };
	await api.memo(INTENT_MEMO_KEY, { key, scope: target.scope }, context);
	return undefined;
}

function isInterruptedResult(result: ToolExecutionResult): boolean {
	return (result.diagnostics ?? []).some((d) => d.code === "interrupted" || d.code === "aborted");
}

/** Update the recorded intent status using the exact memoized key written by `beforeStaffTool`. */
export async function afterStaffTool(
	host: IntentHost,
	call: ToolHookCall,
	result: ToolExecutionResult,
	api: HookApi,
	context: Context,
): Promise<undefined> {
	if (EXEMPT_TOOLS.has(call.name) || TELEGRAM_TOOLS.has(call.name)) return undefined;
	if (isInterruptedResult(result)) return undefined;
	const saved = await api.memo<{ key?: string; scope?: string }>(INTENT_MEMO_KEY, context);
	const key = saved?.key;
	if (typeof key !== "string" || key === "") return undefined;
	await host.harness.commit(async (tx) => {
		const record = await tx.doc(LaneActionIntent, key, null);
		if (record.taskId !== (api.taskId as number)) return;
		record.status = result.isError ? "failed" : "completed";
	}, context);
	return undefined;
}

export const DEFAULT_INTENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type ActionIntentStats = {
	readonly count: number;
	readonly bytes: number;
	readonly started: number;
	readonly completed: number;
	readonly failed: number;
};

async function scanLiveActionIntents(
	storage: Storage,
	context: Context,
): Promise<{ readonly key: string | undefined; readonly value: ActionIntentRecord }[]> {
	const results: { key: string | undefined; value: ActionIntentRecord }[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await storage.scanDocuments(
			{ scope: { kind: "session" }, at: "current", kind: LaneActionIntent.definition.kind },
			200,
			cursor,
			context,
		);
		for (const doc of page.items) {
			const stored = await storage.document(doc.id, "current", context);
			if (stored !== undefined) results.push({ key: doc.key, value: stored.value as ActionIntentRecord });
		}
		if (page.next === undefined) break;
		cursor = page.next;
	}
	return results;
}

/** Count and measure UTF-8 payload byte size of all live `lanes.action-intent` documents. */
export async function measureActionIntents(storage: Storage | undefined, context: Context): Promise<ActionIntentStats> {
	if (storage === undefined) return { count: 0, bytes: 0, started: 0, completed: 0, failed: 0 };
	const docs = await scanLiveActionIntents(storage, context);
	let bytes = 0;
	let started = 0;
	let completed = 0;
	let failed = 0;
	for (const { value } of docs) {
		bytes += Buffer.byteLength(JSON.stringify(value), "utf8");
		if (value.status === "completed") completed += 1;
		else if (value.status === "failed") failed += 1;
		else started += 1;
	}
	return { count: docs.length, bytes, started, completed, failed };
}

async function addLiveSubmissionScopes(
	harness: Harness,
	subIds: readonly SubmissionId[],
	target: Set<string>,
	context: Context,
): Promise<void> {
	for (const subId of subIds) {
		const bound = await harness.snapshot(LaneSubmissionScope, String(subId), context);
		if (bound?.scope !== undefined) target.add(bound.scope);
	}
}

async function collectLiveHelperScopes(
	harness: Harness,
	storage: Storage,
	shId: ConversationId,
	target: Set<string>,
	context: Context,
): Promise<void> {
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await storage.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 100, cursor, context);
		const liveIds = page.items.filter((t) => t.state.status !== "terminal").map((t) => t.id);
		for (const id of liveIds) {
			const meta = await harness.snapshot(LaneHelperTask, id, context);
			if (meta?.scope !== undefined) target.add(meta.scope);
		}
		if (page.next === undefined) break;
		cursor = page.next;
	}
}

async function collectUnsettledSubmissionScopes(
	harness: Harness,
	storage: Storage,
	shId: ConversationId,
	status: "queued" | "placed",
	target: Set<string>,
	context: Context,
): Promise<void> {
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await storage.scanSubmissions({ conversationId: shId, status }, 100, cursor, context);
		await addLiveSubmissionScopes(
			harness,
			page.items.map((sub) => sub.id),
			target,
			context,
		);
		if (page.next === undefined) break;
		cursor = page.next;
	}
}

async function collectUnsafeScopes(
	harness: Harness,
	storage: Storage,
	shId: ConversationId,
	context: Context,
): Promise<Set<string>> {
	const unsafe = new Set<string>();
	const live = await harness.snapshot(LiveDoc, shId, context);
	await addLiveSubmissionScopes(
		harness,
		[...(live?.run?.inputs ?? []), ...(live?.runFailure?.inputs ?? [])],
		unsafe,
		context,
	);
	await collectLiveHelperScopes(harness, storage, shId, unsafe, context);
	await collectUnsettledSubmissionScopes(harness, storage, shId, "queued", unsafe, context);
	await collectUnsettledSubmissionScopes(harness, storage, shId, "placed", unsafe, context);
	return unsafe;
}

async function verifyCompletedScopes(
	harness: Harness,
	storage: Storage,
	scopes: Iterable<string>,
	unsafeScopes: ReadonlySet<string>,
	context: Context,
): Promise<Set<string>> {
	const verified = new Set<string>();
	for (const scope of scopes) {
		if (unsafeScopes.has(scope)) continue;
		const ledger = await harness.snapshot(LaneLedger, scope, context);
		if (ledger?.lane !== "sh" || ledger.submissionId === undefined) continue;
		const sub = await storage.submission(ledger.submissionId as SubmissionId, context);
		if (sub?.status === "done") verified.add(scope);
	}
	return verified;
}

/**
 * Retire `lanes.action-intent` documents ONLY when their owning staff-lane input is provably completed and cannot replay:
 * - Intent status must be `"completed"` (stopped/interrupted `"started"` and `"failed"` proofs are never retired).
 * - Ledger record must exist for `"sh"` with a `submissionId` whose submission is settled `"done"`.
 * - No active staff-lane run, recent run failure, live helper task, or unsettled submission may still reference that scope.
 * - Intent timestamp must be at least `minAgeMs` old (default 7 days).
 */
export async function pruneCompletedActionIntents(
	harness: Harness,
	storage: Storage | undefined,
	options: { readonly now: () => number; readonly minAgeMs?: number },
	context: Context,
): Promise<number> {
	if (storage === undefined) return 0;
	const shId = (await harness.snapshot(LaneMap, context))?.sh as ConversationId | undefined;
	if (shId === undefined) return 0;
	const cutoff = options.now() - (options.minAgeMs ?? DEFAULT_INTENT_RETENTION_MS);
	const docs = await scanLiveActionIntents(storage, context);
	const candidates = docs
		.filter(
			(d): d is { key: string; value: ActionIntentRecord & { scope: string; at: number } } =>
				d.key !== undefined &&
				d.value.status === "completed" &&
				typeof d.value.scope === "string" &&
				d.value.scope !== "" &&
				d.value.at !== undefined &&
				d.value.at <= cutoff,
		)
		.map((d) => ({ key: d.key, scope: d.value.scope }));
	if (candidates.length === 0) return 0;

	const unsafeScopes = await collectUnsafeScopes(harness, storage, shId, context);
	const uniqueScopes = new Set(candidates.map((c) => c.scope));
	const verifiedCompleted = await verifyCompletedScopes(harness, storage, uniqueScopes, unsafeScopes, context);
	const keysToRetire = candidates.filter((c) => verifiedCompleted.has(c.scope)).map((c) => c.key);
	if (keysToRetire.length === 0) return 0;

	await harness.commit(async (tx) => {
		for (const key of keysToRetire) await tx.retireDoc(LaneActionIntent, key);
	}, context);
	return keysToRetire.length;
}
