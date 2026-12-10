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
import { type ConversationId, type Harness, LiveDoc } from "@earendil-works/pi-durable";
import { LaneConflictError } from "../../src/lanes/auth.ts";
import { LaneLedger, LanePosition } from "../../src/lanes/docs.ts";
import type { Lanes } from "../../src/lanes/lanes.ts";
import { DEFAULT_STOP_WAIT_MS, MAX_STOP_WAIT_MS, stopWaitTimeoutMsFromEnv } from "../../src/lanes/stop.ts";
import { HELPER_TASK } from "../../src/plugins/helper-task.ts";
import { createLogger, type Logger } from "../../src/runtime/log.ts";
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

function toolResultsSinceUser(messages: readonly Message[]): number {
	let n = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === "user") break;
		if (m?.role === "toolResult") n++;
	}
	return n;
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
};

async function setup(
	faux: FauxProviderHandle,
	o: {
		dir?: string;
		port?: FakeTelegram;
		plugins?: string;
		extraEnv?: Record<string, string>;
		log?: Logger;
	} = {},
): Promise<SetupResult> {
	const made = o.dir === undefined ? await tempDir() : undefined;
	const dir = o.dir ?? made?.dir ?? "";
	const shWorkdir = join(dir, "sh-work");
	await mkdir(shWorkdir, { recursive: true });
	const socket = join(dir, "intake.sock");
	const allowPath = join(dir, "lanes.json");
	const tokens: Record<string, string> = {
		"host-watch": "secret-host-watch-034",
		"client-watch": "secret-client-watch-034",
		"money-watch": "secret-money-watch-034",
	};
	const producers: Record<string, { tokenFile: string }> = {};
	for (const [src, secret] of Object.entries(tokens)) {
		const file = join(dir, `${src}.token`);
		await writeToken(file, secret, 0o600);
		producers[src] = { tokenFile: file };
	}
	await writeFile(allowPath, JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*"], producers }));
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
		deps: { pluginEnv: env, ...(o.log ? { log: o.log } : {}) },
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
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "привет"));
	await waitFor(() => port.textsIn(CHAT).includes("pi: привет"), { what: "pi initial greeting" });
	return { t: { ...t, close }, port, lanes, dir, shWorkdir, socket, allowPath, tokens };
}

// --- N6 (P2): legacy 0.3.0/0.3.1 positioned record (client) must backfill stream/from/pos alongside bodySha256 ---

test("N6: legacy 0.3.1 client record allows repeated identical retries and rejects mutated pos after backfill", async () => {
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
		}, 40),
	);
	const s = await setup(faux);

	// 1. Direct 0.3.1 legacy record (bare key, no bodySha256, no stream/from/pos).
	await s.t.agent.harness.commit(async (tx) => {
		await s.lanes.admitToPi(tx, "client:7:0-1", "[клиент] old B");
		Object.assign(await tx.doc(LaneLedger, "client:7:0-1", null), {
			lane: "pi",
			cls: "client",
			src: "client-watch",
			at: Date.now() - 1000,
		});
		Object.assign(await tx.doc(LanePosition, "client-watch/7", null), { pos: "1" });

		// 2. Record already migrated by 0.3.2 (scoped key, still no bodySha256 or stream/from/pos).
		await s.lanes.admitToPi(tx, "client:8:0-1", "[клиент] migrated 032");
		Object.assign(await tx.doc(LaneLedger, "in:client-watch:client:8:0-1", null), {
			lane: "pi",
			cls: "client",
			src: "client-watch",
			id: "client:8:0-1",
			at: Date.now() - 1000,
		});
		Object.assign(await tx.doc(LanePosition, "client-watch/8", null), { pos: "1" });
	}, BG);

	await waitFor(() => s.port.textsIn(CHAT).includes("pi: [клиент] migrated 032"), {
		what: "legacy client inputs answered",
	});
	await s.t.agent.harness.waitForIdle(BG);

	const req7 = {
		src: "client-watch",
		cls: "client",
		id: "client:7:0-1",
		text: "[клиент] old B",
		stream: "7",
		from: "",
		pos: "1",
		token: s.tokens["client-watch"],
	};
	// Two exact retries of legacy 0.3.1 record -> both must return known pi.
	assert.deepEqual(await s.lanes.admit(req7), { status: "known", lane: "pi" });
	assert.deepEqual(await s.lanes.admit(req7), { status: "known", lane: "pi" });

	const migrated7 = await s.t.agent.harness.snapshot(LaneLedger, "in:client-watch:client:7:0-1", BG);
	assert.ok(migrated7?.bodySha256, "bodySha256 must be backfilled");
	assert.equal(migrated7?.stream, "7");
	assert.equal(migrated7?.from, "");
	assert.equal(migrated7?.pos, "1");

	// Mutated pos after backfill must conflict.
	await assert.rejects(
		s.lanes.admit({ ...req7, pos: "2" }),
		LaneConflictError,
		"mutated pos on backfilled legacy 0.3.1 client record must conflict",
	);

	// Same for record previously migrated by 0.3.2 without hash/passport.
	const req8 = {
		src: "client-watch",
		cls: "client",
		id: "client:8:0-1",
		text: "[клиент] migrated 032",
		stream: "8",
		from: "",
		pos: "1",
		token: s.tokens["client-watch"],
	};
	assert.deepEqual(await s.lanes.admit(req8), { status: "known", lane: "pi" });
	assert.deepEqual(await s.lanes.admit(req8), { status: "known", lane: "pi" });
	await assert.rejects(
		s.lanes.admit({ ...req8, pos: "2" }),
		LaneConflictError,
		"mutated pos on backfilled 0.3.2-migrated client record must conflict",
	);
});

