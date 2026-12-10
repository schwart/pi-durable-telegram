import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type ToolExecutionApi, UserEntry } from "@earendil-works/pi-durable";
import { main as intakeMain, request as intakeRequest } from "../../src/cli/pi-intake.ts";
import { LaneLedger } from "../../src/lanes/docs.ts";
import { escalate, escalateTestHooks } from "../../src/lanes/extension.ts";
import { inputScopeKey } from "../../src/lanes/intent.ts";
import { LaneError, type Lanes } from "../../src/lanes/lanes.ts";
import {
	FIRST_ALLOW,
	mergeRegistry,
	PROTECTED,
	registered,
	registryProblems,
	route,
	SECOND_ALLOW,
	STUCK_CLASS,
} from "../../src/lanes/route.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { blockUntilAborted, FakeTelegram } from "../helpers/fake-telegram.ts";
import { gate, lastLaneUserBody, toolCall } from "../helpers/faux-steps.ts";
import { TEST_SOURCES } from "../helpers/lane-sources.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Setup = {
	t: TestAgent;
	port: FakeTelegram;
	lanes: Lanes;
	dir: string;
	shWorkdir: string;
	socket: string;
	tokens: Record<string, string>;
	tokenFiles: Record<string, string>;
};

async function writeTokenFile(path: string, secret: string): Promise<void> {
	await writeFile(path, `${secret}\n`, { mode: 0o600 });
	await chmod(path, 0o600);
}

/**
 * Agent with lanes on, `infra.*` allowed to the staff lane, dedicated `sh-work` directory, and per-source 0600 token files.
 * A fresh agent creates the pi conversation by one human message; `restart` reopens an existing `dir`.
 */
async function setup(
	faux: FauxProviderHandle,
	o: { now?: () => number; dir?: string; port?: FakeTelegram; restart?: boolean } = {},
): Promise<Setup> {
	const made = o.dir === undefined ? await tempDir() : undefined;
	const dir = o.dir ?? made?.dir ?? "";
	const shWorkdir = join(dir, "sh-work");
	await mkdir(shWorkdir, { recursive: true });
	const socket = join(dir, "intake.sock");
	const allow = join(dir, "lanes.json");
	const tokens: Record<string, string> = {
		"host-watch": "tok-host-watch-secret",
		"client-watch": "tok-client-watch-secret",
		book: "tok-book-secret",
		"pi-factory-ack": "tok-factory-ack-secret",
	};
	const tokenFiles: Record<string, string> = {};
	const producers: Record<string, { tokenFile: string }> = {};
	for (const [src, secret] of Object.entries(tokens)) {
		const file = join(dir, `${src}.token`);
		await writeTokenFile(file, secret);
		tokenFiles[src] = file;
		producers[src] = { tokenFile: file };
	}
	await writeFile(allow, JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*", "client", "money"], producers }));
	const env = {
		PI_LANES: "1",
		PI_LANES_SOCKET: socket,
		PI_LANES_ALLOW: allow,
		PI_LANES_SH_WORKDIR: shWorkdir,
		PI_LANES_STUCK_MIN: "30",
	};
	const port = o.port ?? new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port, deps: { pluginEnv: env, ...(o.now ? { now: o.now } : {}) } });
	const lanes = t.agent.lanes;
	assert.ok(lanes, "lanes are on");
	await lanes.start();
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await lanes.stop();
		await t.close();
	};
	cleanups.push(async () => made?.cleanup(), close);
	if (o.restart !== true) {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "привет"));
		await waitFor(() => port.textsIn(CHAT).includes("pi: привет"), { what: "pi answer" });
	}
	return { t: { ...t, close }, port, lanes, dir, shWorkdir, socket, tokens, tokenFiles };
}

/** pi answers «pi: <last user text>»; the staff lane answers «sh: …»; the conversations are told apart by the text. */
const seen: string[] = [];
function echo(steps: Record<string, FauxResponseFactory> = {}): FauxResponseFactory {
	return (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		seen.push(user);
		if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("sh: reported");
		for (const [prefix, step] of Object.entries(steps))
			if (user.includes(prefix)) return step(context, options, state, model);
		return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
	};
}

function always(factory: FauxResponseFactory, count = 40): FauxResponseFactory[] {
	return Array.from({ length: count }, () => factory);
}

