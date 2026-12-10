import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDocFamily,
	defineTask,
	defineTool,
	type Harness,
	LiveDoc,
	type NextTaskState,
	type SubmissionId,
	type Task,
	type TaskRuntime,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Logger } from "../runtime/log.ts";
import { text as uiText } from "../runtime/texts.ts";
import { TelegramApiError } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { BOT_NOTE, LaneLedger, LaneMap } from "./docs.ts";
import { resolveShRunBinding } from "./intent.ts";
import type { Lanes } from "./lanes.ts";

const WINDOW_MS = 2000;
const MAX_LINES = 10;
const MAX_ATTEMPTS = 3;

type Route = { botId: string; chatId: number };
type Line = { scope: string; submission: number; text: string };
type Result = { status: "sent"; message: number } | { status: "failed" | "uncertain"; reason: string };

const ActivityNote = defineDocFamily<
	{
		status?: "queued" | Result["status"];
		text?: string;
		reason?: string;
		message?: number;
	},
	null
>({
	kind: "lanes.activity-note",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({}),
});

type Queue = {
	running: boolean;
	lines: Line[];
	recent?: string[];
	cardMessage?: number;
	createUncertain?: true;
};

const ActivityQueue = defineDocFamily<Queue, null>({
	kind: "lanes.activity-queue",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	family: true,
	initial: () => ({ running: false, lines: [] }),
});

type Collect = { phase: "collect"; due?: number };
type Send = { phase: "send"; count: number; attempts: number; armed: boolean; due: number };
type Checkpoint = Collect | Send;

const queueKey = (route: Route) => `${route.botId}:${route.chatId}`;
const collect = (due?: number): Collect => ({ phase: "collect", ...(due === undefined ? {} : { due }) });

type Next = NextTaskState<Checkpoint, null>;
type Worker = Task<Route, Checkpoint, null, object>;
type SendResult = Result | { status: "retry"; delay: number; code?: number } | { status: "card_missing" };
type Runtime = TaskRuntime<Route, Checkpoint, null, object>;

function matches(route: Route | undefined, target: Route): boolean {
	return route?.botId === target.botId && route.chatId === target.chatId;
}

async function finishCollection(tx: Tx, key: string): Promise<Next> {
	const queue = await tx.doc(ActivityQueue, key, null);
	if (queue.lines.length > 0) return { status: "running", checkpoint: collect() };
	queue.running = false;
	return { status: "terminal", outcome: { status: "completed", result: null } };
}

async function selectBatch(tx: Tx, key: string, now: number): Promise<Next> {
	const queue = await tx.doc(ActivityQueue, key, null);
	let count = 0;
	for (const line of queue.lines.slice(0, MAX_LINES)) {
		const submission = await tx.submission(line.submission as SubmissionId);
		if (submission?.status === "queued" || submission?.status === "placed") break;
		count++;
	}
	const checkpoint: Checkpoint =
		count === 0 ? collect() : { phase: "send", count, due: now, attempts: 0, armed: false };
	return { status: "running", checkpoint };
}

async function finishBatch(tx: Tx, key: string, count: number, result: Result): Promise<Next> {
	const queue = await tx.doc(ActivityQueue, key, null);
	const batch = queue.lines.splice(0, count);
	if (result.status === "sent") {
		queue.cardMessage = result.message;
		queue.recent = recentLines(queue, batch);
	} else if (result.status === "uncertain" && queue.cardMessage === undefined) {
		queue.createUncertain = true;
	}
	for (const line of batch) {
		const note = await tx.doc(ActivityNote, line.scope, null);
		Object.assign(note, result);
		if (result.status === "sent") delete note.text;
	}
	// Give the next batch its own window, even on an existing backlog.
	return { status: "running", checkpoint: collect() };
}

async function abortQueue(tx: Tx, key: string, state: Checkpoint): Promise<Next> {
	const queue = await tx.doc(ActivityQueue, key, null);
	const uncertain = state.phase === "send" && state.armed ? state.count : 0;
	for (const [index, line] of queue.lines.entries()) {
		const note = await tx.doc(ActivityNote, line.scope, null);
		note.status = index < uncertain ? "uncertain" : "failed";
		note.reason = "worker_aborted";
	}
	if (uncertain > 0 && queue.cardMessage === undefined) queue.createUncertain = true;
	queue.lines = [];
	queue.running = false;
	return { status: "terminal", outcome: { status: "aborted" } };
}