// --- N7 (P2): input arriving during /stop sh wait must not run staff-lane with a stopped helper's queued report ---

test("N7 (report-ext-during): input admitted during /stop sh wait runs once without waking staff-lane on queued helper report", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effect = join(dir, "n7-effect.log");
	const preCmd = `printf 'pre\\n' >> ${JSON.stringify(effect)}`;
	const postCmd = `printf 'post-stop\\n' >> ${JSON.stringify(effect)}`;

	const slowWaiting = gate();
	const childGate = gate();
	const parentHeld = gate();
	const dProcessed = gate();
	let stopIssued = false;
	const shSeenAfterStop: string[] = [];

	const onChild: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) !== undefined) return fauxAssistantMessage("helper done");
		const task = lastLaneUserBody(context.messages);
		if (task.includes("quick")) return toolCall("bash", { command: preCmd });
		slowWaiting.open();
		// Unresponsive helper model ignores abort signal until childGate opens.
		return (async () => {
			await childGate.promise;
			return toolCall("bash", { command: postCmd });
		})();
	};

	const onStaff: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (stopIssued) shSeenAfterStop.push(user);
		if (user.startsWith("[helper ")) return fauxAssistantMessage("sh: got report");
		if (user.startsWith("[infra D]")) {
			dProcessed.open();
			return fauxAssistantMessage("sh: handled D");
		}
		const done = toolResultsSinceUser(context.messages);
		if (done === 0) return toolCall("helper", { task: "quick job" });
		if (done === 1) return toolCall("helper", { task: "slow job" });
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
		}, 100),
	);

	const s = await setup(faux, {
		dir,
		port,
		plugins: "helpers",
		extraEnv: { PI_LANES_STOP_TIMEOUT_MS: "150" },
	});
	cleanups.push(async () => childGate.open());
	const h = s.t.agent.harness;
	const shId = await s.lanes.shConversation();
	await h.waitForIdle(BG);

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n7:A",
		text: "[infra A] launch quick and slow helpers",
		token: s.tokens["host-watch"],
	});
	await parentHeld.promise;
	await slowWaiting.promise;
	await waitFor(() => readLines(effect).length === 1, { what: "quick helper pre effect" });
	await waitFor(
		async () => {
			const statuses = await listHelperStatuses(h, shId);
			return statuses.length === 2 && statuses.filter((st) => st.endsWith(":terminal")).length === 1;
		},
		{ what: "quick helper terminal and queued its report while slow helper still active" },
	);

	stopIssued = true;
	const stopPromise = s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes("Staff is stopping")), {
		what: "intermediate /stop sh reply",
		timeoutMs: 2000,
	});

	// Admit external input D while /stop sh is still waiting for the slow helper.
	assert.deepEqual(
		await s.lanes.admit({
			src: "host-watch",
			cls: "infra.load",
			id: "n7:D",
			text: "[infra D] arrived during stop",
			token: s.tokens["host-watch"],
		}),
		{ status: "admitted", lane: "sh" },
	);
	await dProcessed.promise;

	// Now release the slow helper and wait for final /stop sh confirmation.
	childGate.open();
	await stopPromise;
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "final /stop sh confirmation",
	});
	await h.waitForIdle(BG);

	const helpersEnd = await listHelperStatuses(h, shId);
	for (const st of helpersEnd) {
		assert.ok(st.endsWith(":terminal"), `all helpers must be terminal after stop, got ${st}`);
	}
	assert.equal(
		shSeenAfterStop.some((u) => u.startsWith("[helper ")),
		false,
		`staff-lane must never see a queued helper report after /stop sh, saw: ${JSON.stringify(shSeenAfterStop)}`,
	);
	assert.equal(
		shSeenAfterStop.filter((u) => u === "[infra D] arrived during stop").length,
		1,
		`external input D must be processed exactly once, saw: ${JSON.stringify(shSeenAfterStop)}`,
	);
	assert.deepEqual(readLines(effect), ["pre"], "slow helper must not execute post-stop bash");
});

