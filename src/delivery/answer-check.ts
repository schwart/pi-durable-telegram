import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type NextTaskState,
	type RunningTask,
	type TaskRuntime,
	UserEntry,
} from "@earendil-works/pi-durable";
import { DELIVERED_RING_SIZE, Delivered } from "../channel/docs.ts";
import type { AnswerTurn } from "../channel/hooks.ts";
import { errorSummary } from "../runtime/log.ts";
import { finalReplyText } from "./final-text.ts";
import type { DeliverInput, DeliverState, DeliveryDeps, SendState } from "./types.ts";

type Runtime = TaskRuntime<DeliverInput, DeliverState, null, object>;
type Next = NextTaskState<DeliverState, null>;
type Task = RunningTask<DeliverInput, SendState, null>;
export type CheckJob = { task: Task; runtime: Runtime; context: Context; deps: DeliveryDeps };

/** Entry kind of a rewrite request (kept from the first owner-side version, so older transcripts read the same). */
export const ANSWER_CHECK_ENTRY = "tg.reply-format";
const SCAN_PAGE = 100;
const SCAN_PAGES = 10;

/** The text parts of a message's content. */
export function inputText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			(part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("\n");
}

type TurnInputs = { readonly inputs: string[]; readonly rewritten: boolean };
type ScannedEntry = {
	readonly id?: number;
	readonly kind: string;
	readonly model?: readonly { role?: string; content?: unknown }[];
};

function isBoundaryAnswer(entry: ScannedEntry, skipEntryId?: number): boolean {
	if (entry.kind !== AssistantEntry.kind || finalReplyText(entry.model?.[0] as never) === undefined) return false;
	return skipEntryId === undefined || Number(entry.id) !== skipEntryId;
}

function quietMeta(check: SendState["answerCheck"]): { allowQuiet?: true; originalEntryId?: number } {
	return check?.allowQuiet === true ? { allowQuiet: true, originalEntryId: check.originalEntryId } : {};
}