test("route: protected classes never reach the staff lane, whatever the table and the claim", () => {
	assert.deepEqual(registryProblems(), []);
	assert.deepEqual(registryProblems(TEST_SOURCES), []);
	const registry = mergeRegistry(TEST_SOURCES);
	const config = {
		allow: new Set([...Object.values(registry).flat(), "infra.*", ...PROTECTED]),
		sources: TEST_SOURCES,
	};
	for (const src of Object.keys(registry))
		for (const cls of [...Object.values(registry).flat(), "infra.x"]) {
			const lane = route(src, cls, config);
			if (PROTECTED.has(cls)) assert.equal(lane, "pi", `${src}/${cls}`);
			if (!registered(src, cls, registry)) assert.equal(lane, "pi", `unregistered ${src}/${cls}`);
		}
	assert.equal(route("client-watch", "infra.host_down", config), "pi", "a client source cannot claim infra");
	assert.equal(route("host-watch", "infra.host_down", { allow: new Set(["infra.*"]), sources: TEST_SOURCES }), "sh");
	assert.equal(
		route("host-watch", "infra.host_down", { allow: new Set(), sources: TEST_SOURCES }),
		"pi",
		"empty table: pi",
	);
	assert.equal(route("host-watch", "infra.host_down", new Set(["infra.*"])), "pi", "a source not in lanes.json: pi");
});

test("one passport table: both pilot inputs land in the lane the enabling list says (W690)", () => {
	const at = (allow: readonly string[]) => ({ allow: new Set(allow), sources: TEST_SOURCES });
	assert.equal(route("book", "factory.wake_pi", at(FIRST_ALLOW)), "pi", "step 1: infra only");
	assert.equal(route("host-watch", "infra.host_down", at(FIRST_ALLOW)), "sh");
	assert.equal(route("host-watch", "infra.host_back", at(FIRST_ALLOW)), "sh");
	assert.equal(route("book", "factory.wake_pi", at(SECOND_ALLOW)), "sh", "step 2: the factory wake");
	assert.equal(route("book", "factory.trouble", at(SECOND_ALLOW)), "pi", "trouble waits for book v24");
	assert.equal(
		route("lanes", STUCK_CLASS, at(["infra.*"])),
		"pi",
		"the stuck-lane notice never goes to the staff lane",
	);
});

test("factory input is recorded in pi as a machine message, exactly once on retry", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	const request = {
		src: "book",
		cls: "factory.trouble",
		id: "notice:trouble:fixture",
		text: "Застой выкладки factory\nВторая строка",
		token: s.tokens.book,
	};
	const key = inputScopeKey(request.src, request.id);
	const harness = s.t.agent.harness;
	assert.deepEqual(await s.lanes.admit(request), { status: "admitted", lane: "pi" });
	assert.deepEqual(await s.lanes.admit(request), { status: "known", lane: "pi" });
	await waitFor(() => seen.some((text) => text.endsWith(request.text)), { what: "the factory notice reached pi" });
	await harness.waitForIdle(BG);
	const inputs = await harness.commit(async (tx) => {
		const piId = await s.lanes.piConversation(tx);
		const { items } = await tx.scanEntries({ conversationId: piId, order: "ascending" }, 20);
		return items.filter((entry) => entry.kind === UserEntry.kind).map((entry) => entry.model?.[0]?.content);
	}, BG);
	assert.deepEqual(inputs, ["привет", `[book · factory.trouble · notice:trouble:fixture]\n${request.text}`]);
	assert.equal(
		(await harness.snapshot(LaneLedger, key, BG))?.bodySha256,
		createHash("sha256").update(request.text).digest("hex"),
	);
	await assert.rejects(s.lanes.admit({ ...request, text: "Застой изменился" }), /body differs/);
});

