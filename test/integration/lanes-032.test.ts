import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type Message,
} from "@earendil-works/pi-ai";
import { type ConversationId, type Harness, LiveDoc, type TaskId, UserEntry } from "@earendil-works/pi-durable";
import { main as intakeMain } from "../../src/cli/pi-intake.ts";
import { LaneAuthError, readTokenFile } from "../../src/lanes/auth.ts";
import { LaneLedger } from "../../src/lanes/docs.ts";
import { LaneError, type Lanes } from "../../src/lanes/lanes.ts";
import { HELPER_TASK } from "../../src/plugins/helper-task.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { gate, lastLaneUserBody, textOf, toolCall, untilAborted } from "../helpers/faux-steps.ts";
import { TEST_SOURCES } from "../helpers/lane-sources.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function writeToken(path: string, secret: string, mode = 0o600): Promise<void> {
	await writeFile(path, `${secret}\n`, { mode });
	await chmod(path, mode);
}

async function feedIntake(text: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(env)) {
		saved[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	const stdin = process.stdin;
	Object.defineProperty(process, "stdin", { value: Readable.from([Buffer.from(text)]), configurable: true });
	try {
		return await intakeMain(args);
	} finally {
		Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

function always(factory: FauxResponseFactory, count = 60): FauxResponseFactory[] {
	return Array.from({ length: count }, () => factory);
}

function toolNames(messages: readonly Message[]): string[] {
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names];
}

function systemText(messages: readonly Message[]): string {
	return messages
		.filter((m) => m.role === "system")
		.flatMap((m) => {
			const base = typeof m.content === "string" ? [m.content] : [];
			const sections = m.sections ? Object.values(m.sections).filter((v): v is string => typeof v === "string") : [];
			return [...base, ...sections];
		})
		.join("\n");
}

function lastToolResult(messages: readonly Message[]): { isError: boolean; text: string } | undefined {
	const last = messages.at(-1);
	if (last === undefined || last.role !== "toolResult") return undefined;
	return { isError: last.isError, text: textOf(last) };
}

function readLines(path: string): string[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.length > 0);
}

async function childConversations(harness: Harness): Promise<number[]> {
	const page = await harness.commit((tx) => tx.scanConversations({}, 100), BG);
	return page.items.filter((record) => record.owner !== undefined).map((record) => record.id as number);
}

type SetupResult = {
	t: TestAgent;
	port: FakeTelegram;
	lanes: Lanes;
	dir: string;
	shWorkdir: string;
	socket: string;
	allowPath: string;
	tokens: Record<string, string>;
	tokenFiles: Record<string, string>;
};

async function setup(
	faux: FauxProviderHandle,
	o: {
		dir?: string;
		port?: FakeTelegram;
		restart?: boolean;
		plugins?: string;
		shWorkdir?: string;
		now?: () => number;
		extraEnv?: Record<string, string>;
	} = {},
): Promise<SetupResult> {
	const made = o.dir === undefined ? await tempDir() : undefined;
	const dir = o.dir ?? made?.dir ?? "";
	const shWorkdir = o.shWorkdir ?? join(dir, "sh-work");
	await mkdir(shWorkdir, { recursive: true });
	const socket = join(dir, "intake.sock");
	const allowPath = join(dir, "lanes.json");
	const tokens: Record<string, string> = {
		"host-watch": "secret-host-watch-032",
		"client-watch": "secret-client-watch-032",
		"money-watch": "secret-money-watch-032",
	};
	const tokenFiles: Record<string, string> = {};
	const producers: Record<string, { tokenFile: string }> = {};
	for (const [src, secret] of Object.entries(tokens)) {
		const file = join(dir, `${src}.token`);
		await writeToken(file, secret, 0o600);
		tokenFiles[src] = file;
		producers[src] = { tokenFile: file };
	}
	await writeFile(
		allowPath,
		JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*", "client", "money"], producers }),
	);
	const env: Record<string, string> = {
		PI_LANES: "1",
		PI_LANES_SOCKET: socket,
		PI_LANES_ALLOW: allowPath,
		PI_LANES_SH_WORKDIR: shWorkdir,
		PI_LANES_STUCK_MIN: "30",
		...(o.extraEnv ?? {}),
	};
	const port = o.port ?? new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: o.plugins ? { PI_PLUGINS: o.plugins } : undefined,
		deps: { pluginEnv: env, ...(o.now ? { now: o.now } : {}) },
	});
	const lanes = t.agent.lanes;
	assert.ok(lanes, "lanes must be enabled");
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
		await waitFor(() => port.textsIn(CHAT).includes("pi: привет"), { what: "pi initial greeting" });
	}
	return { t: { ...t, close }, port, lanes, dir, shWorkdir, socket, allowPath, tokens, tokenFiles };
}

// --- Finding 1 (P1): Action intent key must not depend on the last-50 entries window ---