// --- N8 (P2): PI_LANES_STOP_TIMEOUT_MS upper bound (10 min) and warn log on invalid/discarded values ---

test("N8: PI_LANES_STOP_TIMEOUT_MS enforces 10-minute upper bound, logs warn on discarded/invalid values, and prevents 32-bit timer overflow", async () => {
	const warns: string[] = [];
	const log = createLogger({
		level: "warn",
		sink: (level, line) => {
			if (level === "warn") warns.push(line);
		},
	});

	// Valid boundary values produce no warnings.
	assert.equal(MAX_STOP_WAIT_MS, 10 * 60 * 1000);
	assert.equal(stopWaitTimeoutMsFromEnv({}, log), DEFAULT_STOP_WAIT_MS);
	assert.equal(stopWaitTimeoutMsFromEnv({ PI_LANES_STOP_TIMEOUT_MS: "1" }, log), 1);
	assert.equal(stopWaitTimeoutMsFromEnv({ PI_LANES_STOP_TIMEOUT_MS: "300" }, log), 300);
	assert.equal(stopWaitTimeoutMsFromEnv({ PI_LANES_STOP_TIMEOUT_MS: String(MAX_STOP_WAIT_MS) }, log), MAX_STOP_WAIT_MS);
	assert.deepEqual(warns, [], "valid or unset values must not emit warnings");

	// Out-of-range (> 10 min, including 2^31-1, 2^31, 3_000_000_000) and invalid values fall back to default with warn.
	const badValues = [
		String(MAX_STOP_WAIT_MS + 1),
		"2147483647",
		"2147483648",
		"3000000000",
		"0",
		"-5",
		"1.5",
		"abc",
		"30s",
		"",
		"   ",
	];
	for (const raw of badValues) {
		const before: number = warns.length;
		assert.equal(
			stopWaitTimeoutMsFromEnv({ PI_LANES_STOP_TIMEOUT_MS: raw }, log),
			DEFAULT_STOP_WAIT_MS,
			`value ${JSON.stringify(raw)} must fall back to DEFAULT_STOP_WAIT_MS`,
		);
		assert.equal(warns.length, before + 1, `value ${JSON.stringify(raw)} must emit exactly one warn line`);
		assert.match(warns.at(-1) ?? "", /lanes_stop_timeout_invalid/, `warn line for ${JSON.stringify(raw)}`);
	}

	// End-to-end: PI_LANES_STOP_TIMEOUT_MS=2147483648 logs warn once at startup and does NOT trigger 1ms intermediate reply.
	const startupWarns: string[] = [];
	const runtimeLog = createLogger({
		level: "warn",
		sink: (level, line) => {
			if (level === "warn") startupWarns.push(line);
		},
	});
	const overflowWarnings: string[] = [];
	const onWarning = (w: Error) => {
		if (w.name === "TimeoutOverflowWarning") overflowWarnings.push(w.message);
	};
	process.on("warning", onWarning);
	cleanups.push(async () => {
		process.off("warning", onWarning);
	});

	const childWaiting = gate();
	const childGate = gate();
	const parentHeld = gate();
	const onChild: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) !== undefined) return fauxAssistantMessage("helper done");
		childWaiting.open();
		return childGate.promise.then(() => fauxAssistantMessage("helper late"));
	};
	const onStaff: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (user.startsWith("[helper ")) return fauxAssistantMessage("sh: got report");
		if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: "slow helper" });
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
		}, 60),
	);

	const s = await setup(faux, {
		plugins: "helpers",
		extraEnv: { PI_LANES_STOP_TIMEOUT_MS: "2147483648" },
		log: runtimeLog,
	});
	cleanups.push(async () => childGate.open());
	assert.equal(
		startupWarns.filter((line) => line.includes("lanes_stop_timeout_invalid")).length,
		1,
		`expected 1 startup warn for PI_LANES_STOP_TIMEOUT_MS=2147483648, got: ${JSON.stringify(startupWarns)}`,
	);

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n8:overflow:1",
		text: "[infra] test overflow timeout",
		token: s.tokens["host-watch"],
	});
	await Promise.all([childWaiting.promise, parentHeld.promise]);

	const stopPromise = s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));
	await new Promise((r) => setTimeout(r, 250));
	assert.equal(
		s.port.textsIn(CHAT).some((x) => x.includes("is stopping")),
		false,
		"overflowed timeout must NOT fire immediate intermediate reply",
	);
	childGate.open();
	await stopPromise;
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "final /stop sh confirmation",
	});
	assert.deepEqual(overflowWarnings, [], "no TimeoutOverflowWarning may be emitted");
});

