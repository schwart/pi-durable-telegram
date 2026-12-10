import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChannelHookSet } from "../../src/channel/hooks.ts";
import { backgroundLabel, INDICATOR_DEFAULTS, indicatorSettings, renderPreview } from "../../src/delivery/preview.ts";
import { TypingPulse } from "../../src/delivery/typing.ts";
import { readRouteConfig } from "../../src/lanes/lanes.ts";
import { FIRST_ALLOW, route, SECOND_ALLOW } from "../../src/lanes/route.ts";
import type { Logger } from "../../src/runtime/log.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { TEST_SOURCES } from "../helpers/lane-sources.ts";

function recordingLogger(): { log: Logger; lines: { level: string; event: string; fields: unknown }[] } {
	const lines: { level: string; event: string; fields: unknown }[] = [];
	const at = (level: string) => (event: string, fields?: unknown) => lines.push({ level, event, fields });
	return { log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } as Logger, lines };
}

test("indicator settings: neutral defaults, overrides from the environment, bad values keep the default", () => {
	const defaults = indicatorSettings({});
	assert.deepEqual(defaults.problems, []);
	assert.equal(defaults.settings.label, "⚙ background: {kind}");
	assert.equal(backgroundLabel("remind:7", defaults.settings), "⚙ background: reminder");
	assert.equal(backgroundLabel("other:1", defaults.settings), "⚙ background: background task");
	const custom = indicatorSettings({
		PI_INDICATOR_BACKGROUND: "off",
		PI_INDICATOR_LABEL: "bg {kind}",
		PI_INDICATOR_KINDS: "x:=ex",
		PI_INDICATOR_KIND_OTHER: "misc",
		PI_INDICATOR_COMPACTING: "",
		PI_INDICATOR_TYPING_MS: "2000",
	});
	assert.equal(custom.settings.background, false);
	assert.equal(backgroundLabel("x:1", custom.settings), "bg ex");
	assert.equal(backgroundLabel("y:1", custom.settings), "bg misc");
	assert.equal(custom.settings.compacting, "");
	assert.equal(custom.settings.typingMs, 2000);
	const bad = indicatorSettings({
		PI_INDICATOR_BACKGROUND: "maybe",
		PI_INDICATOR_KINDS: "nopair",
		PI_INDICATOR_EDIT_MS: "5",
	});
	assert.equal(bad.problems.length, 3);
	assert.equal(bad.settings.editMs, INDICATOR_DEFAULTS.editMs);
	assert.equal(bad.settings.kinds, INDICATOR_DEFAULTS.kinds);
});

test("preview render: a background label above the body and a compaction line below", () => {
	assert.equal(
		renderPreview({ text: "", hint: "bash: ls", label: "⚙ background: reminder", compacting: "🗜 compacting memory" }),
		"⚙ background: reminder\n\n\n\n⚙ bash: ls\n\n🗜 compacting memory".trim(),
	);
	assert.equal(renderPreview({ text: "abc", hint: undefined, compacting: "" }), "abc");
});

test("typing: a failure is logged at info with its kind, a 429 pauses the pulse", async () => {
	const port = new FakeTelegram();
	let calls = 0;
	port.use((call) => {
		if (call.method !== "sendChatAction") return;
		calls += 1;
		throw new TelegramApiError("sendChatAction", 429, "Too Many Requests", 30);
	});
	const { log, lines } = recordingLogger();
	let now = 1000;
	const pulse = new TypingPulse(port, 5, undefined, log, () => now, 1000);
	pulse.set(true);
	await waitFor(() => lines.some((line) => line.event === "typing_failed"));
	pulse.stop();
	const failed = lines.find((line) => line.event === "typing_failed");
	assert.equal(failed?.level, "info");
	const fields = (failed?.fields ?? {}) as { kind?: string; retry_after?: number };
	assert.equal(fields.kind, "retry_after");
	assert.equal(fields.retry_after, 30);
	now += 1000;
	pulse.set(true);
	pulse.stop();
	assert.equal(calls, 1, "the pulse waits out retry_after");
});

test("compactionFailure hook: the first decision wins, a throwing hook is logged and skipped", async () => {
	const hooks = new ChannelHookSet();
	const warned: string[] = [];
	hooks.setWarn((event) => warned.push(event));
	hooks.register({
		compactionFailure: () => {
			throw new Error("boom");
		},
	});
	hooks.register({ compactionFailure: async (turn) => (turn.owner ? { text: "notice" } : { suppress: true }) });
	const turn = {
		lane: "pi" as const,
		conversationId: 1,
		chatId: 5,
		requestId: "tg:5:1",
		input: "hi",
		owner: true,
		reason: "model_error",
		detail: "Compaction failed [pi.compaction 9]: x",
		deliveryTaskId: 3,
		compactionTaskId: 9,
		now: 0,
	};
	assert.deepEqual(await hooks.compactionFailure(turn), { text: "notice" });
	assert.deepEqual(await hooks.compactionFailure({ ...turn, owner: false }), { suppress: true });
	assert.deepEqual(warned, ["hook_failed", "hook_failed"]);
});