test("Finding 1A: staff-lane external action intent survives 51 passive entries after restart (no double effect)", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "effect-51.log");
	const cmd = `printf 'applied\\n' >> ${JSON.stringify(effectLog)}`;

	const afterAction = gate();
	const faux1 = newFaux();
	let firstStage = 0;
	faux1.setResponses(
		always((context, options, state, model) => {
			const user = lastLaneUserBody(context.messages);
			if (!user.startsWith("[infra")) return fauxAssistantMessage(`pi: ${user}`);
			const tool = lastToolResult(context.messages);
			if (tool === undefined && firstStage === 0) {
				firstStage = 1;
				return toolCall("bash", { command: cmd });
			}
			afterAction.open();
			return untilAborted(context, options, state, model);
		}),
	);

	const first = await setup(faux1, { dir, port });
	await first.t.agent.harness.waitForIdle(BG);
	const tgBefore = port.calls.length;

	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:ext51:1",
		text: "[infra] применить внешнее действие (51)",
		token: first.tokens["host-watch"],
	});
	await afterAction.promise;
	assert.deepEqual(readLines(effectLog), ["applied"]);

	const stopped = await first.lanes.stopStaff(BG);
	assert.equal(stopped.stopped, true);
	await first.t.close();

	let blockedResult: { isError: boolean; text: string } | undefined;
	let retryStep = 0;
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			const tool = lastToolResult(context.messages);
			if (tool !== undefined && retryStep > 0) {
				blockedResult = tool;
				return fauxAssistantMessage("sh: skipped duplicate");
			}
			retryStep += 1;
			return toolCall("bash", { command: cmd });
		}),
	);

	const second = await setup(faux2, { dir, port, restart: true });
	const shId = await second.lanes.shConversation();
	const sh = await second.t.agent.harness.conversation(shId, BG);
	for (let i = 0; i < 51; i++) {
		await sh?.submit(
			{
				type: "write",
				requestId: `passive:${i}`,
				entry: {
					kind: UserEntry.kind,
					model: [{ role: "user", content: "[/stop]", timestamp: Date.now() }],
				},
			},
			BG,
		);
	}
	await sh?.submit({ type: "continue" }, BG);
	await waitFor(() => blockedResult !== undefined, { what: "duplicate action settled after 51 passive entries" });
	await second.t.agent.harness.waitForIdle(BG);

	assert.equal(blockedResult?.isError, true, "duplicate external action must be blocked even after 51 passive entries");
	assert.match(blockedResult?.text ?? "", /already recorded/i);
	assert.deepEqual(readLines(effectLog), ["applied"], "external effect must execute only once");
	assert.deepEqual(
		port.calls.slice(tgBefore).filter((c) => c.method !== "setMyCommands"),
		[],
		"0 Telegram calls",
	);
});

test("Finding 1B: staff-lane helper keeps originating input intent scope after parent processes a newer independent input", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "helper-drift.log");
	const cmd = `printf 'helper-once\\n' >> ${JSON.stringify(effectLog)}`;

	const helperBashDone = gate();
	const releaseHelperAnswer = gate();
	const secondInputDone = gate();
	const helperReportHandled = gate();
	let repeatResult: { isError: boolean; text: string } | undefined;
	let reportStep = 0;

	const onChild: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) === undefined) return toolCall("bash", { command: cmd });
		helperBashDone.open();
		return (async () => {
			await releaseHelperAnswer.promise;
			return fauxAssistantMessage("helper done");
		})();
	};
	const onReport: FauxResponseFactory = (context) => {
		const tool = lastToolResult(context.messages);
		if (tool !== undefined && reportStep > 0) {
			repeatResult = tool;
			helperReportHandled.open();
			return fauxAssistantMessage("sh: saw blocked duplicate");
		}
		reportStep += 1;
		return toolCall("bash", { command: cmd });
	};
	const onParent: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (user === "[infra] input one") {
			return lastToolResult(context.messages) === undefined
				? toolCall("helper", { task: "run bash once" })
				: fauxAssistantMessage("sh: started helper for input one");
		}
		if (user === "[infra] input two") {
			secondInputDone.open();
			return fauxAssistantMessage("sh: handled independent input two");
		}
		if (user.startsWith("[helper ")) return onReport(context, options, state, model);
		return fauxAssistantMessage(`pi: ${user}`);
	};
	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) =>
			toolNames(context.messages).includes("helper")
				? onParent(context, options, state, model)
				: onChild(context, options, state, model),
		),
	);

	const s = await setup(faux, { dir, port, plugins: "helpers" });
	cleanups.push(async () => releaseHelperAnswer.open());

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:drift:1",
		text: "[infra] input one",
		token: s.tokens["host-watch"],
	});
	await helperBashDone.promise;
	assert.deepEqual(readLines(effectLog), ["helper-once"]);
	await s.t.agent.harness.waitForIdle(BG);

	// Independent second input runs and finishes in staff-lane while helper from input one is still in flight.
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:drift:2",
		text: "[infra] input two",
		token: s.tokens["host-watch"],
	});
	await secondInputDone.promise;
	await s.t.agent.harness.waitForIdle(BG);

	// Now let helper finish and report back to staff-lane; staff-lane tries to repeat the same bash on the report.
	releaseHelperAnswer.open();
	await helperReportHandled.promise;
	await s.t.agent.harness.waitForIdle(BG);

	assert.equal(
		repeatResult?.isError,
		true,
		"repeating helper's bash on its report must be blocked under input one scope",
	);
	assert.deepEqual(readLines(effectLog), ["helper-once"], "helper side effect must execute only once");

	// Meanwhile, an unrelated new input three running the same bash command MUST be allowed (distinct scope).
	let inputThreeTool: { isError: boolean; text: string } | undefined;
	const inputThreeDone = gate();
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			const tool = lastToolResult(context.messages);
			if (tool !== undefined) {
				inputThreeTool = tool;
				inputThreeDone.open();
				return fauxAssistantMessage("sh: input three done");
			}
			return toolCall("bash", { command: cmd });
		}),
	);
	await s.t.close();
	const s2 = await setup(faux2, { dir, port, restart: true, plugins: "helpers" });
	await s2.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:drift:3",
		text: "[infra] input three",
		token: s2.tokens["host-watch"],
	});
	await inputThreeDone.promise;
	await s2.t.agent.harness.waitForIdle(BG);
	assert.equal(inputThreeTool?.isError, false, "independent input three must not collide with input one's intent");
	assert.deepEqual(readLines(effectLog), ["helper-once", "helper-once"]);
});