test("retry recognizes a legacy pi entry with a bare body and backfills its body hash", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	const request = {
		src: "book",
		cls: "factory.trouble",
		id: "notice:trouble:legacy",
		text: "Старый вход фабрики без заголовка",
		token: s.tokens.book,
	};
	const harness = s.t.agent.harness;
	const scopedId = "notice:trouble:0.3.5";
	const scopedText = "Вход фабрики из 0.3.5 без заголовка";
	const scopedKey = inputScopeKey(request.src, scopedId);
	await harness.commit(async (tx) => {
		await s.lanes.admitToPi(tx, request.id, request.text);
		Object.assign(await tx.doc(LaneLedger, request.id, null), {
			lane: "pi",
			src: request.src,
			cls: request.cls,
		});
		await s.lanes.admitToPi(tx, scopedKey, scopedText);
		Object.assign(await tx.doc(LaneLedger, scopedKey, null), {
			lane: "pi",
			src: request.src,
			cls: request.cls,
			id: scopedId,
			bodySha256: createHash("sha256").update(scopedText).digest("hex"),
		});
	}, BG);
	await waitFor(() => seen.includes(request.text) && seen.includes(scopedText), {
		what: "both older notices reached pi",
	});
	await harness.waitForIdle(BG);
	await assert.rejects(s.lanes.admit({ ...request, text: "Старый вход изменился" }), /body differs/);
	assert.deepEqual(await s.lanes.admit(request), { status: "known", lane: "pi" });
	assert.deepEqual(await s.lanes.admit(request), { status: "known", lane: "pi" });
	assert.deepEqual(await s.lanes.admit({ ...request, id: scopedId, text: scopedText }), {
		status: "known",
		lane: "pi",
	});
	await harness.waitForIdle(BG);
	const inputs = await harness.commit(async (tx) => {
		const piId = await s.lanes.piConversation(tx);
		const { items } = await tx.scanEntries({ conversationId: piId, order: "ascending" }, 20);
		return items.filter((entry) => entry.kind === UserEntry.kind).map((entry) => entry.model?.[0]?.content);
	}, BG);
	assert.deepEqual(inputs, ["привет", request.text, scopedText]);
	assert.equal(
		(await harness.snapshot(LaneLedger, inputScopeKey(request.src, request.id), BG))?.bodySha256,
		createHash("sha256").update(request.text).digest("hex"),
	);
});

test("an infra input goes to the quiet staff-lane lane once; Telegram sees nothing of it", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	const before = s.port.textsIn(CHAT).length;
	const first = await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:host:1",
		text: "[infra] host down",
		token: s.tokens["host-watch"],
	});
	const again = await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:host:1",
		text: "[infra] host down",
		token: s.tokens["host-watch"],
	});
	assert.deepEqual(first, { status: "admitted", lane: "sh" });
	assert.deepEqual(again, { status: "known", lane: "sh" });
	await s.t.agent.harness.waitForIdle(BG);
	assert.equal(s.port.textsIn(CHAT).length, before, "the staff lane says nothing in Telegram");
	assert.equal(seen.filter((x) => x === "[infra] host down").length, 1, "the staff lane ran one turn on it");
	const shId = await s.lanes.shConversation();
	const { items } = await s.t.agent.harness.commit((tx) => tx.scanEntries({ conversationId: shId }, 20), BG);
	assert.deepEqual(
		items.filter((entry) => entry.kind === UserEntry.kind).map((entry) => entry.model?.[0]?.content),
		["[host-watch · infra.host_down · srv:host:1]\n[infra] host down"],
	);
});

test("a protected class goes to pi and is answered in Telegram; the body is checked", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	const text = "[клиент] новое сообщение";
	const sha256 = createHash("sha256").update(text).digest("hex");
	await assert.rejects(
		s.lanes.admit({
			src: "client-watch",
			cls: "client",
			id: "client:7:5",
			text,
			sha256: "0".repeat(64),
			token: s.tokens["client-watch"],
		}),
		LaneError,
	);
	const result = await s.lanes.admit({
		src: "client-watch",
		cls: "client",
		id: "client:7:5",
		text,
		sha256,
		len: Buffer.byteLength(text),
		stream: "7",
		from: "",
		pos: "5",
		token: s.tokens["client-watch"],
	});
	assert.deepEqual(result, { status: "admitted", lane: "pi" });
	await waitFor(() => s.port.textsIn(CHAT).includes(`pi: ${text}`), { what: "pi answers the client batch" });
	assert.equal(await s.lanes.position("client-watch", "7"), "5", "the position moved in the admitting commit");
});

