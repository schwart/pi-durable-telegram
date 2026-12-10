import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type Message,
} from "@earendil-works/pi-ai";
import { type ConversationId, type Harness, LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { createSettings } from "../../src/agent/settings.ts";
import { LaneConflictError } from "../../src/lanes/auth.ts";
import { LaneLedger, LaneSubmissionScope } from "../../src/lanes/docs.ts";
import { resolveShRunBinding } from "../../src/lanes/intent.ts";
import type { Lanes } from "../../src/lanes/lanes.ts";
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

function always(factory: FauxResponseFactory, count = 80): FauxResponseFactory[] {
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

async function listHelperStatuses(harness: Harness, shId: ConversationId): Promise<string[]> {
	const page = await harness.commit((tx) => tx.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 100), BG);
	return page.items.map((t) => `${t.id}:${t.state.status}`);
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
		"host-watch": "secret-host-watch-033",
		"client-watch": "secret-client-watch-033",
		"money-watch": "secret-money-watch-033",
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

// --- N1 (P1): /stop sh must cancel ALL live staff-lane helpers across all phases (including prior-input) ---

type StopPhase = "prior-input" | "critic" | "idle-parent" | "in-bash" | "queued-report";

async function runStopPhaseScenario(phase: StopPhase): Promise<void> {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effect = join(dir, "effect.log");
	const goFile = join(dir, "go");
	const startedFile = join(dir, "bash-started");
	const childGate = gate();
	const childWaiting = gate();
	const parentHeld = gate();
	const parentIdleA = gate();
	let confirmed = false;
	const shSeenAfter: string[] = [];

	const postCmd = `printf 'post-stop\\n' >> ${JSON.stringify(effect)}`;
	const preCmd = `printf 'pre\\n' >> ${JSON.stringify(effect)}`;
	const bashWaitCmd = `touch ${JSON.stringify(startedFile)}; while [ ! -f ${JSON.stringify(goFile)} ]; do sleep 0.05; done; printf 'post-stop\\n' >> ${JSON.stringify(effect)}`;

	const onChild: FauxResponseFactory = (context, options) => {
		if (lastToolResult(context.messages) !== undefined) return fauxAssistantMessage("helper done");
		if (phase === "in-bash") return toolCall("bash", { command: bashWaitCmd });
		if (phase === "queued-report") return toolCall("bash", { command: preCmd });
		childWaiting.open();
		return new Promise((resolve) => {
			const onAbort = () =>
				resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" }));
			if (options?.signal?.aborted === true) return onAbort();
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			void childGate.promise.then(() => {
				if (options?.signal?.aborted !== true) resolve(toolCall("bash", { command: postCmd }));
			});
		});
	};

	const shouldFinishParent = phase === "idle-parent" || phase === "prior-input";
	const onStaff: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (confirmed) shSeenAfter.push(user);
		if (user.startsWith("[helper ")) return fauxAssistantMessage("sh: got report");
		if (user.startsWith("[infra B]")) {
			parentHeld.open();
			return untilAborted(context, options, state, model);
		}
		if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "do remediation" });
		if (shouldFinishParent) {
			parentIdleA.open();
			return fauxAssistantMessage("sh: waiting for helper");
		}
		parentHeld.open();
		return untilAborted(context, options, state, model);
	};

	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) => {
			if (!toolNames(context.messages).includes("helper")) return onChild(context, options, state, model);
			const user = lastLaneUserBody(context.messages);
			if (user.startsWith("[infra") || user.startsWith("[helper ")) return onStaff(context, options, state, model);
			return fauxAssistantMessage(`pi: ${user}`);
		}, 80),
	);

	const s = await setup(faux, { dir, port, plugins: "helpers" });
	cleanups.push(async () => {
		childGate.open();
		await writeFile(goFile, "").catch(() => undefined);
	});
	await s.t.agent.harness.waitForIdle(BG);
	const tgBefore = port.calls.length;

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: `n1:${phase}:A`,
		text: "[infra A] запусти помощника",
		token: s.tokens["host-watch"],
	});

	const shId = await s.lanes.shConversation();
	const h = s.t.agent.harness;

	if (phase === "critic") {
		await Promise.all([childWaiting.promise, parentHeld.promise]);
	} else if (phase === "idle-parent") {
		await Promise.all([childWaiting.promise, parentIdleA.promise]);
		await waitFor(async () => (await h.snapshot(LiveDoc, shId, BG))?.run === undefined, {
			what: "parent idle after input A",
		});
	} else if (phase === "in-bash") {
		await Promise.all([waitFor(() => existsSync(startedFile), { what: "bash started" }), parentHeld.promise]);
	} else if (phase === "queued-report") {
		await parentHeld.promise;
		await waitFor(() => readLines(effect).length === 1, { what: "pre effect" });
		await waitFor(async () => (await listHelperStatuses(h, shId)).every((st) => st.endsWith(":terminal")), {
			what: "helper finished and queued report",
		});
	} else if (phase === "prior-input") {
		await Promise.all([childWaiting.promise, parentIdleA.promise]);
		await waitFor(async () => (await h.snapshot(LiveDoc, shId, BG))?.run === undefined, {
			what: "parent idle after input A",
		});
		await s.lanes.admit({
			src: "host-watch",
			cls: "infra.load",
			id: `n1:${phase}:B`,
			text: "[infra B] другой вход",
			token: s.tokens["host-watch"],
		});
		await parentHeld.promise;
	}

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: `/stop sh confirmation (${phase})`,
	});
	confirmed = true;

	const helpersAtConfirm = await listHelperStatuses(h, shId);
	assert.ok(helpersAtConfirm.length > 0, `expected at least one helper (${phase})`);
	for (const st of helpersAtConfirm) {
		assert.ok(st.endsWith(":terminal"), `helper must be terminal before /stop sh confirms (${phase}): got ${st}`);
	}

	const children = await childConversations(h);
	for (const childId of children) {
		const childRun = (await h.snapshot(LiveDoc, childId as ConversationId, BG))?.run;
		assert.equal(childRun, undefined, `helper child run must be idle before /stop sh confirms (${phase})`);
	}

	childGate.open();
	await writeFile(goFile, "");
	await h.waitForIdle(BG);

	const expectedEffects = phase === "queued-report" ? ["pre"] : [];
	assert.deepEqual(readLines(effect), expectedEffects, `no post-stop effect allowed (${phase})`);
	assert.deepEqual(shSeenAfter, [], `staff-lane must not be woken after /stop sh (${phase})`);

	const tgCalls = port.calls.slice(tgBefore).filter((c) => c.method !== "setMyCommands");
	assert.equal(tgCalls.length, 1, `exactly 1 Telegram reply expected (${phase})`);
}