test("Finding 1C: unbound staff-lane input fails closed before executing external effect", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "unbound-effect.log");
	const cmd = `printf 'should-not-run\\n' >> ${JSON.stringify(effectLog)}`;

	let toolResult: { isError: boolean; text: string } | undefined;
	const settled = gate();
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			if (user === "привет") return fauxAssistantMessage("pi: привет");
			const tool = lastToolResult(context.messages);
			if (tool !== undefined) {
				toolResult = tool;
				settled.open();
				return fauxAssistantMessage("sh: refused unbound action");
			}
			return toolCall("bash", { command: cmd });
		}),
	);

	const s = await setup(faux, { dir, port });
	const shId = await s.lanes.shConversation();
	const sh = await s.t.agent.harness.conversation(shId, BG);
	await sh?.submit({ type: "input", content: "[infra] raw unbound input", requestId: "raw-unbound-1" }, BG);
	await settled.promise;
	await s.t.agent.harness.waitForIdle(BG);

	assert.equal(toolResult?.isError, true, "unbound staff-lane input must fail closed before external action");
	assert.match(toolResult?.text ?? "", /missing durable Staff input binding/i);
	assert.deepEqual(readLines(effectLog), [], "no side effect when durable binding is missing");
});

// --- Finding 2 (P1): src-scoped intake keys, conflict detection, reserved internal prefixes, legacy migration ---

test("Finding 2A: two producers with the same request.id are admitted independently; protected input is delivered", async () => {
	const seen: string[] = [];
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			seen.push(user);
			return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
		}),
	);
	const s = await setup(faux);
	const id = "event:42";
	const first = await s.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id,
		text: "[infra] first producer",
		token: s.tokens["host-watch"],
	});
	const second = await s.lanes.admit({
		src: "money-watch",
		cls: "money",
		id,
		text: "second producer payment",
		token: s.tokens["money-watch"],
	});
	assert.deepEqual(first, { status: "admitted", lane: "sh" });
	assert.deepEqual(second, { status: "admitted", lane: "pi" });
	await waitFor(() => s.port.textsIn(CHAT).includes("pi: second producer payment"), {
		what: "protected money-watch input delivered to pi",
	});
	await s.t.agent.harness.waitForIdle(BG);
	assert.equal(seen.includes("[infra] first producer"), true);
	assert.equal(seen.includes("second producer payment"), true);
});

test("Finding 2B: same src and id with different passport or body returns conflict (not known) and exits 65 in CLI", async () => {
	const faux = newFaux();
	faux.setResponses(always((context) => fauxAssistantMessage(`pi: ${lastLaneUserBody(context.messages)}`)));
	const s = await setup(faux);
	const base = {
		src: "host-watch",
		cls: "infra.disk",
		id: "srv:conflict:1",
		text: "[infra] original body",
		token: s.tokens["host-watch"],
	};
	assert.deepEqual(await s.lanes.admit(base), { status: "admitted", lane: "sh" });
	// Identical repeat is still known.
	assert.deepEqual(await s.lanes.admit(base), { status: "known", lane: "sh" });
	// Same src+id with different body -> explicit conflict!
	await assert.rejects(
		s.lanes.admit({ ...base, text: "[infra] mutated body" }),
		(err: unknown) => err instanceof LaneError && /conflict/i.test(err.message),
		"changed body must raise conflict",
	);
	// Same src+id with different class -> explicit conflict!
	await assert.rejects(
		s.lanes.admit({ ...base, cls: "infra.load" }),
		(err: unknown) => err instanceof LaneError && /conflict/i.test(err.message),
		"changed class must raise conflict",
	);
	// CLI must exit 65 (not 0) on conflict!
	const cliCode = await feedIntake(
		"[infra] mutated via cli",
		[
			"--src",
			"host-watch",
			"--cls",
			"infra.disk",
			"--id",
			"srv:conflict:1",
			"--token-file",
			s.tokenFiles["host-watch"] ?? "",
		],
		{ PI_LANES_SOCKET: s.socket, PI_INTAKE_TOKEN_FILE: undefined },
	);
	assert.equal(cliCode, 65, "CLI must exit 65 on conflict, never 0");
});