test("pi-intake CLI: 0 after the commit, known on repeat, 65 on a refused body, 75 without the engine", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	process.env.PI_LANES_SOCKET = s.socket;
	const stdin = process.stdin;
	const feed = async (text: string, args: string[]) => {
		const { Readable } = await import("node:stream");
		Object.defineProperty(process, "stdin", { value: Readable.from([Buffer.from(text)]), configurable: true });
		try {
			return await intakeMain(args);
		} finally {
			Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
		}
	};
	const args = [
		"--src",
		"host-watch",
		"--cls",
		"infra.disk",
		"--id",
		"srv:cto:disk:9",
		"--token-file",
		s.tokenFiles["host-watch"] ?? "",
	];
	assert.equal(await feed("[infra] диск 90%", args), 0);
	assert.equal(await feed("[infra] диск 90%", args), 0);
	const strictArgs = [
		"--expect-lane",
		"sh",
		"--source",
		"pi-factory-ack",
		"--class",
		"infra.factory_ack",
		"--id",
		"fixture:factory-ack:10",
		"--token-file",
		s.tokenFiles["pi-factory-ack"] ?? "",
	];
	assert.equal(await feed("Служебная тревога фабрики", strictArgs), 0);
	assert.equal(await feed("Служебная тревога фабрики", strictArgs), 0);
	strictArgs[1] = "pi";
	assert.equal(await feed("Служебная тревога фабрики", strictArgs), 65);
	assert.equal(await feed("[infra] x", ["--src", "host-watch", "--cls", "infra.disk"]), 65);
	process.env.PI_LANES_SOCKET = join(s.dir, "missing.sock");
	assert.equal(await feed("[infra] y", args), 75);
	delete process.env.PI_LANES_SOCKET;
});

test("W776: require the lane before admitting and retain the original lane on retry", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const { dir, port, socket, tokens, tokenFiles, t } = await setup(faux);
	const allow = join(dir, "lanes.json");
	const writeAllow = (patterns: string[]) =>
		writeFile(
			allow,
			JSON.stringify({
				sources: TEST_SOURCES,
				allow: patterns,
				producers: Object.fromEntries(Object.entries(tokenFiles).map(([src, tokenFile]) => [src, { tokenFile }])),
			}),
		);
	const trouble = {
		op: "admit-lane",
		src: "pi-factory-ack",
		cls: "infra.factory_ack",
		id: "service-243912",
		text: "застой выкладки",
		token: tokens["pi-factory-ack"],
		expectedLane: "sh",
	};
	const urgent = {
		op: "admit-lane",
		src: "book",
		cls: "factory.trouble",
		id: "notice:wake_pi:T5:e1",
		text: "P0",
		token: tokens.book,
		expectedLane: "pi",
	};
	const before = port.textsIn(CHAT);
	await writeAllow(["factory.trouble"]);
	assert.match(String((await intakeRequest(socket, trouble))?.error), /configured lane is pi, expected sh/);
	assert.match(String((await intakeRequest(socket, urgent))?.error), /configured lane is sh, expected pi/);
	for (const message of [trouble, urgent]) {
		const entry = await t.agent.harness.snapshot(LaneLedger, inputScopeKey(message.src, message.id), BG);
		assert.equal(entry?.lane, undefined);
	}
	assert.deepEqual(port.textsIn(CHAT), before);
	await writeAllow(["infra.*", "factory.wake_pi"]);
	assert.deepEqual(await intakeRequest(socket, trouble), { ok: true, status: "admitted", lane: "sh" });
	assert.deepEqual(await intakeRequest(socket, urgent), { ok: true, status: "admitted", lane: "pi" });
	const routine = { ...urgent, id: "notice:wake_pi:T6:e1", cls: "factory.wake_pi", expectedLane: "sh" };
	assert.deepEqual(await intakeRequest(socket, routine), { ok: true, status: "admitted", lane: "sh" });
	await writeAllow(["factory.trouble"]);
	assert.deepEqual(await intakeRequest(socket, trouble), { ok: true, status: "known", lane: "sh" });
	assert.match(
		String((await intakeRequest(socket, { ...trouble, expectedLane: "pi" }))?.error),
		/already admitted to sh/,
	);
});