for (const phase of ["prior-input", "critic", "idle-parent", "in-bash", "queued-report"] as const) {
	test(`N1 (${phase}): /stop sh cancels staff-lane helper before confirmation, 0 post-stop effects, no re-wake`, () =>
		runStopPhaseScenario(phase));
}

// --- N2 (P2): /stop sh wait timeout with honest intermediate reply before final confirmation ---

test("N2: /stop sh sends intermediate progress reply after PI_LANES_STOP_TIMEOUT_MS when helper model ignores abort, then final confirmation", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effect = join(dir, "n2-effect.log");
	const postCmd = `printf 'post-stop\\n' >> ${JSON.stringify(effect)}`;

	const childWaiting = gate();
	const childGate = gate();
	const parentHeld = gate();
	let confirmed = false;
	const shSeenAfter: string[] = [];

	// Child faux model deliberately ignores abort signal (simulates unresponsive provider/network).
	const onChild: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) !== undefined) return fauxAssistantMessage("helper done");
		childWaiting.open();
		return (async () => {
			await childGate.promise;
			return toolCall("bash", { command: postCmd });
		})();
	};

	const onStaff: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (confirmed) shSeenAfter.push(user);
		if (user.startsWith("[helper ")) return fauxAssistantMessage("sh: got report");
		if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "unresponsive helper" });
		parentHeld.open();
		return untilAborted(context, options, state, model);
	};

	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) => {
			if (!toolNames(context.messages).includes("helper")) return onChild(context, options, state, model);
			const user = lastLaneUserBody(context.messages);
			if (user.startsWith("[infra") || user.startsWith("[helper ")) return onStaff(context, options, state, model);
			return fauxAssistantMessage(`pi: ${user}`);
		}, 80),
	);

	const s = await setup(faux, {
		dir,
		port,
		plugins: "helpers",
		extraEnv: { PI_LANES_STOP_TIMEOUT_MS: "150" },
	});
	cleanups.push(async () => childGate.open());
	await s.t.agent.harness.waitForIdle(BG);

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n2:unresponsive:1",
		text: "[infra] запусти неотзывчивого помощника",
		token: s.tokens["host-watch"],
	});
	await Promise.all([childWaiting.promise, parentHeld.promise]);

	const shId = await s.lanes.shConversation();
	const h = s.t.agent.harness;
	const helperTasks = await h.commit((tx) => tx.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 10), BG);
	assert.equal(helperTasks.items.length, 1);
	const helperId = helperTasks.items[0]?.id as number;

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));

	// Intermediate reply must arrive once PI_LANES_STOP_TIMEOUT_MS elapses while helper is still running.
	const expectedIntermediate = `Staff is stopping; helper h${helperId} is still finishing`;
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes(expectedIntermediate)), {
		what: "intermediate /stop sh progress reply",
		timeoutMs: 1500,
	});
	assert.equal(
		port.textsIn(CHAT).some((x) => x.includes("Staff stopped")),
		false,
		"final confirmation must NOT be sent while helper is still finishing",
	);

	// Channel stays responsive for pi while /stop sh waits for the hung helper.
	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "ping during stop"));
	await waitFor(() => port.textsIn(CHAT).includes("pi: ping during stop"), { what: "pi responsive during stop" });

	// Release the unresponsive child model; final confirmation must follow actual termination.
	childGate.open();
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "final /stop sh confirmation after helper completes",
	});
	confirmed = true;

	const helpersAtConfirm = await listHelperStatuses(h, shId);
	assert.deepEqual(helpersAtConfirm, [`${helperId}:terminal`]);
	for (const childId of await childConversations(h)) {
		assert.equal((await h.snapshot(LiveDoc, childId as ConversationId, BG))?.run, undefined);
	}

	await h.waitForIdle(BG);
	assert.deepEqual(readLines(effect), [], "aborted helper must not execute post-stop bash");
	assert.deepEqual(shSeenAfter, [], "staff-lane must not be re-woken after stop");

	const texts = port.textsIn(CHAT);
	const intermediateIdx = texts.findIndex((x) => x.includes(expectedIntermediate));
	const finalIdx = texts.findIndex((x) => x.includes("Staff stopped"));
	assert.ok(intermediateIdx >= 0 && finalIdx > intermediateIdx, "intermediate reply must precede final confirmation");
});