test("Finding 2C: legacy ledger records migrate by stored src; reserved internal prefixes are rejected", async () => {
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
		}),
	);
	const s = await setup(faux);

	// Seed a legacy 0.3.1 bare-id LaneLedger record owned by host-watch.
	await s.t.agent.harness.commit(async (tx) => {
		const rec = await tx.doc(LaneLedger, "legacy:event:99", null);
		Object.assign(rec, { lane: "sh", cls: "infra.disk", src: "host-watch", at: Date.now() - 1000 });
	}, BG);

	// Repeat by the SAME src (`host-watch`) with matching cls matches legacy record -> known + migrated.
	assert.deepEqual(
		await s.lanes.admit({
			src: "host-watch",
			cls: "infra.disk",
			id: "legacy:event:99",
			text: "[infra] retry legacy",
			token: s.tokens["host-watch"],
		}),
		{ status: "known", lane: "sh" },
	);
	// Repeat by SAME src with DIFFERENT cls conflicts!
	await assert.rejects(
		s.lanes.admit({
			src: "host-watch",
			cls: "infra.load",
			id: "legacy:event:99",
			text: "[infra] retry legacy wrong cls",
			token: s.tokens["host-watch"],
		}),
		(err: unknown) => err instanceof LaneError && /conflict/i.test(err.message),
	);
	// Different producer (`money-watch`) using the SAME bare id is NOT blocked by host-watch's legacy record!
	const money = await s.lanes.admit({
		src: "money-watch",
		cls: "money",
		id: "legacy:event:99",
		text: "money-watch same id as legacy",
		token: s.tokens["money-watch"],
	});
	assert.deepEqual(money, { status: "admitted", lane: "pi" });
	await waitFor(() => s.port.textsIn(CHAT).includes("pi: money-watch same id as legacy"), {
		what: "money-watch admitted despite legacy record from host-watch",
	});

	// Reserved internal id prefixes must be refused for external producers.
	for (const badId of ["esc:foo", "stuck:sh:1", "internal:x", "stop:sh:1", "helper-report:h1"]) {
		await assert.rejects(
			s.lanes.admit({
				src: "host-watch",
				cls: "infra.disk",
				id: badId,
				text: "[infra] spoofed internal key",
				token: s.tokens["host-watch"],
			}),
			LaneError,
			`reserved prefix ${badId} must be refused`,
		);
	}
});

// --- Finding 3 (P1): /stop sh and Lanes.stopStaff() must cancel active staff-lane helpers before confirming ---

test("Finding 3A: /stop sh cancels active staff-lane helper before confirming, blocks post-stop effect, suppresses wake, keeps queued inputs", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "post-stop.log");
	const cmd = `printf 'post-stop\\n' >> ${JSON.stringify(effectLog)}`;

	const childEntered = gate();
	const childRelease = gate();
	const parentHolding = gate();
	const queuedInputHandled = gate();
	let helperRewokeSh = false;

	const onChild: FauxResponseFactory = (_context, options) => {
		childEntered.open();
		return new Promise((resolve) => {
			const onAbort = () =>
				resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" }));
			if (options?.signal?.aborted === true) return onAbort();
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			void childRelease.promise.then(() => {
				if (options?.signal?.aborted !== true) resolve(toolCall("bash", { command: cmd }));
			});
		});
	};
	const onParent: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (user.startsWith("[helper ")) {
			helperRewokeSh = true;
			return fauxAssistantMessage("sh: should not have been woken by cancelled helper");
		}
		if (user === "[infra] parent with helper") {
			if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "do post-stop work" });
			parentHolding.open();
			return untilAborted(context, options, state, model);
		}
		if (user === "[infra] independent queued input") {
			queuedInputHandled.open();
			return fauxAssistantMessage("sh: queued input ok");
		}
		return fauxAssistantMessage(`pi: ${user}`);
	};
	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) =>
			toolNames(context.messages).includes("helper")
				? onParent(context, options, state, model)
				: onChild(context, options, state, model),
		),
	);

	const s = await setup(faux, { dir, port, plugins: "helpers" });
	cleanups.push(async () => childRelease.open());

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:stophelper:1",
		text: "[infra] parent with helper",
		token: s.tokens["host-watch"],
	});
	await Promise.all([childEntered.promise, parentHolding.promise]);

	// Queue a second independent input behind the held run.
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:stophelper:2",
		text: "[infra] independent queued input",
		token: s.tokens["host-watch"],
	});

	const children = await childConversations(s.t.agent.harness);
	assert.equal(children.length, 1);
	const childId = children[0] as never;

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "/stop sh confirmation",
	});

	// Immediately upon confirmation, the helper's run MUST already be stopped!
	const childLiveAfterConfirm = (await s.t.agent.harness.snapshot(LiveDoc, childId, BG))?.run;
	assert.equal(childLiveAfterConfirm, undefined, "helper must already be stopped before /stop sh confirms");

	// Opening the gate afterwards must produce no post-stop side effect and must not re-wake staff-lane.
	childRelease.open();
	await queuedInputHandled.promise;
	await s.t.agent.harness.waitForIdle(BG);

	assert.deepEqual(readLines(effectLog), [], "cancelled helper must not execute post-stop effect");
	assert.equal(helperRewokeSh, false, "cancelled helper report must not re-wake staff-lane");
});