test("route config: factory_routes decides book factory.* classes, protected classes stay with pi", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdt-routes-"));
	try {
		const path = join(dir, "lanes.json");
		assert.deepEqual(readRouteConfig(join(dir, "absent.json")), { allow: new Set(), factoryRoutes: undefined });
		await writeFile(
			path,
			JSON.stringify({ allow: [], factory_routes: { default: "sh", classes: { "factory.x": "pi" } } }),
		);
		const config = readRouteConfig(path);
		assert.equal(route("book", "factory.anything", config), "sh");
		assert.equal(route("book", "factory.x", config), "pi");
		assert.equal(route("book", "owner", config), "pi");
		assert.equal(route("book", "factory.anything", new Set()), "pi", "legacy allow set without the class: pi");
		await writeFile(path, "{ broken");
		assert.deepEqual(readRouteConfig(path), config, "a broken file keeps the last good config");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("route passport: lanes.json sources decide the source/class pair, the allow table only the lane of a claimed pair", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdt-passport-"));
	try {
		const path = join(dir, "lanes.json");
		const at = async (body: object) => {
			await writeFile(path, JSON.stringify(body));
			return readRouteConfig(path);
		};
		// [src, cls, lane at FIRST_ALLOW, lane at SECOND_ALLOW]
		const table: [string, string, "pi" | "sh", "pi" | "sh"][] = [
			["book", "factory.wake_pi", "pi", "sh"],
			["book", "factory.trouble", "pi", "pi"],
			["host-watch", "infra.host_down", "sh", "sh"],
			["host-watch", "infra.duty", "sh", "sh"],
			["pi-factory-ack", "infra.factory_ack", "sh", "sh"],
			["host-watch", "owner.waiting", "pi", "pi"],
			["host-watch.owner", "owner.waiting", "pi", "pi"],
			["client-watch", "client", "pi", "pi"],
			// The passport, not the allow table: an infra class claimed by a source that does not own it stays with pi.
			["client-watch", "infra.host_down", "pi", "pi"],
			["pi-factory-ack", "infra.host_down", "pi", "pi"],
			["unknown-src", "infra.host_down", "pi", "pi"],
			["host-watch", "factory.wake_pi", "pi", "pi"],
		];
		const first = await at({ allow: FIRST_ALLOW, sources: TEST_SOURCES });
		for (const [src, cls, lane] of table) assert.equal(route(src, cls, first), lane, `FIRST ${src}/${cls}`);
		const second = await at({ allow: SECOND_ALLOW, sources: TEST_SOURCES });
		for (const [src, cls, , lane] of table) assert.equal(route(src, cls, second), lane, `SECOND ${src}/${cls}`);

		const routed = await at({
			allow: FIRST_ALLOW,
			sources: TEST_SOURCES,
			factory_routes: { default: "sh", classes: { "factory.question": "pi" } },
		});
		assert.equal(route("book", "factory.wake_pi", routed), "sh", "factory_routes decides book factory.* classes");
		assert.equal(route("book", "factory.question", routed), "pi");
		assert.equal(route("book", "factory.new_kind", routed), "sh", "book may send any factory.* class");
		assert.equal(route("host-watch", "factory.wake_pi", routed), "pi", "factory_routes is for the book only");
		assert.equal(route("host-watch", "infra.host_down", routed), "sh");

		const bare = await at({ allow: FIRST_ALLOW });
		assert.equal(route("host-watch", "infra.host_down", bare), "pi", "no sources: an installation producer goes to pi");
		const override = await at({ allow: FIRST_ALLOW, sources: { lanes: ["infra.other"] } });
		assert.equal(route("lanes", "infra.other", override), "pi", "the engine's own sources cannot be replaced");
		const mixed = join(dir, "mixed.json");
		await writeFile(mixed, JSON.stringify({ sources: { mixed: ["client", "infra.x"] } }));
		assert.throws(() => readRouteConfig(mixed), /protected and open classes mixed/, "protected sources stay protected");
		await writeFile(path, JSON.stringify({ sources: { mixed: ["client", "infra.x"] } }));
		assert.deepEqual(readRouteConfig(path), override, "a bad sources table keeps the last good config");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
