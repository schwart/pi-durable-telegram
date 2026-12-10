import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Harness,
	InboxDoc,
	LiveDoc,
	type TaskId,
	type TaskRecord,
	UserEntry,
} from "@earendil-works/pi-durable";
import { HELPER_TASK } from "../plugins/helper-task.ts";
import type { Logger } from "../runtime/log.ts";
import { LaneHelperTask, LaneMap, LaneSubmissionScope } from "./docs.ts";

export const DEFAULT_STOP_WAIT_MS = 30_000;
export const MAX_STOP_WAIT_MS = 10 * 60 * 1000;

export function stopWaitTimeoutMsFromEnv(
	env: Readonly<Record<string, string | undefined>>,
	log?: Pick<Logger, "warn">,
): number {
	const raw = env.PI_LANES_STOP_TIMEOUT_MS;
	if (raw === undefined) return DEFAULT_STOP_WAIT_MS;
	const trimmed = raw.trim();
	const n = trimmed.length > 0 && /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (Number.isInteger(n) && n > 0 && n <= MAX_STOP_WAIT_MS) return n;
	log?.warn("lanes_stop_timeout_invalid", {
		env: "PI_LANES_STOP_TIMEOUT_MS",
		value: raw,
		reason: n > MAX_STOP_WAIT_MS ? "exceeds_max" : "invalid",
		maxMs: MAX_STOP_WAIT_MS,
		fallbackMs: DEFAULT_STOP_WAIT_MS,
	});
	return DEFAULT_STOP_WAIT_MS;
}

function normalizeStopWaitTimeoutMs(value: number | undefined): number {
	if (value === undefined) return DEFAULT_STOP_WAIT_MS;
	return Number.isInteger(value) && value > 0 && value <= MAX_STOP_WAIT_MS ? value : DEFAULT_STOP_WAIT_MS;
}

export type StillStoppingInfo = {
	readonly runPending: boolean;
	readonly helperIds: readonly number[];
};

export type StopStaffOptions = {
	readonly now: () => number;
	readonly stopRequestId?: string;
	/** Milliseconds to wait for cancelled run/helpers before calling `onStillStopping` (default 30 s, max 10 min). */
	readonly waitTimeoutMs?: number;
	/** Called once if the staff-lane run or any cancelled helpers are still finishing after `waitTimeoutMs`. */
	readonly onStillStopping?: (pending: StillStoppingInfo) => void | Promise<void>;
};

export type StopStaffResult = {
	readonly active: boolean;
	readonly stopped: boolean;
	readonly queued: number;
	readonly abortedTaskId?: number;
	readonly abortedHelpers: number;
	readonly timedOut?: boolean;
};

type AbortedHelperTarget = {
	readonly helperTaskId: TaskId;
	readonly childId?: ConversationId;
};

/** Scan all live (non-terminal) `tg.helper` tasks owned by the staff-lane conversation. */
export async function listLiveStaffHelpers(
	harness: Harness,
	shId: ConversationId,
	context: Context,
): Promise<TaskRecord<unknown, unknown, unknown>[]> {
	const live: TaskRecord<unknown, unknown, unknown>[] = [];
	let cursor: Record<string, never> | undefined;
	for (;;) {
		const page = await harness.commit(
			(tx) => tx.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 100, cursor),
			context,
		);
		for (const task of page.items) {
			if (task.state.status !== "terminal") live.push(task);
		}
		if (page.next === undefined) break;
		cursor = page.next as Record<string, never>;
	}
	return live;
}

async function beginCancelStaffHelper(
	harness: Harness,
	helperTaskId: TaskId,
	reason: { readonly abortReason: string; readonly abortDetail?: string; readonly suppressWake?: boolean },
	context: Context,
): Promise<AbortedHelperTarget | undefined> {
	const meta = await harness.commit(async (tx) => {
		const record = await tx.task(helperTaskId);
		if (record === undefined || record.state.status === "terminal") return undefined;
		const doc = await tx.doc(LaneHelperTask, helperTaskId);
		doc.suppressWake = reason.suppressWake ?? true;
		doc.abortReason = reason.abortReason;
		if (reason.abortDetail !== undefined) doc.abortDetail = reason.abortDetail;
		const childId =
			doc.childId ??
			((await tx.scanConversations({ ownerTaskId: helperTaskId }, 1)).items[0]?.id as number | undefined);
		return { childId: childId as ConversationId | undefined };
	}, context);
	if (meta === undefined) return undefined;
	await harness.abortTask(helperTaskId, context);
	return { helperTaskId, ...(meta.childId === undefined ? {} : { childId: meta.childId }) };
}