test("Finding 3B: Lanes.stopStaff() cancels an in-flight staff-lane helper even when parent turn already finished (0 Telegram calls)", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "post-stop-idle-parent.log");
	const cmd = `printf 'post-stop\\n' >> ${JSON.stringify(effectLog)}`;

	const childEntered = gate();
	const childRelease = gate();
	let helperRewokeSh = false;

	const faux = newFaux();
	faux.setResponses(
		always((context, options) => {
			if (!toolNames(context.messages).includes("helper")) {
				childEntered.open();
				return new Promise((resolve) => {
					const onAbort = () =>
						resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" }));
					if (options?.signal?.aborted === true) return onAbort();
					options?.signal?.addEventListener("abort", onAbort, { once: true });
					void childRelease.promise.then(() => {
						if (options?.signal?.aborted !== true) resolve(toolCall("bash", { command: cmd }));
					});
				});
			}
			const user = lastLaneUserBody(context.messages);
			if (user.startsWith("[helper ")) {
				helperRewokeSh = true;
				return fauxAssistantMessage("sh: woken unexpectedly");
			}
			if (user === "[infra] fire and wait") {
				if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "slow helper" });
				return fauxAssistantMessage("sh: launched helper");
			}
			return fauxAssistantMessage(`pi: ${user}`);
		}),
	);

	const s = await setup(faux, { dir, port, plugins: "helpers" });
	cleanups.push(async () => childRelease.open());
	await s.t.agent.harness.waitForIdle(BG);
	const tgBefore = port.calls.length;

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:stophelper:idle1",
		text: "[infra] fire and wait",
		token: s.tokens["host-watch"],
	});
	await childEntered.promise;
	// Wait for parent turn to finish while helper is still running in background.
	const shId = await s.lanes.shConversation();
	await waitFor(async () => (await s.t.agent.harness.snapshot(LiveDoc, shId, BG))?.run === undefined, {
		what: "parent staff-lane turn finished",
	});

	const children = await childConversations(s.t.agent.harness);
	const childId = children[0] as never;
	assert.notEqual((await s.t.agent.harness.snapshot(LiveDoc, childId, BG))?.run, undefined, "helper is still active");

	const stopped = await s.lanes.stopStaff(BG);
	assert.equal(stopped.stopped, true, "stopStaff must stop active background helper");
	assert.equal(
		(await s.t.agent.harness.snapshot(LiveDoc, childId, BG))?.run,
		undefined,
		"helper stopped before return",
	);

	childRelease.open();
	await s.t.agent.harness.waitForIdle(BG);
	assert.deepEqual(readLines(effectLog), []);
	assert.equal(helperRewokeSh, false);
	assert.deepEqual(port.calls.slice(tgBefore), [], "0 Telegram calls");
});

// --- Finding 4 (P1): Socket message shape validation, size limit, receive timeout, safe stop ---

function sendRawSocket(socketPath: string, payload: string, timeoutMs = 1500): Promise<string | "timeout"> {
	return new Promise((resolve) => {
		let data = "";
		let done = false;
		const finish = (value: string | "timeout") => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			sock.destroy();
			resolve(value);
		};
		const sock = connect(socketPath, () => {
			if (payload.length > 0) sock.write(payload);
		});
		const timer = setTimeout(() => finish("timeout"), timeoutMs);
		sock.setEncoding("utf8");
		sock.on("data", (chunk: string) => {
			data += chunk;
			const nl = data.indexOf("\n");
			if (nl >= 0) finish(data.slice(0, nl));
		});
		sock.on("end", () => finish(data.trim()));
		sock.on("error", () => finish(data.trim()));
	});
}

