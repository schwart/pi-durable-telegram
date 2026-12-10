import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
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

function helperAvailable(messages: readonly Message[]): boolean {
	return messages.some(
		(message) => message.role === "system" && message.toolsAdded?.some((tool) => tool.name === "helper"),
	);
}

for (const mode of ["new reads", "new bash results", "repeated reads and bash"] as const) {
	test(`T1936: ${mode} across actual compactions`, { timeout: 30_000 }, async (t) => {
		const { dir, cleanup } = await tempDir();
		const work = join(dir, "work");
		await mkdir(work);
		const report = join(work, "REPORT.md");
		const scratch = join(work, "SCRATCH.md");
		const next = "Сверить количество строк в журнале";
		const brief = `Сравнить журналы\nИтог запиши в файл ${report}: результат.`;
		const task = mode === "new reads" ? `${brief}\nЧерновик: ${scratch}` : brief;
		if (mode === "new reads") await writeFile(scratch, `- Что узнано: журнал найден\n- **Следующий шаг:** ${next}\n`);
		for (let i = 0; i < 6; i += 1) {
			const prefix = mode === "new reads" ? "" : `Запись ${i} \n`;
			await writeFile(join(work, `note-${i}.txt`), `${prefix}${words(1400)}\n`);
		}
		const childPrompts: string[] = [];
		let calls = 0;
		const faux = newFaux();
		const parent = (messages: readonly Message[]) => {
			const user = lastUserText(messages);
			if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
			if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("Helper started");
			return fauxAssistantMessage([fauxToolCall("helper", { task })], { stopReason: "toolUse" });
		};
		const child = (messages: readonly Message[]) => {
			childPrompts.push(
				messages.flatMap((m) => (m.role === "system" ? [m.sections?.helper_resume ?? ""] : [])).join("\n"),
			);
			calls += 1;
			if (calls > 6) return fauxAssistantMessage("comparison done");
			const file = `note-${mode === "repeated reads and bash" ? 0 : calls - 1}.txt`;
			const useBash = mode === "new bash results" || (mode === "repeated reads and bash" && calls % 2 === 0);
			const call = useBash
				? fauxToolCall("bash", { command: `cat ${file}` })
				: fauxToolCall("read", { path: join(work, file) });
			return fauxAssistantMessage([call], { stopReason: "toolUse" });
		};
		const respond = ({ messages }: { messages: Message[] }) => {
			if (messages.some((m) => m.role === "system" && textOf(m).includes("context summarization assistant"))) {
				return fauxAssistantMessage("The helper is comparing notes.");
			}
			return helperAvailable(messages) ? parent(messages) : child(messages);
		};
		faux.setResponses(Array.from({ length: 100 }, () => respond));
		const port = new FakeTelegram();
		const fixture = await startTestAgent({
			dir,
			faux,
			port,
			config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "1000" },
			deps: { pluginEnv: { HOME: dir } },
		});
		try {
			await fixture.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
			const answer = await waitFor(
				() => port.textsIn(CHAT).find((line) => line.startsWith("Parent received: [helper ")),
				{
					what: "helper report",
					timeoutMs: 20_000,
				},
			);
			const count = await fixture.agent.harness.commit(async (tx) => {
				const child = (await tx.scanConversations({}, 100)).items.find((record) => record.owner !== undefined);
				assert.ok(child, "a helper child exists");
				const entries = await tx.scanEntries({ conversationId: child.id }, 100);
				return entries.items.filter((entry) => CompactionEntry.is(entry)).length;
			}, BG);
			assert.ok(count >= 3, `the helper actually compacted ${count} times`);
			t.diagnostic(`compactions=${count}; calls=${calls}; ${answer}`);
			if (mode === "repeated reads and bash") {
				assert.match(answer, /\[helper h\d+ interrupted\].*3 compactions in a row/);
				return;
			}
			assert.match(answer, /\[helper h\d+ done\] comparison done/);
			const expectedStep = mode === "new reads" ? next : "продолжить по поручению";
			assert.equal(childPrompts[0]?.trim(), "", "the reminder starts after compaction");
			assert.ok(
				childPrompts.some((prompt) =>
					prompt.includes(`Задача: Сравнить журналы\nЧерновик: ${scratch}\nСледующий шаг: ${expectedStep}`),
				),
			);
		} finally {
			await fixture.close();
			await cleanup();
		}
	});
}