test("escalate: one report to pi per input, a replay of the tool admits nothing", async () => {
	const faux = newFaux();
	faux.setResponses(
		always(
			echo({
				"[infra] нужен владелец": () => toolCall("escalate", { about: "srv:host:2", text: "хост лежит 30 мин" }),
			}),
		),
	);
	const s = await setup(faux);
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:host:2",
		text: "[infra] нужен владелец",
		token: s.tokens["host-watch"],
	});
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("[Staff → pi, re srv:host:2]")), {
		what: "the escalation answered by pi",
	});
	const shId = await s.lanes.shConversation();
	const api = {
		conversationId: shId,
		commit: <T>(change: (tx: never) => T | Promise<T>) => s.t.agent.harness.commit(change as never, BG) as Promise<T>,
	} as unknown as Pick<ToolExecutionApi, "commit" | "conversationId">;
	assert.equal(await escalate(s.lanes, api, "srv:host:2", "повтор", BG), "known");
	await assert.rejects(escalate(s.lanes, api, "client:7:5", "не вход полосы", BG), LaneError);
	const piId = (await s.t.agent.harness.commit((tx) => s.lanes.piConversation(tx), BG)) as never;
	await assert.rejects(escalate(s.lanes, { ...api, conversationId: piId }, "srv:host:2", "из pi", BG), LaneError);
	const reports = s.port.textsIn(CHAT).filter((x) => x.includes("[Staff → pi, re srv:host:2]"));
	assert.equal(reports.length, 1, "pi answered the escalation once");
	const factoryId = "notice:trouble:E243912";
	assert.deepEqual(
		await s.lanes.admit({
			src: "pi-factory-ack",
			cls: "infra.factory_ack",
			id: factoryId,
			text: "застой выкладки",
			token: s.tokens["pi-factory-ack"],
			expectedLane: "sh",
		}),
		{ status: "admitted", lane: "sh" },
	);
	await assert.rejects(escalate(s.lanes, api, factoryId, "штатный доклад", BG), /factory escalation needs decisionFor/);
	assert.equal(await escalate(s.lanes, api, factoryId, "Требуется согласие на смену схемы", BG, "owner"), "admitted");
	assert.equal(await escalate(s.lanes, api, factoryId, "повтор", BG, "owner"), "known");
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Требуется согласие")));
	assert.ok(s.port.textsIn(CHAT).every((x) => !x.includes("штатный доклад")));
});

test("the stuck-lane notice: a staff-lane run older than the limit is reported to pi once", async () => {
	let clock = Date.now();
	const hold = gate();
	const faux = newFaux();
	faux.setResponses(
		always(
			echo({
				"[infra] долгий": async () => {
					await hold.promise;
					return fauxAssistantMessage("sh: done");
				},
			}),
		),
	);
	const s = await setup(faux, { now: () => clock });
	cleanups.push(async () => hold.open());
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:cto:long:1",
		text: "[infra] долгий",
		token: s.tokens["host-watch"],
	});
	const shId = await s.lanes.shConversation();
	await waitFor(async () => (await s.t.agent.harness.snapshot(LiveDoc, shId, BG))?.run !== undefined, {
		what: "staff-lane run",
	});
	assert.equal(await s.lanes.checkStuck(), undefined, "a fresh run is not stuck");
	clock += 31 * 60_000;
	const id = await s.lanes.checkStuck();
	assert.match(id ?? "", /^stuck:sh:\d+$/);
	assert.equal(await s.lanes.checkStuck(), undefined, "one report per run");
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("[Staff stuck]")), {
		what: "pi hears the stuck-lane notice",
	});
	hold.open();
});

