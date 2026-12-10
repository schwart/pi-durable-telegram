import type { Context } from "@earendil-works/chord/context";
import { CompactionEntry, type Harness, type PromptInput, section } from "@earendil-works/pi-durable";
import { helperOwner } from "./helper-compaction.ts";
import type { PluginContext } from "./load.ts";

const DRAFT_BYTES = 4096;
const LINE_LIMIT = 240;

function draftPath(task: string): string | undefined {
	const explicit = /(?:^|[\s`"'«(])([^\s`"'»()]+(?:\/|^)SCRATCH\.md)(?=$|[\s`"'».,:;)])/m.exec(task)?.[1];
	const quoted = /[`"«]([^\n`"»]+\/SCRATCH\.md)[`"»]/m.exec(task)?.[1];
	const sibling = /Итог запиши в файл ([^\r\n]+)\/REPORT\.md:/m.exec(task)?.[1];
	return quoted ?? explicit ?? (sibling === undefined ? undefined : `${sibling}/SCRATCH.md`);
}

async function readNextStep(path: string, env: PromptInput["env"], context: Context): Promise<string | undefined> {
	const opened = await env?.openBinaryReader(path, undefined, context);
	if (!opened?.ok) return undefined;
	const reader = opened.value;
	try {
		const bytes = await reader.read(0, DRAFT_BYTES, context);
		if (!bytes.ok) return undefined;
		const draft = new TextDecoder().decode(bytes.value);
		const next = /^\s*(?:[-*]\s+)?\*{0,2}(?:Следующий шаг|Next step)\*{0,2}:\*{0,2}([^\r\n]*)/im.exec(draft)?.[1];
		return next?.trim().slice(0, LINE_LIMIT) || undefined;
	} finally {
		await reader.close(context);
	}
}

async function renderReminder(harness: Harness, input: PromptInput, context: Context): Promise<string | undefined> {
	const owner = await harness.commit((tx) => helperOwner(tx, input.conversationId), context);
	const task = (owner?.input as { task?: unknown } | undefined)?.task;
	if (typeof task !== "string") return undefined;
	const conversation = await harness.conversation(input.conversationId, context);
	const head = (await conversation?.context(context))?.head;
	if (head === undefined || !CompactionEntry.is(head)) return undefined;

	const title = task.trim().split(/\r?\n/, 1)[0]?.trim().slice(0, LINE_LIMIT) || "Продолжить поручение";
	const path = draftPath(task);
	const next = path === undefined ? undefined : await readNextStep(path, input.env, context).catch(() => undefined);
	return [
		`Задача: ${title}`,
		`Черновик: ${path ?? "путь не указан"}`,
		`Следующий шаг: ${next ?? "продолжить по поручению"}`,
	].join("\n");
}

/** Read-only section. The committed context head is available even when the guard observer has not run yet. */
export function helperResumeSection(ctx: PluginContext) {
	let harness: Harness | undefined;
	ctx.onHarness((value) => {
		harness = value;
	});
	return section("helper_resume", (input, context) => {
		if (harness !== undefined) return renderReminder(harness, input, context);
		return undefined;
	});
}