// --- N9 (P2): stop timeout must cover abortActiveRun (hanging staff-lane run) and name the run in intermediate reply ---

test("N9 (sh-hang with helper): /stop sh sends intermediate reply naming run and helper on timeout, then confirms after actual termination", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effect = join(dir, "n9-effect.log");
	const postCmd = `printf 'post-stop\\n' >> ${JSON.stringify(effect)}`;

	const childWaiting = gate();
	const childGate = gate();
	const parentIdleA = gate();
	const shHangHeld = gate();
	const shHangGate = gate();

	const onChild: FauxResponseFactory = (context) => {
		if (lastToolResult(context.messages) !== undefined) return fauxAssistantMessage("helper done");
		childWaiting.open();
		return childGate.promise.then(() => toolCall("bash", { command: postCmd }));
	};

	const onStaff: FauxResponseFactory = (context) => {
		const user = lastLaneUserBody(context.messages);
		if (user.startsWith("[helper ")) return fauxAssistantMessage("sh: got report");
		if (user.includes("{shhang}")) {
			shHangHeld.open();
			// Simulates unresponsive model on the staff lane's own run (ignores abort signal).
			return shHangGate.promise.then(() => fauxAssistantMessage("sh: late answer"));
		}
		if (toolResultsSinceUser(context.messages) === 0) return toolCall("helper", { task: "slow helper" });
		parentIdleA.open();
		return fauxAssistantMessage("sh: waiting for helper");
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
	cleanups.push(async () => {
		shHangGate.open();
		childGate.open();
	});
	const h = s.t.agent.harness;
	const shId = await s.lanes.shConversation();

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n9:A",
		text: "[infra A] launch slow helper",
		token: s.tokens["host-watch"],
	});
	await Promise.all([childWaiting.promise, parentIdleA.promise]);
	await waitFor(async () => (await h.snapshot(LiveDoc, shId, BG))?.run === undefined, {
		what: "staff-lane idle after A",
	});

	const helperTasks = await h.commit((tx) => tx.scanTasks({ conversationId: shId, kind: HELPER_TASK }, 10), BG);
	assert.equal(helperTasks.items.length, 1);
	const helperId = helperTasks.items[0]?.id as number;

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n9:B",
		text: "[infra B] {shhang}",
		token: s.tokens["host-watch"],
	});
	await shHangHeld.promise;

	const stopPromise = s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));

	// Intermediate reply must fire while the staff lane's own run is still hung in abortActiveRun.
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes("Staff is stopping")), {
		what: "intermediate /stop sh reply during sh-hang",
		timeoutMs: 1500,
	});
	const intermediate = port.textsIn(CHAT).find((x) => x.includes("Staff is stopping")) ?? "";
	assert.match(intermediate, /its run/, `intermediate reply must mention staff-lane run: ${intermediate}`);
	assert.match(
		intermediate,
		new RegExp(`h${helperId}\\b`),
		`intermediate reply must mention helper h${helperId}: ${intermediate}`,
	);
	assert.equal(
		port.textsIn(CHAT).some((x) => x.includes("Staff stopped")),
		false,
		"final confirmation must not arrive before run and helper finish",
	);

	// pi stays responsive while staff-lane run & helper finish.
	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "ping during sh-hang"));
	await waitFor(() => port.textsIn(CHAT).includes("pi: ping during sh-hang"), { what: "pi responsive during sh-hang" });

	// Release hung staff-lane run and helper; final confirmation must follow actual termination.
	shHangGate.open();
	childGate.open();
	await stopPromise;
	await waitFor(() => port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "final /stop sh confirmation after sh-hang ends",
	});

	assert.equal((await h.snapshot(LiveDoc, shId, BG))?.run, undefined, "staff-lane run must be idle at confirmation");
	assert.deepEqual(await listHelperStatuses(h, shId), [`${helperId}:terminal`]);
	for (const childId of await childConversations(h)) {
		assert.equal((await h.snapshot(LiveDoc, childId as ConversationId, BG))?.run, undefined);
	}
	await h.waitForIdle(BG);
	assert.deepEqual(readLines(effect), [], "aborted helper must not execute post-stop bash");

	const texts = port.textsIn(CHAT);
	const intermediateIdx = texts.findIndex((x) => x.includes("Staff is stopping"));
	const finalIdx = texts.findIndex((x) => x.includes("Staff stopped"));
	assert.ok(intermediateIdx >= 0 && finalIdx > intermediateIdx, "intermediate reply must precede final confirmation");
});