async function waitForCancelledHelper(harness: Harness, target: AbortedHelperTarget, context: Context): Promise<void> {
	await harness.waitForTask(target.helperTaskId, context);
	if (target.childId !== undefined) {
		await (await harness.conversation(target.childId, context))?.waitForIdle(context);
	}
}

/**
 * Mark a staff-lane helper task to suppress waking the staff lane, abort it (which cascades to its child conversation),
 * and await its terminal settlement before returning.
 */
export async function cancelStaffHelper(
	harness: Harness,
	helperTaskId: TaskId,
	reason: { readonly abortReason: string; readonly abortDetail?: string; readonly suppressWake?: boolean },
	context: Context,
): Promise<boolean> {
	const target = await beginCancelStaffHelper(harness, helperTaskId, reason, context);
	if (target === undefined) return false;
	await waitForCancelledHelper(harness, target, context);
	return true;
}

async function abortActiveRun(
	harness: Harness,
	shId: ConversationId,
	firstInput: unknown,
	context: Context,
): Promise<Set<number>> {
	const aborted = new Set<number>();
	let current = (await harness.snapshot(LiveDoc, shId, context))?.run;
	while (current !== undefined && current.inputs[0] === firstInput) {
		aborted.add(current.taskId as number);
		await harness.abortTask(current.taskId, context);
		await harness.waitForTask(current.taskId, context);
		current = (await harness.snapshot(LiveDoc, shId, context))?.run;
	}
	return aborted;
}

type StopProgressTracker = {
	markRunDone(): void;
	trackHelper(target: AbortedHelperTarget): void;
	dropHelper(id: number): void;
	awaitHelpers(): Promise<void>;
	finish(): Promise<boolean>;
};

async function abortLiveHelpers(
	harness: Harness,
	helpers: readonly TaskRecord<unknown, unknown, unknown>[],
	alreadyStarted: Map<number, AbortedHelperTarget>,
	tracker: Pick<StopProgressTracker, "trackHelper" | "dropHelper">,
	context: Context,
): Promise<void> {
	for (const helper of helpers) {
		const id = helper.id as number;
		if (alreadyStarted.has(id)) continue;
		const target = await beginCancelStaffHelper(
			harness,
			helper.id,
			{ abortReason: "stopped", abortDetail: "Stopped by /stop sh", suppressWake: true },
			context,
		);
		if (target !== undefined) {
			alreadyStarted.set(id, target);
			tracker.trackHelper(target);
		} else {
			tracker.dropHelper(id);
		}
	}
}

async function withdrawQueuedHelperReports(harness: Harness, shId: ConversationId, context: Context): Promise<void> {
	const inbox = await harness.snapshot(InboxDoc, shId, context);
	for (const item of inbox?.items ?? []) {
		const scopeDoc = await harness.snapshot(LaneSubmissionScope, String(item.id), context);
		if (scopeDoc?.kind === "helper-report") {
			await harness.abortSubmission(item.id, context, shId);
		}
	}
}

function createStopProgressTracker(
	harness: Harness,
	initialRunPending: boolean,
	initialHelperIds: readonly number[],
	options: Pick<StopStaffOptions, "waitTimeoutMs" | "onStillStopping">,
	context: Context,
): StopProgressTracker {
	let runPending = initialRunPending;
	const pendingHelpers = new Set<number>(initialHelperIds);
	const helperWaits = new Map<number, Promise<void>>();
	let timedOut = false;
	let notifyWork: Promise<void> | undefined;

	const timer = setTimeout(() => {
		if (!runPending && pendingHelpers.size === 0) return;
		timedOut = true;
		if (options.onStillStopping !== undefined) {
			const helperIds = [...pendingHelpers].sort((a, b) => a - b);
			notifyWork = Promise.resolve(options.onStillStopping({ runPending, helperIds })).catch(() => undefined);
		}
	}, normalizeStopWaitTimeoutMs(options.waitTimeoutMs));
	timer.unref();

	return {
		markRunDone() {
			runPending = false;
		},
		trackHelper(target: AbortedHelperTarget) {
			const id = target.helperTaskId as number;
			if (helperWaits.has(id)) return;
			pendingHelpers.add(id);
			const wait = waitForCancelledHelper(harness, target, context).finally(() => {
				pendingHelpers.delete(id);
			});
			void wait.catch(() => undefined);
			helperWaits.set(id, wait);
		},
		dropHelper(id: number) {
			if (!helperWaits.has(id)) pendingHelpers.delete(id);
		},
		async awaitHelpers() {
			await Promise.all(helperWaits.values());
		},
		async finish() {
			clearTimeout(timer);
			if (notifyWork !== undefined) await notifyWork;
			return timedOut;
		},
	};
}