const QUIET_MARK = "\u{1F507}";
const CALLBACK_BUTTON = /<tg-button\b[^>]*\btype=(["\x27])callback_data\1/i;
const RHETORICAL_QUESTION = /^(?:разве|неужели|а\s+разве|а\s+неужели)(?![\p{L}\p{N}_])/iu;
const QUESTION_ENDING = /\?(?:\*{1,3}|_{1,3}|~{2})?$/;

function isQuietAnswerText(text: string | undefined): boolean {
	return typeof text === "string" && text.trimStart().startsWith(QUIET_MARK);
}

/** Explicit owner choice in the original answer: callback buttons, or a non-rhetorical ❓ decision question. */
function asksOwner(text: string | undefined): boolean {
	if (typeof text !== "string") return false;
	if (CALLBACK_BUTTON.test(text)) return true;
	for (const line of text.split(/\r?\n/)) {
		const mark = line.indexOf("❓");
		if (mark < 0) continue;
		const question = line.slice(mark + "❓".length).trim();
		if (!QUESTION_ENDING.test(question) || RHETORICAL_QUESTION.test(question)) continue;
		return true;
	}
	return false;
}

/**
 * Latest final assistant answer committed strictly between `original` and `rewrittenId`, when another turn
 * finished before this follow-up rewrite answered. When `requireNonQuiet` is true (an owner-turn rewrite),
 * silent 🔇 machine turns in between are ignored so the owner's rewrite still delivers.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
async function interveningFinalAnswer(
	job: CheckJob,
	original: number,
	rewrittenId: number,
	requireNonQuiet: boolean,
): Promise<{ id: number; text: string } | undefined> {
	try {
		let cursor: unknown;
		for (let page = 0; page < SCAN_PAGES; page++) {
			const got = await job.runtime.entries(
				{ maxEntryId: (rewrittenId - 1) as never, order: "descending" },
				SCAN_PAGE,
				cursor as never,
				job.context,
			);
			for (const entry of got.items as unknown as readonly ScannedEntry[]) {
				const entryId = Number(entry.id);
				if (entryId <= original) return undefined;
				if (!isBoundaryAnswer(entry, original)) continue;
				const text = finalReplyText(entry.model?.[0] as never) ?? "";
				if (!requireNonQuiet || !isQuietAnswerText(text)) return { id: entryId, text };
			}
			if (got.next === undefined) return undefined;
			cursor = got.next;
		}
		job.deps.log.warn("answer_check_history_incomplete", { entry: rewrittenId, original });
	} catch (error) {
		if (job.runtime.signal.aborted) throw error;
		job.deps.log.warn("answer_check_history_failed", { entry: rewrittenId, original, error: errorSummary(error) });
	}
	return undefined;
}

/** Adds a page's user inputs (newest first) until the previous final answer, which ends the turn. */
function readPage(
	items: readonly ScannedEntry[],
	inputs: string[],
	skipEntryId?: number,
): { done: boolean; rewritten: boolean } {
	let rewritten = false;
	for (const entry of items) {
		if (isBoundaryAnswer(entry, skipEntryId)) return { done: true, rewritten };
		const message = entry.model?.[0];
		if (entry.kind === ANSWER_CHECK_ENTRY) rewritten = true;
		else if (entry.kind === UserEntry.kind && message?.role === "user") inputs.push(inputText(message.content));
	}
	return { done: false, rewritten };
}

/**
 * The user inputs since the previous final answer, newest first, and whether a rewrite request is among them (another
 * delivery task already asked). Undefined when the history could not be read to its boundary: hooks are then skipped.
 */
async function turnInputs(job: CheckJob, answerId: number, skipEntryId?: number): Promise<TurnInputs | undefined> {
	const inputs: string[] = [];
	let rewritten = false;
	try {
		let cursor: unknown;
		for (let page = 0; page < SCAN_PAGES; page++) {
			const got = await job.runtime.entries(
				{ maxEntryId: (answerId - 1) as never, order: "descending" },
				SCAN_PAGE,
				cursor as never,
				job.context,
			);
			const page = readPage(got.items as unknown as readonly ScannedEntry[], inputs, skipEntryId);
			if (page.rewritten) rewritten = true;
			if (page.done || got.next === undefined) return { inputs, rewritten };
			cursor = got.next;
		}
		job.deps.log.warn("answer_check_history_incomplete", { entry: answerId });
	} catch (error) {
		if (job.runtime.signal.aborted) throw error;
		job.deps.log.warn("answer_check_history_failed", { entry: answerId, error: errorSummary(error) });
	}
	return undefined;
}

function turnOf(job: CheckJob, text: string, inputs: readonly string[]): AnswerTurn {
	return {
		text,
		conversationId: job.runtime.conversationId as number,
		chatId: job.task.input.chatId,
		requestId: job.task.input.requestId,
		input: inputText(job.task.input.content),
		inputs,
	};
}

/** True when a `keepQuiet` hook keeps this answer unsent. Only before anything was sent and without a preview. */
export async function quietAnswer(job: CheckJob, state: SendState, text: string): Promise<boolean> {
	if (state.answerCheck?.staleRewrite === true && state.sent === 0) return true;
	const hooks = job.deps.hooks;
	if (hooks === undefined || !hooks.asksQuiet || state.outcome.kind !== "answer") return false;
	const allowQuiet = state.answerCheck?.allowQuiet === true;
	// A normal rewritten answer always goes out; an allowQuiet rewrite (machine turn rewritten to 🔇)
	// may still stay quiet when every turn input (before or during rewrite) remains quiet.
	if ((state.answerCheck?.retried === true && !allowQuiet) || state.preview !== undefined || state.sent > 0)
		return false;
	const turn = await turnInputs(
		job,
		state.outcome.entryId,
		allowQuiet ? state.answerCheck?.originalEntryId : undefined,
	);
	// An answer to a normal rewrite request (this task's or another's) always goes out.
	return turn !== undefined && (!turn.rewritten || allowQuiet) && hooks.keepQuiet(turnOf(job, text, turn.inputs));
}

/**
 * Ask the `checkAnswer` hooks once about the final answer. A rule broken the first time sends the request to the agent
 * as a follow-up and continues with its new answer; the new answer is checked again but goes out as it is. Returns the
 * state to send from, or undefined when the task stopped (aborted while waiting).
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
export async function checkAnswer(
	job: CheckJob,
	state: SendState,
	answerText: (entryId: number) => Promise<string>,
	save: (state: SendState) => Promise<void>,
): Promise<SendState | undefined> {
	const hooks = job.deps.hooks;
	if (state.outcome.kind !== "answer" || state.sent > 0 || state.inFlight !== undefined) return state;
	if (state.answerCheck?.request !== undefined) {
		const next = await rewrite(job, state, save);
		if (next === undefined || next.outcome.kind !== "answer") return next;
		state = next;
	}
	if (hooks === undefined || !hooks.checksAnswers || state.answerCheck?.checked === true) return state;
	const verdict = await askHooks(job, state, answerText);
	if (verdict.kind === "unknown") return state;
	if (verdict.kind === "pass") return { ...state, answerCheck: { checked: true, ...quietMeta(state.answerCheck) } };
	// A machine-quiet rewrite may be admitted only after newer inputs (whenBusy=followUp). An explicit owner
	// choice must not depend on that race: deliver the original answer instead of letting a late 🔇 rewrite erase it.
	if (verdict.allowQuiet === true && asksOwner(verdict.text)) {
		job.deps.log.info("answer_check_owner_question_pass", { entry: verdict.entryId, ...rulesField(verdict.rules) });
		return { ...state, answerCheck: { checked: true } };
	}
	const pending: SendState = { ...state, answerCheck: pendingCheck(verdict) };
	await save(pending);
	job.deps.log.info("answer_check_rewrite", { entry: verdict.entryId, ...rulesField(verdict.rules) });
	return checkAnswer(job, pending, answerText, save);
}

type Verdict =
	| { kind: "unknown" }
	| { kind: "pass" }
	| {
			kind: "rewrite";
			request: string;
			entryId: number;
			rules: readonly string[] | undefined;
			allowQuiet?: boolean;
			text: string;
	  };

/** Rewrite, pass (also a second failure, which goes out as it is), or unknown when the turn could not be read. */
async function askHooks(
	job: CheckJob,
	state: SendState,
	answerText: (entryId: number) => Promise<string>,
): Promise<Verdict> {
	const hooks = job.deps.hooks;
	if (hooks === undefined || state.outcome.kind !== "answer") return { kind: "unknown" };
	const entryId = state.outcome.entryId;
	const quietRewrite = state.answerCheck?.allowQuiet === true;
	const turn = await turnInputs(job, entryId, quietRewrite ? state.answerCheck?.originalEntryId : undefined);
	if (turn === undefined) return { kind: "unknown" };
	const rewriteTurn = state.answerCheck?.retried === true || turn.rewritten;
	const text = await answerText(entryId);
	const found = hooks.checkAnswer({
		...turnOf(job, text, turn.inputs),
		rewrite: rewriteTurn,
		...(quietRewrite ? { quietRewrite: true } : {}),
	});
	if (found === undefined) return { kind: "pass" };
	if (rewriteTurn) {
		job.deps.log.warn("answer_check_second_failure", { entry: entryId, ...rulesField(found.rules) });
		return { kind: "pass" };
	}
	return { kind: "rewrite", request: found.request, entryId, rules: found.rules, allowQuiet: found.allowQuiet, text };
}

function pendingCheck(verdict: Extract<Verdict, { kind: "rewrite" }>): NonNullable<SendState["answerCheck"]> {
	return verdict.allowQuiet === true
		? { request: verdict.request, allowQuiet: true, originalEntryId: verdict.entryId }
		: { request: verdict.request };
}

function rulesField(rules: readonly string[] | undefined): { rules?: readonly string[] } {
	return rules === undefined ? {} : { rules };
}

/** Send the rewrite request and move the delivery to the new answer, claiming it in `Delivered` like any answer. */
async function rewrite(job: CheckJob, state: SendState, save: (state: SendState) => Promise<void>) {
	if (state.outcome.kind !== "answer") return state;
	const request = state.answerCheck?.request ?? "";
	const id = job.runtime.conversationId;
	const original = state.outcome.entryId;
	const allowQuietStart = state.answerCheck?.allowQuiet === true;
	if (allowQuietStart) {
		const originalEntry = await job.runtime.entry(AssistantEntry, original as never, job.context);
		const originalText = finalReplyText(originalEntry?.model?.[0] as never) ?? "";
		// A restart may bring back a checkpoint written before the first-pass guard. Cancel that pending
		// machine-quiet rewrite as well; the owner question must not depend on the follow-up race.
		if (asksOwner(originalText)) {
			const kept: SendState = { ...state, answerCheck: { checked: true } };
			job.deps.log.info("answer_check_owner_question_pass", { entry: original, pending: true });
			await save(kept);
			return kept;
		}
	}
	const conversation = await job.runtime.conversation(id, job.context);
	const submission = await conversation?.submit(
		{
			type: "input",
			requestId: `tg:reply-format:${job.task.id}:${original}`,
			content: request,
			entry: { kind: ANSWER_CHECK_ENTRY },
			whenBusy: "followUp",
		},
		job.context,
	);
	const settled = await submission?.wait(job.context);
	if (
		settled?.status !== "done" ||
		settled.type !== "input" ||
		settled.answer === undefined ||
		settled.answer === original
	) {
		const fallback: SendState = { ...state, answerCheck: { checked: true } };
		job.deps.log.warn("answer_check_rewrite_unanswered", { entry: original });
		await save(fallback);
		return fallback;
	}
	const entryId = settled.answer as number;
	const allowQuiet = state.answerCheck?.allowQuiet === true;
	const intervening = await interveningFinalAnswer(job, original, entryId, !allowQuiet);
	if (intervening !== undefined) {
		job.deps.log.warn("answer_check_rewrite_stale", { entry: original, answer: entryId, intervening: intervening.id });
	}
	let next: SendState | undefined;
	// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
	await job.runtime.commit(async (tx): Promise<Next> => {
		const delivered = await tx.doc(Delivered, id);
		const claimed = delivered.answers[String(original)];
		if (claimed?.taskId === job.task.id) claimed.state = "sent"; // resolved without sending, as a quiet answer
		if (intervening !== undefined) {
			next = {
				...state,
				outcome: { kind: "answer", entryId },
				answerCheck: { checked: true, retried: true, staleRewrite: true, ...quietMeta(state.answerCheck) },
			};
			return { status: "running", checkpoint: next };
		}
		const key = String(entryId);
		const claim = delivered.answers[key];
		const kind = claim !== undefined && claim.taskId !== job.task.id ? "shared" : "answer";
		if (claim === undefined) {
			delivered.answers[key] = { taskId: job.task.id as number, state: "sending" };
			delivered.order.push(entryId);
			while (delivered.order.length > DELIVERED_RING_SIZE) delete delivered.answers[String(delivered.order.shift())];
		}
		next = { ...state, outcome: { kind, entryId }, answerCheck: { retried: true, ...quietMeta(state.answerCheck) } };
		return { status: "running", checkpoint: next };
	}, job.context);
	return next;
}
