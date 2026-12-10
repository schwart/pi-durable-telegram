import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { ChatMap, Delivered, StopResume } from "../../src/channel/docs.ts";
import { ownerWhenBusySetting } from "../../src/delivery/wait-phase.ts";
import { createReminderTask, Reminders } from "../../src/plugins/reminders/task.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { gate, lastUserText, observe, toolCall, untilAborted } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

// T2586 (R302-2): an owner's message during a machine run (a reminder) steers into that run; the run's answer goes to
// the owner once, in reply to the message; the reminder's delivery shares it and sends nothing of its own.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Rules like pi's: a machine-only turn may stay quiet (🔇); a turn with the owner's word needs a colored answer. */
const RULES = `{
	keepQuiet: (turn) => turn.text.trim().startsWith("🔇") && turn.inputs.length > 0 && turn.inputs.every((i) => i.startsWith("[reminder")),
	checkAnswer: (turn) => {
		const machine = turn.inputs.length > 0 && turn.inputs.every((i) => i.startsWith("[reminder"));
		if (machine) return turn.text.trim().startsWith("🔇") ? undefined : { request: "machine: 🔇", rules: ["machine-quiet"], allowQuiet: true };
		return turn.text.startsWith("🟢") ? undefined : { request: "owner: start with 🟢", rules: ["color"] };
	},
}`;

async function setup(faux: FauxProviderHandle, options: { rules?: boolean; env?: Record<string, string> } = {}) {
	const { dir, cleanup } = await tempDir();
	const plugins = ["reminders"];
	if (options.rules === true) {
		const plugin = join(dir, "rules.mjs");
		await writeFile(plugin, `export default (ctx) => { ctx.channel(${RULES}); return { name: "owner-rules" }; };\n`);
		plugins.push(plugin);
	}
	const saved = { ...process.env };
	Object.assign(process.env, options.env ?? {});
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: plugins.join(","), TELEGRAM_RICH: "never" },
		deps: { pluginEnv: { PI_TIMEZONE: "UTC" } },
	});
	cleanups.push(
		cleanup,
		() => t.close(),
		async () => {
			for (const key of Object.keys(options.env ?? {})) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		},
	);
	return { t, port, dir };
}

async function conversationOf(t: TestAgent): Promise<ConversationId> {
	return (await waitFor(
		async () => (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)],
	)) as ConversationId;
}

/** Fire a reminder now: a machine input with no message of the owner (`remind:<id>:<due>`, follow-up, no reply-to). */
async function fireReminder(t: TestAgent, conversation: ConversationId, id = "r1"): Promise<void> {
	const now = Date.now();
	await t.agent.harness.commit(async (tx) => {
		(await tx.doc(Reminders, conversation)).items[id] = {
			text: "check",
			next: now,
			wall: "00:00",
			tz: "UTC",
			setAt: now,
		};
		const options = { ownership: { kind: "conversation" as const }, background: true, conversationId: conversation };
		await tx.createTask(createReminderTask(new Set([CHAT])), { id, due: now }, options);
	}, BG);
}

const run = async (t: TestAgent, id: ConversationId) => (await t.agent.harness.snapshot(LiveDoc, id, BG))?.run;
const inbox = async (t: TestAgent, id: ConversationId) =>
	(await t.agent.harness.snapshot(InboxDoc, id, BG))?.items.length ?? 0;
const deliveredLines = (t: TestAgent) => t.logs.filter((line) => line.includes("info delivered"));
const visible = (port: FakeTelegram) => port.created(CHAT).filter((m) => m.text.trim() !== "");

/** Open a conversation with a first owner exchange, so the chat exists before the reminder fires. */
async function openChat(t: TestAgent, port: FakeTelegram): Promise<ConversationId> {
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hello"));
	await waitFor(() => port.textsIn(CHAT).includes("🟢 hi"), { what: "first answer" });
	await waitFor(() => deliveredLines(t).length >= 1, { what: "first delivered" });
	return conversationOf(t);
}

