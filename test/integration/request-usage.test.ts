import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ChatMap } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

test("T2003 gateway usage agrees request by request with the provider", async (t) => {
	const { dir, cleanup } = await tempDir("t2003-usage-");
	t.after(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	const count = Number(process.env.T2003_REQUESTS ?? 10);
	const provider: Record<string, number>[] = [];
	faux.setResponses(
		Array.from({ length: count }, (_, offset) =>
			fauxAssistantMessage(`Проба ${offset + 1}`, { stopReason: offset === 1 ? "length" : "stop" }),
		),
	);
	const owner = await startTestAgent({
		dir,
		faux,
		port,
		config: { TELEGRAM_ALLOWED_USER_IDS: [CHAT, CHAT + 1].join(",") },
	});
	try {
		for (let i = 0; i < count; i++) {
			const chat = CHAT + (i % 2);
			await owner.agent.channel.handleUpdate(textUpdate(chat, 100 + i, `Проверка ${i + 1}`));
			await waitFor(() => port.textsIn(chat).includes(`Проба ${i + 1}`));
			const map = await owner.agent.harness.snapshot(ChatMap, BG);
			const id = map?.chats[String(chat)] as ConversationId;
			const conversation = await owner.agent.harness.conversation(id, BG);
			const view = await conversation?.context(BG);
			const response = view?.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			assert.ok(response);
			const { input, output, cacheRead, cacheWrite, totalTokens } = response.usage;
			provider.push({ input, output, cache_read: cacheRead, cache_write: cacheWrite, total: totalTokens });
		}
		const chats = (await owner.agent.harness.snapshot(ChatMap, BG))?.chats ?? {};
		const db = new DatabaseSync(join(dir, "data", "model-requests.sqlite"), { readOnly: true });
		try {
			const rows = db
				.prepare(
					"SELECT conversation, task, kind, provider, model, status, input, output, cache_read, cache_write, total FROM requests ORDER BY id",
				)
				.all()
				.map((row) => ({ ...row }));
			assert.equal(faux.state.callCount, count);
			assert.equal(provider.length, count);
			assert.equal(rows.length, count);
			assert.equal(new Set(rows.map((row) => row.task)).size, count);
			for (const [i, row] of rows.entries()) {
				const { conversation, task, kind, provider: name, model, status, ...tokens } = row;
				assert.equal(conversation, chats[String(CHAT + (i % 2))]);
				assert.equal(typeof task, "number");
				assert.equal(kind, "generation");
				assert.equal(name, "faux");
				assert.equal(model, "faux-1");
				assert.equal(status, i === 1 ? "length" : "stop");
				assert.deepEqual(tokens, provider[i]);
				t.diagnostic(
					JSON.stringify({ request: i + 1, who: conversation, model: `${name}/${model}`, tokens: tokens.total }),
				);
			}
			t.diagnostic(
				JSON.stringify({
					provider_requests: provider.length,
					ledger_rows: rows.length,
					provider_tokens: provider.reduce((sum, row) => sum + Number(row.total), 0),
					ledger_tokens: rows.reduce((sum, row) => sum + Number(row.total), 0),
				}),
			);
		} finally {
			db.close();
		}
	} finally {
		await owner.close();
	}
});