test("Finding 4A: non-object JSON socket messages (null, array, number, string, boolean, invalid json) return safe error with 0 unhandledRejections", async () => {
	const faux = newFaux();
	faux.setResponses(always((context) => fauxAssistantMessage(`pi: ${lastLaneUserBody(context.messages)}`)));
	const s = await setup(faux);

	const unhandled: unknown[] = [];
	const onRejection = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onRejection);
	try {
		const payloads = ["null", "[]", "42", '"just a string"', "true", "{not-json"];
		for (const raw of payloads) {
			const reply = await sendRawSocket(s.socket, `${raw}\n`, 800);
			assert.notEqual(reply, "timeout", `payload ${raw} must receive an error reply instead of hanging/crashing`);
			const parsed = JSON.parse(reply) as { ok?: unknown; error?: unknown };
			assert.equal(parsed.ok, false, `payload ${raw} must return ok:false`);
			assert.equal(typeof parsed.error, "string", `payload ${raw} must return error string`);
		}
		// Allow any microtasks to flush so unhandledRejection would fire if present.
		await new Promise((r) => setTimeout(r, 30));
		assert.deepEqual(unhandled, [], "malformed socket messages must never cause unhandledRejection");

		// Engine socket must remain healthy and accept a valid request afterwards.
		const ok = await s.lanes.admit({
			src: "host-watch",
			cls: "infra.disk",
			id: "srv:after-bad-json:1",
			text: "[infra] still alive",
			token: s.tokens["host-watch"],
		});
		assert.deepEqual(ok, { status: "admitted", lane: "sh" });
	} finally {
		process.off("unhandledRejection", onRejection);
	}
});

test("Finding 4B: overlong line without newline is rejected, incomplete connection times out, and lanes.stop() does not hang on open sockets", async () => {
	const faux = newFaux();
	faux.setResponses(always((context) => fauxAssistantMessage(`pi: ${lastLaneUserBody(context.messages)}`)));
	const s = await setup(faux, {
		extraEnv: {
			PI_LANES_MAX_LINE_BYTES: "256",
			PI_LANES_SOCKET_TIMEOUT_MS: "120",
		},
	});

	// Overlong payload WITHOUT any newline must be rejected immediately (not buffered unboundedly).
	const overlongReply = await sendRawSocket(s.socket, "x".repeat(512), 800);
	assert.notEqual(overlongReply, "timeout", "overlong payload without newline must be rejected immediately");
	const parsedOverlong = JSON.parse(overlongReply) as { ok?: unknown; error?: unknown };
	assert.equal(parsedOverlong.ok, false);
	assert.match(String(parsedOverlong.error), /too large/i);

	// Partial payload with no newline must time out cleanly within receive timeout.
	const timeoutReply = await sendRawSocket(s.socket, '{"op":"admit"', 800);
	assert.notEqual(timeoutReply, "timeout", "incomplete payload must receive server timeout reply");
	const parsedTimeout = JSON.parse(timeoutReply) as { ok?: unknown; error?: unknown };
	assert.equal(parsedTimeout.ok, false);
	assert.match(String(parsedTimeout.error), /timeout/i);

	// Open idle socket must NOT hang lanes.stop().
	const idleSock = connect(s.socket);
	await new Promise<void>((resolve) => idleSock.once("connect", () => resolve()));
	const started = Date.now();
	await s.t.close();
	const elapsed = Date.now() - started;
	idleSock.destroy();
	assert.equal(elapsed < 2000, true, `lanes.stop() must not hang on open sockets (took ${elapsed}ms)`);
});

// --- Finding 6 (P2): O_NOFOLLOW + fstat (type, mode 0o7777, owner) on the same fd in server and CLI ---

test("Finding 6: readTokenFile and pi-intake CLI enforce O_NOFOLLOW and fstat type, mode (07777) and owner", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);

	const goodFile = join(dir, "good.token");
	await writeToken(goodFile, "my-secret-token", 0o600);
	const linkFile = join(dir, "link.token");
	await symlink(goodFile, linkFile);
	const looseFile = join(dir, "loose.token");
	await writeToken(looseFile, "my-secret-token", 0o644);
	const stickyFile = join(dir, "sticky.token");
	await writeToken(stickyFile, "my-secret-token", 0o1600);
	const subDir = join(dir, "dir.token");
	await mkdir(subDir);

	// Server-side readTokenFile checks on opened fd.
	assert.equal(readTokenFile(goodFile), "my-secret-token");
	assert.throws(() => readTokenFile(linkFile), LaneAuthError, "symlink must be refused");
	assert.throws(() => readTokenFile(looseFile), LaneAuthError, "0644 mode must be refused");
	assert.throws(() => readTokenFile(stickyFile), LaneAuthError, "special mode bits (01600) must be refused");
	assert.throws(() => readTokenFile(subDir), LaneAuthError, "directory must be refused");
	const wrongUid = (process.getuid?.() ?? 1000) + 1;
	assert.throws(
		() => readTokenFile(goodFile, { expectedUid: wrongUid }),
		(err: unknown) => err instanceof LaneAuthError && /owner|uid/i.test(err.message),
		"mismatched file owner must be refused via fstat",
	);

	// CLI-side pi-intake checks BEFORE touching socket (missing socket yields 75 if CLI accepted the file).
	const missingSocketEnv = { PI_LANES_SOCKET: join(dir, "missing.sock"), PI_INTAKE_TOKEN_FILE: undefined };
	const baseArgs = ["--src", "host-watch", "--cls", "infra.disk", "--id", "srv:cli-fstat:1"];

	const cliLink = await feedIntake("[infra] test", [...baseArgs, "--token-file", linkFile], missingSocketEnv);
	assert.equal(cliLink, 77, "CLI must reject symlink token file with exit 77");

	const cliLoose = await feedIntake("[infra] test", [...baseArgs, "--token-file", looseFile], missingSocketEnv);
	assert.equal(cliLoose, 77, "CLI must reject 0644 token file with exit 77");

	const cliGood = await feedIntake("[infra] test", [...baseArgs, "--token-file", goodFile], missingSocketEnv);
	assert.equal(cliGood, 75, "CLI accepts valid 0600 regular file and proceeds to socket");
});