// --- N3 (P2): Migrated 0.3.0/0.3.1 ledger records without bodySha256 must detect body mismatch against saved body ---

test("N3: legacy 0.3.1 ledger record without bodySha256 rejects mutated body with conflict and backfills hash on match", async () => {
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
		}, 60),
	);
	const s = await setup(faux);
	const shId = await s.lanes.shConversation();
	const sh = await s.t.agent.harness.conversation(shId, BG);
	assert.ok(sh);

	// Simulate real 0.3.1 admissions (bare requestId + LaneLedger without bodySha256 or submissionId).
	await s.t.agent.harness.commit(async (tx) => {
		await sh.admit(tx, { type: "input", content: "[infra] old A", requestId: "ev:1", whenBusy: "followUp" });
		Object.assign(await tx.doc(LaneLedger, "ev:1", null), {
			lane: "sh",
			cls: "infra.disk",
			src: "host-watch",
			at: Date.now() - 1000,
		});
		await s.lanes.admitToPi(tx, "m:1", "[money] old C");
		Object.assign(await tx.doc(LaneLedger, "m:1", null), {
			lane: "pi",
			cls: "money",
			src: "money-watch",
			at: Date.now() - 1000,
		});
	}, BG);

	await waitFor(() => s.port.textsIn(CHAT).includes("pi: [money] old C"), { what: "legacy pi input answered" });
	await s.t.agent.harness.waitForIdle(BG);

	// 1. Mutated body against legacy sh record (before migration) must raise LaneConflictError.
	await assert.rejects(
		s.lanes.admit({
			src: "host-watch",
			cls: "infra.disk",
			id: "ev:1",
			text: "[infra] old A CHANGED",
			token: s.tokens["host-watch"],
		}),
		LaneConflictError,
		"mutated body on legacy sh record must conflict",
	);

	// 2. Exact body retry matches saved transcript body -> known sh, migrates & backfills bodySha256.
	assert.deepEqual(
		await s.lanes.admit({
			src: "host-watch",
			cls: "infra.disk",
			id: "ev:1",
			text: "[infra] old A",
			token: s.tokens["host-watch"],
		}),
		{ status: "known", lane: "sh" },
	);
	const migratedSh = await s.t.agent.harness.snapshot(LaneLedger, "in:host-watch:ev:1", BG);
	assert.ok(migratedSh?.bodySha256, "migrated record should backfill bodySha256 after verified match");

	// 3. Mutated body AFTER migration also raises LaneConflictError.
	await assert.rejects(
		s.lanes.admit({
			src: "host-watch",
			cls: "infra.disk",
			id: "ev:1",
			text: "[infra] old A CHANGED AGAIN",
			token: s.tokens["host-watch"],
		}),
		LaneConflictError,
		"mutated body after migration must conflict",
	);

	// 4. Same for legacy pi record: exact retry -> known pi, mutated body -> LaneConflictError.
	assert.deepEqual(
		await s.lanes.admit({
			src: "money-watch",
			cls: "money",
			id: "m:1",
			text: "[money] old C",
			token: s.tokens["money-watch"],
		}),
		{ status: "known", lane: "pi" },
	);
	await assert.rejects(
		s.lanes.admit({
			src: "money-watch",
			cls: "money",
			id: "m:1",
			text: "[money] old C CHANGED",
			token: s.tokens["money-watch"],
		}),
		LaneConflictError,
		"mutated body on legacy pi record must conflict",
	);
});