/** A reminder run in a long tool; the owner's message arrives while it runs. Returns the flag that ends the tool. */
async function machineRunWithOwner(t: TestAgent, port: FakeTelegram, dir: string, text = "owner question") {
	const id = await openChat(t, port);
	await fireReminder(t, id);
	await waitFor(async () => (await run(t, id))?.inputs.length === 1, { what: "the reminder's run" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, text));
	await waitFor(async () => (await inbox(t, id)) >= 1, { what: "the owner's message admitted" });
	const flag = join(dir, "work", "go");
	return { id, release: () => writeFileSync(flag, "1"), flag };
}

const longTool = (dir: string) =>
	toolCall("bash", { command: `while [ ! -f ${join(dir, "work", "go")} ]; do sleep 0.05; done; echo ok` });

test("T2586-P1 steer: an owner's message during a reminder run joins it and gets the run's answer once, as a reply", async () => {
	const faux = newFaux();
	const seen: string[][] = [];
	const answer = gate();
	const { t, port, dir } = await setup(faux);
	cleanups.unshift(async () => answer.open()); // a red run must not hold the model step open past the test
	faux.setResponses([
		fauxAssistantMessage("🟢 hi"),
		longTool(dir),
		async (context) => {
			seen.push(context.messages.filter((m) => m.role === "user").map((m) => lastUserText([m])));
			await answer.promise;
			return fauxAssistantMessage("🟢 answer to the owner and the reminder");
		},
	]);
	const { id, release } = await machineRunWithOwner(t, port, dir);
	release();
	await waitFor(async () => ((await run(t, id))?.inputs.length ?? 0) >= 2, { what: "steered into the reminder's run" });
	answer.open();
	await waitFor(() => deliveredLines(t).length >= 3, { what: "both deliveries decided" });
	assert.ok(seen.at(-1)?.includes("owner question"), "the run's next request saw the owner's message");
	const shown = visible(port).map((m) => ({ text: m.text, replyTo: m.replyTo }));
	assert.deepEqual(shown, [
		{ text: "🟢 hi", replyTo: 1 },
		{ text: "🟢 answer to the owner and the reminder", replyTo: 2 },
	]);
	assert.ok(deliveredLines(t).some((line) => line.includes("outcome=shared") && line.includes("chunks=0")));
	assert.deepEqual((await t.agent.harness.snapshot(Delivered, id, BG))?.owners ?? [], []);
});

test("T2586-P1 visible: a 🔇 answer of a run with the owner's word is rewritten for the owner, never kept quiet", async () => {
	const faux = newFaux();
	const requests: string[] = [];
	const { t, port, dir } = await setup(faux, { rules: true });
	faux.setResponses([
		fauxAssistantMessage("🟢 hi"),
		longTool(dir),
		fauxAssistantMessage("🔇 checked, nothing to report"),
		observe((messages) => requests.push(lastUserText(messages)), fauxAssistantMessage("🟢 answer to the owner")),
	]);
	const { release, id } = await machineRunWithOwner(t, port, dir);
	release();
	await waitFor(() => port.textsIn(CHAT).includes("🟢 answer to the owner"), { what: "the owner's answer" });
	await waitFor(() => deliveredLines(t).length >= 3, { what: "both deliveries decided" });
	assert.deepEqual(requests, ["owner: start with 🟢"]);
	assert.deepEqual(
		visible(port).map((m) => ({ text: m.text, replyTo: m.replyTo })),
		[
			{ text: "🟢 hi", replyTo: 1 },
			{ text: "🟢 answer to the owner", replyTo: 2 },
		],
	);
	assert.ok(!t.logs.some((line) => line.includes("quiet_answer_kept")), "nothing of this run is kept quiet");
	assert.deepEqual((await t.agent.harness.snapshot(Delivered, id, BG))?.owners ?? [], []);
});