// --- Finding 8 (P2): staff-lane helper ownership by stored owner & termination on PI_LANES_SH_WORKDIR change ---

test("Finding 8: changing PI_LANES_SH_WORKDIR terminates active staff-lane helper with recorded reason before resuming old cwd/instructions", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const shWork1 = join(dir, "sh-work-1");
	const shWork2 = join(dir, "sh-work-2");
	await mkdir(shWork1, { recursive: true });
	await mkdir(shWork2, { recursive: true });
	await writeFile(join(shWork1, "AGENTS.md"), "OLD_STAFF_RULES_MARKER\n");
	await writeFile(join(shWork2, "AGENTS.md"), "NEW_STAFF_RULES_MARKER\n");

	const effectLog = join(dir, "old-workdir-effect.log");
	const childWaiting = gate();

	// Run 1 with shWork1: staff-lane starts a helper which pauses inside model call before any effect.
	const faux1 = newFaux();
	faux1.setResponses(
		always((context, options, state, model) => {
			if (!toolNames(context.messages).includes("helper")) {
				childWaiting.open();
				return untilAborted(context, options, state, model);
			}
			const user = lastLaneUserBody(context.messages);
			if (user === "[infra] start helper in work1") {
				if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "work in old dir" });
				return fauxAssistantMessage("sh: launched helper");
			}
			return fauxAssistantMessage(`pi: ${user}`);
		}),
	);

	const first = await setup(faux1, { dir, port, plugins: "helpers", shWorkdir: shWork1 });
	await writeFile(join(dir, "work", "AGENTS.md"), "PI_SECRET_RULES_MARKER\n");
	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:wdchange:1",
		text: "[infra] start helper in work1",
		token: first.tokens["host-watch"],
	});
	await childWaiting.promise;

	const shId = await first.lanes.shConversation();
	const helperTasksBefore = await first.t.agent.harness.commit(
		(tx) => tx.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 20),
		BG,
	);
	assert.equal(helperTasksBefore.items.length, 1);
	const helperTaskId = helperTasksBefore.items[0]?.id as TaskId;
	const childrenBefore = await childConversations(first.t.agent.harness);
	assert.equal(childrenBefore.length, 1);
	const oldChildId = childrenBefore[0] as ConversationId;
	await first.t.close();

	// Run 2 with shWork2: old helper MUST NOT resume model calls or bash effects with shWork1!
	let resumedOldChildModelCalls = 0;
	let newHelperPrompt = "";
	const newHelperDone = gate();
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			if (!toolNames(context.messages).includes("helper")) {
				const user = lastLaneUserBody(context.messages);
				if (user === "work in old dir") {
					resumedOldChildModelCalls += 1;
					return toolCall("bash", { command: `printf 'resumed-old\\n' >> ${JSON.stringify(effectLog)}` });
				}
				newHelperPrompt = systemText(context.messages);
				newHelperDone.open();
				return fauxAssistantMessage("new helper done");
			}
			const user = lastLaneUserBody(context.messages);
			if (user === "[infra] start helper in work2") {
				if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "work in new dir" });
				return fauxAssistantMessage("sh: launched new helper");
			}
			return fauxAssistantMessage(`sh: ${user}`);
		}),
	);

	const second = await setup(faux2, { dir, port, restart: true, plugins: "helpers", shWorkdir: shWork2 });
	const settledHelper = await second.t.agent.harness.waitForTask(helperTaskId, BG);
	await second.t.agent.harness.waitForIdle(BG);

	assert.equal(resumedOldChildModelCalls, 0, "old helper must NOT resume model requests after workdir change");
	assert.deepEqual(readLines(effectLog), [], "old helper must NOT execute effects after workdir change");
	assert.equal(settledHelper.state.outcome.status, "aborted", "old helper must be terminated as aborted");
	assert.match(
		settledHelper.state.outcome.status === "aborted" ? (settledHelper.state.outcome.reason ?? "") : "",
		/PI_LANES_SH_WORKDIR/i,
		"termination reason must be recorded on the helper task outcome",
	);
	assert.match(
		second.t.logs.join("\n"),
		/lanes_helper_terminated_workdir_change/,
		"workdir change helper termination must be logged",
	);
	assert.equal((await second.t.agent.harness.snapshot(LiveDoc, oldChildId, BG))?.run, undefined);

	// staff-lane itself has updated cwd to shWork2, and a new helper uses shWork2 + NEW_STAFF_RULES_MARKER (never PI_SECRET).
	const shAgent = await (await second.t.agent.harness.conversation(shId, BG))?.agent(BG);
	assert.equal(shAgent?.cwd, shWork2);
	await second.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:wdchange:2",
		text: "[infra] start helper in work2",
		token: second.tokens["host-watch"],
	});
	await newHelperDone.promise;
	await second.t.agent.harness.waitForIdle(BG);
	assert.match(newHelperPrompt, /NEW_STAFF_RULES_MARKER/);
	assert.doesNotMatch(newHelperPrompt, /OLD_STAFF_RULES_MARKER/);
	assert.doesNotMatch(newHelperPrompt, /PI_SECRET_RULES_MARKER/);
});