function recentLines(queue: Readonly<Queue>, batch: readonly Line[]): string[] {
	return [...(queue.recent ?? []), ...batch.map((line) => line.text)].slice(-MAX_LINES);
}

async function updateCard(
	port: TelegramPort,
	chatId: number,
	key: string,
	state: Send,
	runtime: Runtime,
	context: Context,
): Promise<SendResult> {
	const queue = await runtime.snapshot(ActivityQueue, key, context);
	if (queue === undefined || queue.lines.length < state.count) throw new Error("Activity reservation has no lines");
	if (queue.createUncertain) return { status: "failed", reason: "card_creation_unconfirmed" };
	const text = [uiText("activityHeading"), "", ...recentLines(queue, queue.lines.slice(0, state.count))].join("\n");
	const message = queue.cardMessage;
	const attempts = state.attempts + 1;
	if (message !== undefined) return editCard(port, chatId, message, text, attempts, runtime.signal);
	// An edit is repeatable. A create can succeed without a receipt, so reserve it before calling Telegram.
	await runtime.commit(() => ({ status: "running", checkpoint: { ...state, armed: true, attempts } }), context);
	try {
		return {
			status: "sent",
			message: await port.sendMessage(chatId, text, { fast: true, silent: true }, runtime.signal),
		};
	} catch (error) {
		if (!(error instanceof TelegramApiError)) return { status: "uncertain", reason: "no_delivery_receipt" };
		return apiFailure(error, attempts);
	}
}

async function editCard(
	port: TelegramPort,
	chatId: number,
	message: number,
	text: string,
	attempts: number,
	signal: AbortSignal,
): Promise<SendResult> {
	try {
		await port.editMessageText(chatId, message, text, { fast: true }, signal);
		return { status: "sent", message };
	} catch (error) {
		return editFailure(error, message, attempts);
	}
}

function editFailure(error: unknown, message: number, attempts: number): SendResult {
	if (!(error instanceof TelegramApiError)) {
		return attempts < MAX_ATTEMPTS
			? { status: "retry", delay: WINDOW_MS }
			: { status: "failed", reason: "card_edit_unconfirmed" };
	}
	if (error.code === 400 && /message is not modified/i.test(error.description)) return { status: "sent", message };
	// An uneditable message may still be present. Only a definitive absence permits another create.
	if (error.code === 400 && /message to edit not found/i.test(error.description)) return { status: "card_missing" };
	return apiFailure(error, attempts);
}

function apiFailure(error: TelegramApiError, attempts: number): SendResult {
	if (error.code === 429 && attempts < MAX_ATTEMPTS)
		return { status: "retry", code: 429, delay: Math.max(1, error.retryAfter ?? 1) * 1000 };
	return { status: "failed", reason: `telegram_${error.code}` };
}

async function storeSendResult(
	result: SendResult,
	state: Send,
	route: Route,
	log: Logger,
	runtime: Runtime,
	context: Context,
): Promise<void> {
	const key = queueKey(route);
	const fields = { lane: "sh", task: Number(runtime.taskId), count: state.count };
	if (result.status === "card_missing") {
		return runtime.commit(async (tx) => {
			delete (await tx.doc(ActivityQueue, key, null)).cardMessage;
			return { status: "running", checkpoint: collect(runtime.now()) };
		}, context);
	}
	if (result.status === "retry") {
		log.warn("lane_activity_retry", {
			...fields,
			...(result.code === undefined ? {} : { code: result.code }),
			delay_ms: result.delay,
		});
		return runtime.commit(
			() => ({
				status: "running",
				checkpoint: { ...state, armed: false, attempts: state.attempts + 1, due: runtime.now() + result.delay },
			}),
			context,
		);
	}
	if (result.status !== "sent") log.warn("lane_activity_delivery_failed", { ...fields, ...result });
	await runtime.commit((tx) => finishBatch(tx, key, state.count, result), context);
	if (result.status === "sent") log.info("lane_activity_delivered", { ...fields, message_id: result.message });
}

async function enqueue(tx: Tx, conv: ConversationId, route: Route, task: Worker, line: Line): Promise<boolean> {
	const input = await tx.doc(LaneLedger, line.scope, null);
	if (input.lane !== "sh" || input.src === "telegram") throw new Error(uiText("botNoteNeedsMachineInput"));
	const note = await tx.doc(ActivityNote, line.scope, null);
	if (note.status !== undefined) return false;
	Object.assign(note, { status: "queued", text: line.text });
	const queue = await tx.doc(ActivityQueue, queueKey(route), null);
	queue.lines.push(line);
	if (!queue.running) {
		queue.running = true;
		await tx.createTask(task, route, {
			conversationId: conv,
			ownership: { kind: "conversation" },
			background: true,
		});
	}
	return true;
}