async function abortRunAndHelpers(
	harness: Harness,
	shId: ConversationId,
	stopping: { readonly inputs: readonly unknown[] } | undefined,
	initialHelpers: readonly TaskRecord<unknown, unknown, unknown>[],
	abortedTargets: Map<number, AbortedHelperTarget>,
	tracker: StopProgressTracker,
	context: Context,
): Promise<boolean> {
	let timedOut = false;
	try {
		await abortLiveHelpers(harness, initialHelpers, abortedTargets, tracker, context);
		await withdrawQueuedHelperReports(harness, shId, context);
		if (stopping !== undefined) {
			try {
				await abortActiveRun(harness, shId, stopping.inputs[0], context);
			} finally {
				tracker.markRunDone();
			}
		}
		await abortLiveHelpers(
			harness,
			await listLiveStaffHelpers(harness, shId, context),
			abortedTargets,
			tracker,
			context,
		);
		await withdrawQueuedHelperReports(harness, shId, context);
		await tracker.awaitHelpers();
	} finally {
		timedOut = await tracker.finish();
	}
	return timedOut;
}

/**
 * Unified stop mechanism for `/stop sh` and `Lanes.stopStaff()`:
 * 1. Starts the progress timer (default 30 s, max 10 min) covering both the staff-lane run abort and helper termination.
 * 2. Marks and aborts all live staff-lane helpers (regardless of which input launched them), withdraws queued helper reports,
 *    and aborts the active staff-lane run.
 * 3. Re-checks for any late-launched helpers, withdraws queued helper reports before waiting, and awaits full
 *    termination of every aborted helper; if the run or helpers are still finishing after `waitTimeoutMs`, calls
 *    `onStillStopping` once with pending state.
 * 4. Withdraws any remaining queued helper reports after waiting and writes a passive `[/stop]` boundary so remaining
 *    independent queued inputs continue cleanly.
 */
export async function stopStaffRun(
	harness: Harness,
	options: StopStaffOptions,
	context: Context,
): Promise<StopStaffResult> {
	const shId = (await harness.snapshot(LaneMap, context))?.sh as ConversationId | undefined;
	if (shId === undefined) return { active: false, stopped: false, queued: 0, abortedHelpers: 0 };

	const stopping = (await harness.snapshot(LiveDoc, shId, context))?.run;
	const initialHelpers = await listLiveStaffHelpers(harness, shId, context);
	if (stopping === undefined && initialHelpers.length === 0) {
		const queued = (await harness.snapshot(InboxDoc, shId, context))?.items.length ?? 0;
		return { active: true, stopped: false, queued, abortedHelpers: 0 };
	}

	const abortedTargets = new Map<number, AbortedHelperTarget>();
	const tracker = createStopProgressTracker(
		harness,
		stopping !== undefined,
		initialHelpers.map((helper) => helper.id as number),
		options,
		context,
	);
	const timedOut = await abortRunAndHelpers(harness, shId, stopping, initialHelpers, abortedTargets, tracker, context);
	await withdrawQueuedHelperReports(harness, shId, context);

	const queued = (await harness.snapshot(InboxDoc, shId, context))?.items.length ?? 0;
	const sh = await harness.conversation(shId, context);
	const stopRequestId =
		options.stopRequestId ??
		`stop:sh:${stopping !== undefined ? String(stopping.taskId) : `helpers:${[...abortedTargets.keys()].join(",")}`}`;
	await sh?.submit(
		{
			type: "write",
			requestId: stopRequestId,
			entry: { kind: UserEntry.kind, model: [{ role: "user", content: "[/stop]", timestamp: options.now() }] },
		},
		context,
	);
	return {
		active: true,
		stopped: true,
		queued,
		...(stopping === undefined ? {} : { abortedTaskId: stopping.taskId as number }),
		abortedHelpers: abortedTargets.size,
		...(timedOut ? { timedOut: true } : {}),
	};
}
