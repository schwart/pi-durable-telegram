import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { CompactionEntry } from "@earendil-works/pi-durable";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, textOf, words } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

test("a helper on a smaller model reads three 20 KiB files without a compaction loop", {
	timeout: 30_000,
}, async (t) => {
	const { dir, cleanup } = await tempDir("pdt-helper-context-");
	const work = join(dir, "work");
	await mkdir(work);
	const paths = Array.from({ length: 3 }, (_, i) => join(work, `note-${i}.txt`));
	for (const [i, path] of paths.entries()) {
		await writeFile(path, words(4000, `note${i}-`).slice(0, 20 * 1024));
	}
	const capturedPrompt = process.env.PDT_HELPER_PROMPT_FIXTURE;
	await writeFile(join(work, "AGENTS.md"), capturedPrompt ? await readFile(capturedPrompt) : words(4000));
	const faux = newFaux({
		models: [
			{ id: "main", contextWindow: 1_000_000 },
			{ id: "neon", contextWindow: 500_000, reasoning: true },
		],
	});
	const task = "Read all three files in order and summarize the three results.";
	const respondAsParent = (messages: readonly Message[]) => {
		const user = lastUserText(messages);
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("Helper started");
		return fauxAssistantMessage([fauxToolCall("helper", { task })], { stopReason: "toolUse" });
	};
	let reads = 0;
	let replies = 0;
	const respond = (
		{ messages }: { messages: Message[] },
		_options: unknown,
		_state: unknown,
		model: { id: string },
	) => {
		if (
			messages.some(
				(message) => message.role === "system" && textOf(message).includes("context summarization assistant"),
			)
		) {
			return fauxAssistantMessage("The files read so far contain three distinct sets of numbered notes.");
		}
		if (model.id === "main") return respondAsParent(messages);
		replies++;
		const path = paths[reads];
		if (path === undefined) return fauxAssistantMessage("The three files contain distinct numbered notes.");
		reads++;
		return fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 80 }, () => respond));
	const port = new FakeTelegram();
	const fixture = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_MODEL: "main", PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "500000" },
		deps: { pluginEnv: { HOME: dir, PI_HELPER_MODEL: "faux/neon", PI_HELPER_THINKING: "high" } },
	});
	try {
		assert.deepEqual(fixture.agent.plugins.report.problems, []);
		await fixture.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
		const answer = await waitFor(
			() => port.textsIn(CHAT).find((line) => line.startsWith("Parent received: [helper ")),
			{ what: "helper report", timeoutMs: 20_000 },
		);
		const outcome = await fixture.agent.harness.commit(async (tx) => {
			const child = (await tx.scanConversations({}, 100)).items.find((record) => record.owner !== undefined);
			assert.ok(child, "a helper child exists");
			const entries = (await tx.scanEntries({ conversationId: child.id }, 100)).items;
			return {
				compactions: entries.filter((entry) => CompactionEntry.is(entry)).length,
				bytes: entries
					.flatMap((entry) => entry.model ?? [])
					.flatMap((message) =>
						message.role === "toolResult" && message.toolName === "read" && !message.isError
							? [Buffer.byteLength(textOf(message))]
							: [],
					),
			};
		}, BG);
		t.diagnostic(`files=${outcome.bytes.join(",")}; replies=${replies}; compactions=${outcome.compactions}; ${answer}`);
		assert.deepEqual(outcome.bytes, [20480, 20480, 20480]);
		assert.ok(outcome.compactions <= 1, `expected 0–1 compactions, got ${outcome.compactions}`);
		assert.match(answer, /\[helper h\d+ done\] The three files contain distinct numbered notes/);
	} finally {
		await fixture.close();
		await cleanup();
	}
});
