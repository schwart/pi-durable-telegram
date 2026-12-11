import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, observe, textOf, toolCall } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

const A = -101;
const B = -100123;
const config = { TELEGRAM_ALLOWED_GROUP_IDS: `${A},${B}`, PI_PLUGINS: "reminders" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function groupText(chat: number, id: number, text: string, fromId = CHAT) {
	return textUpdate(chat, id, text, { chatType: chat === A ? "group" : "supergroup", fromId });
}

test("groups: separate conversations, only allowed senders, and menu commands reach the original group", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses([
		fauxAssistantMessage("Sports remembered"),
		observe((messages) => {
			assert.equal(lastUserText(messages), "/blog_post a title");
			assert.ok(!messages.some((message) => message.role === "user" && textOf(message as never) === "sports fact"));
		}, fauxAssistantMessage("Blog draft")),
	]);
	const t = await startTestAgent({ dir, port, faux, config: { ...config, TELEGRAM_RICH: "auto" } });
	cleanups.push(t.close);
	await t.agent.channel.handleUpdate(groupText(A, 1, "not from the owner", CHAT + 1));
	await t.agent.channel.handleUpdate(groupText(-999, 1, "not in an approved group"));
	await t.agent.channel.handleUpdate(groupText(A, 1, "sports fact"));
	await waitFor(() => port.textsIn(A).includes("Sports remembered"));
	await t.agent.channel.handleUpdate(groupText(B, 1, "/blog_post@smithers_bot a title"));
	await waitFor(() => port.textsIn(B).includes("Blog draft"));
	assert.deepEqual(port.textsIn(CHAT), []);
	assert.deepEqual(port.textsIn(-999), []);
	assert.equal(port.drafts.length, 0, "Telegram's native drafts are private-chat only");
	assert.equal(faux.state.callCount, 2);
});

test("groups: a pending reminder survives restart and wakes only the group that set it", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const now = Date.UTC(2026, 9, 25, 12);
	const faux = newFaux();
	faux.setResponses([toolCall("remind", { op: "add", text: "sports reminder", in: 1 }), fauxAssistantMessage("Set.")]);
	const first = await startTestAgent({ dir, port, faux, config, deps: { now: () => now } });
	try {
		await first.agent.channel.handleUpdate(groupText(A, 1, "remind me"));
		await waitFor(() => port.textsIn(A).includes("Set."));
	} finally {
		await first.close();
	}
	const resumed = newFaux();
	resumed.setResponses([
		observe(
			(messages) => assert.match(lastUserText(messages), /^\[reminder .*sports reminder$/),
			fauxAssistantMessage("Reminder due"),
		),
	]);
	const second = await startTestAgent({ dir, port, faux: resumed, config, deps: { now: () => now + 60_000 } });
	cleanups.push(second.close);
	await waitFor(() => port.textsIn(A).includes("Reminder due"));
	assert.deepEqual(port.textsIn(B), []);
	assert.deepEqual(port.textsIn(CHAT), []);
});