// --- Item 4: Batching / multi-input staff-lane runs and resolveShRunBinding ---

test("Item 4A: queued staff-lane inputs execute one-per-run without losing identical external actions or repeating stopped ones", async () => {
	assert.equal(
		createSettings().followUpMode,
		"one-at-a-time",
		"followUpMode must be explicitly pinned to one-at-a-time",
	);
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const effect = join(dir, "batch-effect.log");
	const cmd = `printf 'applied\\n' >> ${JSON.stringify(effect)}`;

	const firstActionDone = gate();
	const allHandled = gate();
	const observedInputCounts: number[] = [];
	const handledInputs: string[] = [];
	let currentUser: string | undefined;

	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) => {
			const user = lastLaneUserBody(context.messages);
			if (!user.startsWith("[infra")) return fauxAssistantMessage(`pi: ${user}`);
			const tool = lastToolResult(context.messages);
			if (tool === undefined || user !== currentUser) {
				currentUser = user;
				return toolCall("bash", { command: cmd });
			}
			assert.equal(tool.isError, false, `external action for ${user} must succeed, not be blocked: ${tool.text}`);
			handledInputs.push(user);
			if (user === "[infra 1] action") {
				firstActionDone.open();
				return untilAborted(context, options, state, model);
			}
			if (handledInputs.length >= 3) allHandled.open();
			return fauxAssistantMessage(`sh: done ${user}`);
		}, 60),
	);

	const s = await setup(faux, { dir });
	const shId = await s.lanes.shConversation();
	const h = s.t.agent.harness;

	// Admit input 1, wait until its external action executed and it is holding the run.
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "batch:1",
		text: "[infra 1] action",
		token: s.tokens["host-watch"],
	});
	await firstActionDone.promise;
	observedInputCounts.push((await h.snapshot(LiveDoc, shId, BG))?.run?.inputs.length ?? 0);

	// Queue inputs 2 and 3 simultaneously while staff-lane is busy on input 1.
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "batch:2",
		text: "[infra 2] action",
		token: s.tokens["host-watch"],
	});
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "batch:3",
		text: "[infra 3] action",
		token: s.tokens["host-watch"],
	});

	// Stop input 1 mid-run: queued inputs 2 and 3 must run sequentially (one-at-a-time), each executing `cmd`.
	const stopRes = await s.lanes.stopStaff(BG);
	assert.equal(stopRes.stopped, true);
	assert.equal(stopRes.queued, 2, "both queued inputs must remain queued after stopping input 1");

	await allHandled.promise;
	await h.waitForIdle(BG);

	assert.deepEqual(observedInputCounts, [1]);
	assert.deepEqual(handledInputs, ["[infra 1] action", "[infra 2] action", "[infra 3] action"]);
	assert.deepEqual(
		readLines(effect),
		["applied", "applied", "applied"],
		"all three independent staff-lane inputs must execute their external action once each (0 losses, 0 repeats)",
	);
});