test("N9 (sh-hang run only): /stop sh sends intermediate reply naming the staff lane run when no helpers are active", async () => {
	const shHangHeld = gate();
	const shHangGate = gate();

	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			if (user.startsWith("[infra")) {
				shHangHeld.open();
				return shHangGate.promise.then(() => fauxAssistantMessage("sh: late answer"));
			}
			return fauxAssistantMessage(`pi: ${user}`);
		}, 40),
	);

	const s = await setup(faux, {
		extraEnv: { PI_LANES_STOP_TIMEOUT_MS: "150" },
	});
	cleanups.push(async () => shHangGate.open());
	const h = s.t.agent.harness;
	const shId = await s.lanes.shConversation();

	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "n9:only:1",
		text: "[infra] hang without helpers",
		token: s.tokens["host-watch"],
	});
	await shHangHeld.promise;

	const stopPromise = s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop sh"));
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff is stopping")), {
		what: "intermediate /stop sh reply for run-only hang",
		timeoutMs: 1500,
	});
	const intermediate = s.port.textsIn(CHAT).find((x) => x.includes("Staff is stopping")) ?? "";
	assert.match(intermediate, /its run/, `intermediate reply must mention staff-lane run: ${intermediate}`);
	assert.equal(
		intermediate.includes("helper"),
		false,
		`no helpers active, should not mention helpers: ${intermediate}`,
	);
	assert.equal(
		s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")),
		false,
		"final confirmation must wait for actual run completion",
	);

	shHangGate.open();
	await stopPromise;
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "final /stop sh confirmation after run-only hang ends",
	});
	assert.equal((await h.snapshot(LiveDoc, shId, BG))?.run, undefined, "staff-lane run must be idle at confirmation");
});