// --- Finding 7 (P2): lanes.action-intent count/size metrics on startup + pruning only provably completed inputs ---

test("Finding 7: startup logs lanes.action-intent count and bytes; pruning retires only provably completed inputs", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const doneLog = join(dir, "prune-done.log");
	const stoppedLog = join(dir, "prune-stopped.log");
	const midLog = join(dir, "prune-mid.log");

	const doneFinished = gate();
	const stoppedAfterTool = gate();
	let stageDone = 0;
	let stageStopped = 0;

	const onDone: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) === undefined && stageDone === 0) {
			stageDone = 1;
			return toolCall("bash", { command: `printf 'done\\n' >> ${JSON.stringify(doneLog)}` });
		}
		doneFinished.open();
		return fauxAssistantMessage("sh: input done finished");
	};
	const onStopped: FauxResponseFactory = (context, options, state, model) => {
		if (lastToolResult(context.messages) === undefined && stageStopped === 0) {
			stageStopped = 1;
			return toolCall("bash", { command: `printf 'stopped\\n' >> ${JSON.stringify(stoppedLog)}` });
		}
		stoppedAfterTool.open();
		return untilAborted(context, options, state, model);
	};
	const faux1 = newFaux();
	faux1.setResponses(
		always((context, options, state, model) => {
			const user = lastLaneUserBody(context.messages);
			if (user === "[infra] input done") return onDone(context, options, state, model);
			if (user === "[infra] input stopped") return onStopped(context, options, state, model);
			if (user === "[infra] input mid") {
				return toolCall("bash", { command: `printf 'mid\\n' >> ${JSON.stringify(midLog)}; sleep 30` });
			}
			return fauxAssistantMessage(`pi: ${user}`);
		}),
	);

	const first = await setup(faux1, { dir, port });

	// 1. Provably completed input (action completed + submission done).
	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "srv:prune:done",
		text: "[infra] input done",
		token: first.tokens["host-watch"],
	});
	await doneFinished.promise;
	await first.t.agent.harness.waitForIdle(BG);

	// 2. Action completed, but input stopped by /stop sh (submission unanswered — NOT provably completed).
	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "srv:prune:stopped",
		text: "[infra] input stopped",
		token: first.tokens["host-watch"],
	});
	await stoppedAfterTool.promise;
	await first.lanes.stopStaff(BG);

	// 3. Action interrupted mid-flight by /stop sh (intent stays started — uncertain proof).
	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "srv:prune:mid",
		text: "[infra] input mid",
		token: first.tokens["host-watch"],
	});
	await waitFor(() => readLines(midLog).length === 1, { what: "mid action started" });
	await first.lanes.stopStaff(BG);
	await first.t.close();

	// Restart: startup log must include lanes.action-intent count and byte size.
	const faux2 = newFaux();
	faux2.setResponses(always((context) => fauxAssistantMessage(`sh: ${lastLaneUserBody(context.messages)}`)));
	const second = await setup(faux2, { dir, port, restart: true });

	const startedLine = second.t.logs.find((line) => line.includes("lanes_started"));
	assert.ok(startedLine, "lanes_started log entry must be emitted on startup");
	assert.match(startedLine, /\bactionIntentsCount=3\b/, "startup log must report 3 live action intents");
	const bytesMatch = startedLine.match(/\bactionIntentsBytes=(\d+)\b/);
	assert.ok(bytesMatch && Number(bytesMatch[1]) > 0, "startup log must report positive byte size of action intents");

	// Inspect and prune with minAgeMs=0: ONLY the provably completed input's intent may be retired.
	const beforeStats = await second.lanes.actionIntentStats(BG);
	assert.equal(beforeStats.count, 3);
	assert.equal(beforeStats.completed, 2);
	assert.equal(beforeStats.started, 1);

	const pruned = await second.lanes.pruneCompletedActionIntents({ minAgeMs: 0 }, BG);
	assert.equal(pruned, 1, "only the 1 provably completed input's intent may be retired");

	const afterStats = await second.lanes.actionIntentStats(BG);
	assert.equal(afterStats.count, 2, "stopped and mid-flight intents must remain preserved");
	assert.equal(afterStats.completed, 1, "stopped input's completed intent must stay preserved");
	assert.equal(afterStats.started, 1, "interrupted mid-flight intent must stay preserved");
	assert.equal(afterStats.bytes < beforeStats.bytes, true, "total bytes must decrease after retiring completed intent");
});