test("Item 4B: multi-scope batched staff-lane run fails closed instead of silently binding second input to first input scope", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const effect = join(dir, "steer-effect.log");
	const cmd = `printf 'ran\\n' >> ${JSON.stringify(effect)}`;

	const firstToolDone = gate();
	const steerReady = gate();
	const secondToolDone = gate();
	let secondToolResult: { isError: boolean; text: string } | undefined;
	let step = 0;

	const onSteerStep = (tool: ReturnType<typeof lastToolResult>) => {
		step += 1;
		if (step === 1) return toolCall("bash", { command: cmd });
		if (step === 2) {
			firstToolDone.open();
			return steerReady.promise.then(() => toolCall("read", { path: effect }));
		}
		if (step === 3) return toolCall("bash", { command: cmd });
		if (step === 4 && tool !== undefined) {
			secondToolResult = tool;
			secondToolDone.open();
			return fauxAssistantMessage("sh: handled multi-scope refusal");
		}
		return fauxAssistantMessage("sh: done");
	};
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			return user.startsWith("[infra")
				? onSteerStep(lastToolResult(context.messages))
				: fauxAssistantMessage(`pi: ${user}`);
		}, 60),
	);

	const s = await setup(faux, { dir });
	cleanups.push(async () => steerReady.open());
	const shId = await s.lanes.shConversation();
	const h = s.t.agent.harness;
	const sh = await h.conversation(shId, BG);
	assert.ok(sh);

	// 1. Direct unit check on resolveShRunBinding with two distinct scopes in live.run.inputs.
	const fakeReader = {
		snapshot: (async (doc: unknown, key: unknown) => {
			if (doc === LiveDoc) return { run: { taskId: 10, inputs: [101 as SubmissionId, 102 as SubmissionId] } };
			if (doc === LaneSubmissionScope && key === "101") return { scope: "in:host-watch:A" };
			if (doc === LaneSubmissionScope && key === "102") return { scope: "in:host-watch:B" };
			return undefined;
		}) as Parameters<typeof resolveShRunBinding>[0]["snapshot"],
		getSubmission: async () => undefined,
	};
	const multiBinding = await resolveShRunBinding(fakeReader, shId, BG);
	assert.equal(
		multiBinding,
		undefined,
		"resolveShRunBinding must fail closed (return undefined) when one run contains multiple distinct input scopes",
	);

	// 2. End-to-end check: if a second bound input is steered into an active staff-lane run (`live.run.inputs = [subA, subB]`),
	//    external action must fail closed with an explicit multi-scope error instead of silently attributing to input A.
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "steer:A",
		text: "[infra A] first",
		token: s.tokens["host-watch"],
	});
	await firstToolDone.promise;

	// Steer a second bound input B into the still-active run so `postTools` appends subB to `live.run.inputs`.
	await h.commit(async (tx) => {
		const subB = await sh.admit(tx, {
			type: "input",
			content: "[infra B] steered",
			requestId: "in:host-watch:steer:B",
			whenBusy: "steer",
		});
		Object.assign(await tx.doc(LaneSubmissionScope, String(subB), null), {
			scope: "in:host-watch:steer:B",
			src: "host-watch",
			id: "steer:B",
			kind: "input" as const,
		});
	}, BG);

	steerReady.open();
	await secondToolDone.promise;
	await h.waitForIdle(BG);

	assert.ok(secondToolResult?.isError, "external action in multi-scope run must be blocked");
	assert.match(
		secondToolResult?.text ?? "",
		/multiple distinct Staff input scopes/i,
		`expected explicit multi-scope refusal, got: ${secondToolResult?.text}`,
	);
	assert.deepEqual(readLines(effect), ["ran"], "input A ran once; ambiguous multi-scope call did not execute");
});