test("T2586-P1 as before: a reminder run without the owner's word stays quiet", async () => {
	const faux = newFaux();
	const { t, port } = await setup(faux, { rules: true });
	faux.setResponses([fauxAssistantMessage("🟢 hi"), fauxAssistantMessage("🔇 checked")]);
	const id = await openChat(t, port);
	await fireReminder(t, id);
	await waitFor(() => t.logs.some((line) => line.includes("quiet_answer_kept")), { what: "kept quiet" });
	await waitFor(() => deliveredLines(t).length >= 2, { what: "reminder delivered" });
	assert.deepEqual(port.textsIn(CHAT), ["🟢 hi"]);
});

test("T2586-P1 /stop: stopping a reminder run the owner steered into answers the owner's message after the stop", async () => {
	const faux = newFaux();
	let answered = "";
	const afterTool: FauxResponseFactory = (context, options, state, model) => {
		const stopped = context.messages.some((m) => m.role === "user" && lastUserText([m]) === "[/stop]");
		if (!stopped) return untilAborted(context, options, state, model);
		answered = lastUserText(context.messages);
		return fauxAssistantMessage("🟢 answer for the owner");
	};
	const { t, port, dir } = await setup(faux);
	faux.setResponses([fauxAssistantMessage("🟢 hi"), longTool(dir), afterTool, afterTool, afterTool]);
	const { id, release } = await machineRunWithOwner(t, port, dir, "next");
	release();
	await waitFor(async () => ((await run(t, id))?.inputs.length ?? 0) >= 2, { what: "steered into the reminder's run" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/stop"));
	await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 2 && m.text === "🟢 answer for the owner"), {
		what: "the steered owner's message is answered",
		timeoutMs: 15_000,
	});
	assert.equal(answered, "next");
	assert.equal(port.created(CHAT).find((m) => m.replyTo === 3)?.text, "Stopped. 1 queued message(s) will continue.");
	assert.deepEqual((await t.agent.harness.snapshot(StopResume, id, BG))?.ids ?? [], []);
	await waitFor(() => deliveredLines(t).length >= 3, { what: "all deliveries decided" });
	assert.deepEqual(
		visible(port).filter((m) => m.replyTo === undefined),
		[],
		"the stopped reminder sends nothing",
	);
});

test("T2586 setting: PI_OWNER_WHEN_BUSY=followUp keeps the owner's message for a run of its own (0.3.9-lanes.13)", async () => {
	const faux = newFaux();
	const { t, port, dir } = await setup(faux, { env: { PI_OWNER_WHEN_BUSY: "followUp" } });
	faux.setResponses([
		fauxAssistantMessage("🟢 hi"),
		longTool(dir),
		fauxAssistantMessage("🟢 reminder answer"),
		fauxAssistantMessage("🟢 owner answer"),
	]);
	const { id, release } = await machineRunWithOwner(t, port, dir);
	assert.equal((await run(t, id))?.inputs.length, 1);
	release();
	await waitFor(() => port.textsIn(CHAT).includes("🟢 owner answer"), { what: "the owner's own run" });
	await waitFor(() => deliveredLines(t).length >= 3, { what: "both deliveries decided" });
	assert.deepEqual(
		visible(port).map((m) => ({ text: m.text, replyTo: m.replyTo })),
		[
			{ text: "🟢 hi", replyTo: 1 },
			{ text: "🟢 reminder answer", replyTo: undefined },
			{ text: "🟢 owner answer", replyTo: 2 },
		],
	);
});

test("T2586 setting: values, default and a wrong value", () => {
	assert.deepEqual(ownerWhenBusySetting({}), { mode: "steer" });
	assert.deepEqual(ownerWhenBusySetting({ PI_OWNER_WHEN_BUSY: " followUp " }), { mode: "followUp" });
	assert.deepEqual(ownerWhenBusySetting({ PI_OWNER_WHEN_BUSY: "steer" }), { mode: "steer" });
	const wrong = ownerWhenBusySetting({ PI_OWNER_WHEN_BUSY: "queue" });
	assert.equal(wrong.mode, "steer");
	assert.match(wrong.problem ?? "", /PI_OWNER_WHEN_BUSY=queue/);
});