test("client chat: the position is compared and set in the admitting commit; a page over 20 goes in turns", async () => {
	const faux = newFaux();
	faux.setResponses(always(echo()));
	const s = await setup(faux);
	const page = (from: string, to: string) => ({
		src: "client-watch",
		cls: "client",
		id: `client:9:${from || "0"}-${to}`,
		text: `[клиент] чат 9 сообщения ${from || "0"}..${to}`,
		stream: "9",
		from,
		pos: to,
		token: s.tokens["client-watch"],
	});
	const { from: _skip, ...noFrom } = page("", "20");
	await assert.rejects(s.lanes.admit(noFrom), LaneError, "a client page without the read position is refused");
	assert.deepEqual(await s.lanes.admit(page("", "20")), { status: "admitted", lane: "pi" });
	// a second walk read the same start and built a longer page: stale, nothing admitted
	assert.deepEqual(await s.lanes.admit(page("", "25")), { status: "stale", lane: "pi", pos: "20" });
	// more than 20 new: the sender pages on from the moved position
	assert.deepEqual(await s.lanes.admit(page("20", "25")), { status: "admitted", lane: "pi" });
	// the first page's reply was lost: the same id answers known though the position moved on
	assert.deepEqual(await s.lanes.admit(page("", "20")), { status: "known", lane: "pi" });
	assert.equal(await s.lanes.position("client-watch", "9"), "25");
	await waitFor(() => s.port.textsIn(CHAT).includes("pi: [клиент] чат 9 сообщения 20..25"), {
		what: "pi answers page 2",
	});
	assert.equal(seen.filter((x) => x === "[клиент] чат 9 сообщения 0..20").length, 1);
	assert.equal(seen.filter((x) => x === "[клиент] чат 9 сообщения 0..25").length, 0, "the stale page never reached pi");
});

test("the staff lane is silent: tools, a refused escalation, a provider error and a long answer send nothing", async () => {
	const faux = newFaux();
	let step = 0;
	const base = echo();
	faux.setResponses(
		always((context, options, state, model) => {
			const user = lastLaneUserBody(context.messages);
			if (user === "[infra] ошибка") {
				seen.push(user);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" });
			}
			if (user !== "[infra] тишина") return base(context, options, state, model);
			step += 1;
			if (step === 1) return toolCall("telegram_send_file", { path: "nothing.txt" });
			if (step === 2) return toolCall("escalate", { about: "client:1:1", text: "не мой вход" });
			return fauxAssistantMessage(`sh: ${"длинный ответ полосы ".repeat(600)}`);
		}),
	);
	const s = await setup(faux);
	await s.t.agent.harness.waitForIdle(BG);
	const before = s.port.calls.length;
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:cto:q:1",
		text: "[infra] тишина",
		token: s.tokens["host-watch"],
	});
	await waitFor(() => step >= 3, { what: "the staff lane ran two tools and answered" });
	await s.t.agent.harness.waitForIdle(BG);
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_back",
		id: "srv:cto:q:2",
		text: "[infra] ошибка",
		token: s.tokens["host-watch"],
	});
	await waitFor(() => seen.includes("[infra] ошибка"), { what: "the staff lane met a provider error" });
	await s.t.agent.harness.waitForIdle(BG);
	assert.deepEqual(s.port.calls.slice(before), [], "no Telegram call at all: no typing, no draft, no error, no file");
});

test("escalate interrupted after its commit, before the tool result: after a restart pi has it once", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const report = "[Staff → pi, re srv:host:3] нужен владелец";
	const steps = {
		"[infra] эскалация": () => toolCall("escalate", { about: "srv:host:3", text: "нужен владелец" }),
	};
	const faux = newFaux();
	faux.setResponses(always(echo(steps)));
	let committed = false;
	escalateTestHooks.afterCommit = (context) => {
		committed = true;
		return blockUntilAborted(context.abortSignal);
	};
	cleanups.push(async () => {
		escalateTestHooks.afterCommit = undefined;
	});
	const first = await setup(faux, { dir, port });
	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:host:3",
		text: "[infra] эскалация",
		token: first.tokens["host-watch"],
	});
	await waitFor(() => committed && port.textsIn(CHAT).includes(`pi: ${report}`), { what: "esc admitted and answered" });
	await first.t.close();
	escalateTestHooks.afterCommit = undefined;

	const again = newFaux();
	again.setResponses(always(echo(steps)));
	const second = await setup(again, { dir, port, restart: true });
	const shId = await second.lanes.shConversation();
	await waitFor(async () => (await second.t.agent.harness.snapshot(LiveDoc, shId, BG))?.run === undefined, {
		what: "the staff lane run finished after the restart",
	});
	await second.t.agent.harness.waitForIdle(BG);
	assert.equal(seen.filter((x) => x === report).length, 1, "pi was given the report once");
	assert.equal(port.textsIn(CHAT).filter((x) => x === `pi: ${report}`).length, 1);
});