async function noteForTurn(
	lanes: Lanes | undefined,
	api: ToolExecutionApi,
	text: string,
	context: Context,
): Promise<Line> {
	if (lanes === undefined || (await api.snapshot(LaneMap, context))?.sh !== Number(api.conversationId))
		throw new Error(uiText("botNoteOnlyStaff"));
	const harness = lanes.harness;
	const binding = await resolveShRunBinding(
		{
			snapshot: harness.snapshot.bind(harness),
			getSubmission: (id, ctx) => harness.commit((tx) => tx.submission(id), ctx),
		},
		api.conversationId,
		context,
	);
	if (binding?.submissionId === undefined || !binding.scope.startsWith("in:"))
		throw new Error(uiText("botNoteNeedsMachineInput"));
	const line = text.replace(/\s+/gu, " ").trim();
	if (line === "" || line.length > 300) throw new Error(uiText("botNoteOneLine"));
	const live = await api.snapshot(LiveDoc, api.conversationId, context);
	return { scope: binding.scope, submission: Number(live?.run?.inputs[0] ?? binding.submissionId), text: line };
}

/** One conversation-owned worker per destination. A durable reservation always precedes the non-idempotent call. */
export function prepareActivity(
	route: Route | undefined,
	port: TelegramPort | undefined,
	log: Logger,
	harness: () => Harness | undefined,
) {
	const task = defineTask<Route, Checkpoint, null>({
		name: "tg.lane-activity",
		version: 1,
		initial: () => collect(),
		phases: {
			collect: async (job, runtime, context) => {
				const key = queueKey(job.input);
				const state = job.state.checkpoint;
				if (!matches(route, job.input)) return runtime.sleepUntil(runtime.now() + 60_000, state, context);
				const first = (await runtime.snapshot(ActivityQueue, key, context))?.lines[0];
				if (first === undefined) return runtime.commit((tx) => finishCollection(tx, key), context);
				if (state.due === undefined) {
					const submission = await harness()?.submission(first.submission as SubmissionId, context);
					await submission?.wait(context);
					return runtime.commit(
						() => ({
							status: "running",
							checkpoint: collect(runtime.now() + WINDOW_MS),
						}),
						context,
					);
				}
				if (runtime.now() < state.due) return runtime.sleepUntil(state.due, state, context);
				await runtime.commit((tx) => selectBatch(tx, key, runtime.now()), context);
			},
			send: async (job, runtime, context) => {
				const state = job.state.checkpoint;
				const key = queueKey(job.input);
				let result: SendResult;
				if (state.armed) {
					result = { status: "uncertain", reason: "interrupted_after_reservation" };
				} else {
					if (port === undefined || !matches(route, job.input))
						return runtime.sleepUntil(runtime.now() + 60_000, state, context);
					if (runtime.now() < state.due) return runtime.sleepUntil(state.due, state, context);
					result = await updateCard(port, job.input.chatId, key, state, runtime, context);
				}
				await storeSendResult(result, state, job.input, log, runtime, context);
			},
		},
		abort: async (job, runtime, context) => {
			log.warn("lane_activity_delivery_failed", { lane: "sh", task: Number(job.id), reason: "worker_aborted" });
			await runtime.commit((tx) => abortQueue(tx, queueKey(job.input), job.state.checkpoint), context);
		},
	});

	function tool(lanes: () => Lanes | undefined) {
		if (route === undefined) return undefined;
		return defineTool({
			name: BOT_NOTE,
			description: uiText("botNoteDescription"),
			parameters: obj({ text: str({ minLength: 1, maxLength: 300 }) }),
			callers: ["model"],
			deferred: true,
			replay: "safe",
			execute: async ({ text }, api, context) => {
				const line = await noteForTurn(lanes(), api, text, context);
				const queued = await api.commit((tx) => enqueue(tx, api.conversationId, route, task, line), context);
				return {
					output: [{ type: "text" as const, text: uiText(queued ? "botNoteQueued" : "botNoteKnown") }],
				};
			},
		});
	}
	return { task, tool, enabled: route !== undefined };
}
