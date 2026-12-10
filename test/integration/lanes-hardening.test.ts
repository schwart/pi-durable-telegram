import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
	createModels,
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type Message,
} from "@earendil-works/pi-ai";
import { type Harness, LiveDoc } from "@earendil-works/pi-durable";
import { StartupError } from "../../src/agent/models.ts";
import { openAgent } from "../../src/agent/open.ts";
import { main as intakeMain } from "../../src/cli/pi-intake.ts";
import { LaneAuthError, type Lanes } from "../../src/lanes/lanes.ts";
import { STUCK_CLASS } from "../../src/lanes/route.ts";
import { createLogger } from "../../src/runtime/log.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir, testConfig } from "../helpers/agent.ts";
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

type HardeningSetup = {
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
		separateProducers?: boolean;
	} = {},
): Promise<HardeningSetup> {
	const made = o.dir === undefined ? await tempDir() : undefined;
	const dir = o.dir ?? made?.dir ?? "";
	const shWorkdir = join(dir, "sh-work");
	await mkdir(shWorkdir, { recursive: true });
	const socket = join(dir, "intake.sock");
	const allowPath = join(dir, "lanes.json");
	const tokens: Record<string, string> = {
		"host-watch": "secret-host-watch-1",
		"client-watch": "secret-client-watch-2",
		"money-watch": "secret-money-watch-3",
	};
	const tokenFiles: Record<string, string> = {};
	const producers: Record<string, { tokenFile: string }> = {};
	for (const [src, secret] of Object.entries(tokens)) {
		const file = join(dir, `${src}.token`);
		await writeToken(file, secret, 0o600);
		tokenFiles[src] = file;
		producers[src] = { tokenFile: file };
	}
	const producersPath = o.separateProducers ? join(dir, "producers.json") : undefined;
	if (producersPath !== undefined) {
		await writeFile(allowPath, JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*", "client", "money"] }));
		await writeFile(producersPath, JSON.stringify({ producers }));
	} else {
		await writeFile(
			allowPath,
			JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*", "client", "money"], producers }),
		);
	}
	const env: Record<string, string> = {
		PI_LANES: "1",
		PI_LANES_SOCKET: socket,
		PI_LANES_ALLOW: allowPath,
		PI_LANES_SH_WORKDIR: shWorkdir,
		PI_LANES_STUCK_MIN: "30",
		...(producersPath ? { PI_LANES_PRODUCERS: producersPath } : {}),
	};
	const port = o.port ?? new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: o.plugins ? { PI_PLUGINS: o.plugins } : undefined,
		deps: { pluginEnv: env },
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

function always(factory: FauxResponseFactory, count = 40): FauxResponseFactory[] {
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

// --- 1. Producer-to-source authentication (Находка 4) ---

test("producer auth: foreign producer without secret or wrong secret is refused; own secret is admitted; protected classes stay in pi", async () => {
	const seen: string[] = [];
	const faux = newFaux();
	faux.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			seen.push(user);
			return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
		}),
	);
	const s = await setup(faux, { separateProducers: true });
	const cliEnv = { PI_LANES_SOCKET: s.socket, PI_INTAKE_TOKEN_FILE: undefined };

	// Foreign producer with valid src but NO secret: refused (exit 77), nothing admitted.
	const noTokenCode = await feedIntake(
		"[infra] spoofed no token",
		["--src", "host-watch", "--cls", "infra.disk", "--id", "srv:spoof:1"],
		cliEnv,
	);
	assert.equal(noTokenCode, 77, "missing secret must exit 77");

	// Foreign producer with valid src and ANOTHER producer's token: refused (exit 77), nothing admitted.
	const wrongTokenCode = await feedIntake(
		"[infra] spoofed wrong token",
		[
			"--src",
			"host-watch",
			"--cls",
			"infra.disk",
			"--id",
			"srv:spoof:2",
			"--token-file",
			s.tokenFiles["client-watch"] ?? "",
		],
		cliEnv,
	);
	assert.equal(wrongTokenCode, 77, "wrong producer token must exit 77");

	// Foreign producer probing --position without secret: refused (exit 77).
	const posNoToken = await feedIntake("", ["--position", "client-watch", "7"], cliEnv);
	assert.equal(posNoToken, 77, "position query without secret must exit 77");

	// Direct programmatic admit without token or for internal source: LaneAuthError.
	await assert.rejects(
		s.lanes.admit({ src: "host-watch", cls: "infra.disk", id: "srv:spoof:3", text: "[infra] direct" }),
		LaneAuthError,
	);
	await assert.rejects(
		s.lanes.admit({
			src: "lanes",
			cls: STUCK_CLASS,
			id: "stuck:spoof:1",
			text: "[infra] fake stuck",
			token: s.tokens["host-watch"],
		}),
		LaneAuthError,
	);

	// Insecure token file permissions (0644 instead of 0600): fail closed (exit 77).
	const ctoFile = s.tokenFiles["host-watch"] ?? "";
	await chmod(ctoFile, 0o644);
	const badModeCode = await feedIntake(
		"[infra] loose mode",
		["--src", "host-watch", "--cls", "infra.disk", "--id", "srv:spoof:mode", "--token-file", ctoFile],
		cliEnv,
	);
	assert.equal(badModeCode, 77, "token file with mode 0644 must be rejected");
	await chmod(ctoFile, 0o600);

	// Own producer with 0600 secret via --token-file: admitted to sh.
	const okCtoCode = await feedIntake(
		"[infra] real cto alert",
		["--src", "host-watch", "--cls", "infra.disk", "--id", "srv:real:1", "--token-file", ctoFile],
		cliEnv,
	);
	assert.equal(okCtoCode, 0, "own 0600 token must admit");

	// Own protected producer via PI_INTAKE_TOKEN_FILE: admitted, and ALWAYS routed to pi despite allow=["client","money"].
	const okClientCode = await feedIntake(
		"[клиент] защищённое сообщение",
		["--src", "client-watch", "--cls", "client", "--id", "client:42:1", "--stream", "42", "--from", "", "--pos", "1"],
		{ PI_LANES_SOCKET: s.socket, PI_INTAKE_TOKEN_FILE: s.tokenFiles["client-watch"] },
	);
	assert.equal(okClientCode, 0);
	const posOkCode = await feedIntake("", ["--position", "client-watch", "42"], {
		PI_LANES_SOCKET: s.socket,
		PI_INTAKE_TOKEN_FILE: s.tokenFiles["client-watch"],
	});
	assert.equal(posOkCode, 0);

	await waitFor(() => s.port.textsIn(CHAT).includes("pi: [клиент] защищённое сообщение"), {
		what: "protected client message delivered to pi",
	});
	await s.t.agent.harness.waitForIdle(BG);

	assert.equal(seen.includes("[infra] real cto alert"), true);
	assert.equal(
		seen.some((text) => text.includes("spoofed") || text.includes("loose mode")),
		false,
		"refused requests must never reach any lane",
	);
});

// --- 2. PI_LANES=1 without PI_LANES_SH_WORKDIR (fail closed) ---

test("PI_LANES=1 fails closed without PI_LANES_SH_WORKDIR or when it matches pi workdir; never uses pi workdir", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const socket = join(dir, "intake.sock");
	const allow = join(dir, "lanes.json");
	await writeFile(allow, JSON.stringify({ sources: TEST_SOURCES, allow: ["infra.*"] }));
	const piWorkdir = join(dir, "work");
	await mkdir(piWorkdir, { recursive: true });

	// Case A: PI_LANES=1 without PI_LANES_SH_WORKDIR -> fails closed with clear journal log error, no socket.
	const journalLogs: string[] = [];
	const modelsA = createModels();
	modelsA.setProvider(newFaux().provider);
	await assert.rejects(
		openAgent(testConfig(dir), {
			models: modelsA,
			port: new FakeTelegram(),
			log: createLogger({ level: "info", sink: (_level, line) => journalLogs.push(line) }),
			pluginEnv: { PI_LANES: "1", PI_LANES_SOCKET: socket, PI_LANES_ALLOW: allow },
		}),
		StartupError,
	);
	assert.match(journalLogs.join("\n"), /lanes_start_refused/);
	assert.match(journalLogs.join("\n"), /PI_LANES_SH_WORKDIR/);
	assert.equal(existsSync(socket), false, "socket must not be created when startup fails closed");

	// Flags-off (PI_LANES unset) without PI_LANES_SH_WORKDIR still starts cleanly with lanes disabled.
	const offAgent = await startTestAgent({
		dir,
		faux: newFaux(),
		port: new FakeTelegram(),
		deps: { pluginEnv: {} },
	});
	assert.equal(offAgent.agent.lanes, undefined, "flags-off starts without lanes");
	await offAgent.close();

	// Case B: PI_LANES_SH_WORKDIR points to pi's workdir -> fails closed with clear journal log error.
	const sameLogs: string[] = [];
	const modelsB = createModels();
	modelsB.setProvider(newFaux().provider);
	await assert.rejects(
		openAgent(testConfig(dir), {
			models: modelsB,
			port: new FakeTelegram(),
			log: createLogger({ level: "info", sink: (_level, line) => sameLogs.push(line) }),
			pluginEnv: {
				PI_LANES: "1",
				PI_LANES_SOCKET: socket,
				PI_LANES_ALLOW: allow,
				PI_LANES_SH_WORKDIR: piWorkdir,
			},
		}),
		StartupError,
	);
	assert.match(sameLogs.join("\n"), /lanes_start_refused/);
	assert.match(sameLogs.join("\n"), /must differ from PI_WORKDIR/);

	// Case C: PI_LANES=1 with dedicated shWorkdir + separate AGENTS.md -> staff-lane gets its own cwd and AGENTS.md.
	const prompts: Record<string, string> = {};
	const fauxC = newFaux();
	fauxC.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			prompts[user] = systemText(context.messages);
			return fauxAssistantMessage(user.startsWith("[infra") ? "sh: ok" : `pi: ${user}`);
		}),
	);
	const s = await setup(fauxC, { dir });
	await writeFile(join(piWorkdir, "AGENTS.md"), "PI_SECRET_RULES_MARKER\n");
	await writeFile(join(s.shWorkdir, "AGENTS.md"), "STAFF_OWN_RULES_MARKER\n");

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "проверка pi"));
	await waitFor(() => s.port.textsIn(CHAT).includes("pi: проверка pi"), { what: "pi prompt check" });
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:cwd:1",
		text: "[infra] проверка полосы",
		token: s.tokens["host-watch"],
	});
	await waitFor(() => prompts["[infra] проверка полосы"] !== undefined, { what: "staff prompt check" });
	await s.t.agent.harness.waitForIdle(BG);

	const shId = await s.lanes.shConversation();
	const shAgent = await (await s.t.agent.harness.conversation(shId, BG))?.agent(BG);
	assert.equal(shAgent?.cwd, s.shWorkdir, "staff-lane conversation cwd must be PI_LANES_SH_WORKDIR");
	assert.notEqual(shAgent?.cwd, piWorkdir, "staff-lane must never use pi workdir");
	assert.match(prompts["[infra] проверка полосы"] ?? "", /STAFF_OWN_RULES_MARKER/);
	assert.doesNotMatch(prompts["[infra] проверка полосы"] ?? "", /PI_SECRET_RULES_MARKER/);
	assert.match(prompts["проверка pi"] ?? "", /PI_SECRET_RULES_MARKER/);
});

// --- 3A. External action in staff-lane before /stop + restart + repeat -> 0 Telegram calls, 1 external effect ---

test("staff-lane external action before /stop and repeat after restart: 0 Telegram calls and no double side effect", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "external-effect.log");
	const cmd = `printf 'applied\\n' >> ${JSON.stringify(effectLog)}`;

	// Run 1: staff-lane calls bash (external effect), then stalls on the next model call until /stop.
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
		id: "srv:ext:1",
		text: "[infra] применить внешнее действие",
		token: first.tokens["host-watch"],
	});
	await afterAction.promise;
	assert.deepEqual(readLines(effectLog), ["applied"], "external action ran once before /stop");

	const stopped = await first.lanes.stopStaff(BG);
	assert.equal(stopped.stopped, true);
	assert.deepEqual(port.calls.slice(tgBefore), [], "0 Telegram calls before restart");
	await first.t.close();

	// Run 2 (after restart): producer retries same id -> known; model is continued and tries the same bash call again.
	let blockedResult: { isError: boolean; text: string } | undefined;
	let retryStep = 0;
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			const tool = lastToolResult(context.messages);
			if (tool !== undefined && retryStep > 0) {
				blockedResult = tool;
				return fauxAssistantMessage("sh: skipped duplicate external action");
			}
			retryStep += 1;
			return toolCall("bash", { command: cmd });
		}),
	);

	const second = await setup(faux2, { dir, port, restart: true });
	const repeated = await second.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:ext:1",
		text: "[infra] применить внешнее действие",
		token: second.tokens["host-watch"],
	});
	assert.deepEqual(repeated, { status: "known", lane: "sh" });

	const shId = await second.lanes.shConversation();
	const sh = await second.t.agent.harness.conversation(shId, BG);
	await sh?.submit({ type: "continue" }, BG);
	await waitFor(() => blockedResult !== undefined, { what: "duplicate external action blocked after restart" });
	await second.t.agent.harness.waitForIdle(BG);

	assert.equal(blockedResult?.isError, true);
	assert.match(blockedResult?.text ?? "", /already recorded/i);
	assert.deepEqual(readLines(effectLog), ["applied"], "external action must NOT execute a second time");
	assert.deepEqual(
		port.calls.slice(tgBefore).filter((call) => call.method !== "setMyCommands"),
		[],
		"0 Telegram calls across external action, /stop, restart, repeat",
	);
});

// --- 3B. External action interrupted mid-flight by /stop + restart + repeat ---

test("staff-lane external action interrupted mid-execution by /stop: intent blocks retry after restart, 0 Telegram calls", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const effectLog = join(dir, "mid-effect.log");
	const cmd = `printf 'mid\\n' >> ${JSON.stringify(effectLog)}; sleep 30`;

	const faux1 = newFaux();
	faux1.setResponses(
		always((context) => {
			const user = lastLaneUserBody(context.messages);
			if (!user.startsWith("[infra")) return fauxAssistantMessage(`pi: ${user}`);
			return toolCall("bash", { command: cmd });
		}),
	);

	const first = await setup(faux1, { dir, port });
	await first.t.agent.harness.waitForIdle(BG);
	const tgBefore = port.calls.length;

	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.disk",
		id: "srv:mid:1",
		text: "[infra] действие оборвано посреди выполнения",
		token: first.tokens["host-watch"],
	});
	await waitFor(() => readLines(effectLog).length === 1, { what: "mid-flight side effect landed" });

	const stopped = await first.lanes.stopStaff(BG);
	assert.equal(stopped.stopped, true);
	assert.deepEqual(port.calls.slice(tgBefore), [], "0 Telegram calls before restart");
	await first.t.close();

	// After restart: continue staff-lane and attempt to repeat the exact same bash call.
	let blockedResult: { isError: boolean; text: string } | undefined;
	let retryAttempt = 0;
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			const tool = lastToolResult(context.messages);
			if (tool !== undefined && retryAttempt > 0) {
				blockedResult = tool;
				return fauxAssistantMessage("sh: verified state, no repeat");
			}
			retryAttempt += 1;
			return toolCall("bash", { command: cmd });
		}),
	);

	const second = await setup(faux2, { dir, port, restart: true });
	const shId = await second.lanes.shConversation();
	const sh = await second.t.agent.harness.conversation(shId, BG);
	await sh?.submit({ type: "continue" }, BG);
	await waitFor(() => blockedResult !== undefined, { what: "mid-flight intent blocks retry" });
	await second.t.agent.harness.waitForIdle(BG);

	assert.equal(blockedResult?.isError, true);
	assert.match(blockedResult?.text ?? "", /status: started/i);
	assert.deepEqual(readLines(effectLog), ["mid"], "mid-flight interrupted action must NOT run twice");
	assert.deepEqual(
		port.calls.slice(tgBefore).filter((call) => call.method !== "setMyCommands"),
		[],
		"0 Telegram calls",
	);
});

// --- 3C. Helpers in staff-lane: silence, own workdir, external action before /stop + restart + no double action ---

test("staff-lane helpers: own workdir/AGENTS.md, 0 Telegram calls, and no duplicate helper or side effect after /stop + restart", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const helperLog = join(dir, "helper-effect.log");
	const helperCmd = `pwd > ${JSON.stringify(join(dir, "helper-pwd.txt"))}; printf 'helper-did-it\\n' >> ${JSON.stringify(helperLog)}`;
	const helperTask = "perform external remediation once";

	let helperSystemPrompt = "";
	const reportArrived = gate();
	const onChild: FauxResponseFactory = (context) => {
		helperSystemPrompt = systemText(context.messages);
		if (lastToolResult(context.messages) === undefined) return toolCall("bash", { command: helperCmd });
		return fauxAssistantMessage("helper finished external remediation");
	};
	const onStaff: FauxResponseFactory = (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		if (user.startsWith("[helper ")) {
			reportArrived.open();
			return untilAborted(context, options, state, model);
		}
		if (lastToolResult(context.messages) === undefined) return toolCall("helper", { task: helperTask });
		return fauxAssistantMessage("sh: waiting for helper report");
	};
	const faux1 = newFaux();
	faux1.setResponses(
		always((context, options, state, model) => {
			if (!toolNames(context.messages).includes("helper")) return onChild(context, options, state, model);
			const user = lastLaneUserBody(context.messages);
			if (user.startsWith("[infra") || user.startsWith("[helper ")) return onStaff(context, options, state, model);
			return fauxAssistantMessage(`pi: ${user}`);
		}),
	);

	const first = await setup(faux1, { dir, port, plugins: "helpers" });
	await writeFile(join(dir, "work", "AGENTS.md"), "PI_ONLY_SECRET\n");
	await writeFile(join(first.shWorkdir, "AGENTS.md"), "STAFF_HELPER_RULES\n");
	await first.t.agent.harness.waitForIdle(BG);
	const tgBefore = port.calls.length;

	await first.lanes.admit({
		src: "host-watch",
		cls: "infra.load",
		id: "srv:helper:1",
		text: "[infra] запусти помощника",
		token: first.tokens["host-watch"],
	});
	await reportArrived.promise;
	assert.deepEqual(readLines(helperLog), ["helper-did-it"], "helper executed external action once");
	assert.equal(
		realpathSync(readFileSync(join(dir, "helper-pwd.txt"), "utf8").trim()),
		realpathSync(first.shWorkdir),
		"helper ran in shWorkdir",
	);
	assert.match(helperSystemPrompt, /STAFF_HELPER_RULES/);
	assert.doesNotMatch(helperSystemPrompt, /PI_ONLY_SECRET/);

	// /stop staff-lane while processing helper report, then restart.
	const stopped = await first.lanes.stopStaff(BG);
	assert.equal(stopped.stopped, true);
	assert.deepEqual(port.calls.slice(tgBefore), [], "0 Telegram calls before restart");
	const childrenBefore = await childConversations(first.t.agent.harness);
	assert.equal(childrenBefore.length, 1, "exactly one helper conversation created");
	await first.t.close();

	// After restart: staff-lane tries to launch the same helper AND tries to run the same external bash command.
	const blocked: string[] = [];
	let step = 0;
	const faux2 = newFaux();
	faux2.setResponses(
		always((context) => {
			const tool = lastToolResult(context.messages);
			if (tool !== undefined && step > 0) blocked.push(tool.text);
			step += 1;
			if (step === 1) return toolCall("helper", { task: helperTask });
			if (step === 2) return toolCall("bash", { command: helperCmd });
			return fauxAssistantMessage("sh: nothing repeated");
		}),
	);

	const second = await setup(faux2, { dir, port, restart: true, plugins: "helpers" });
	const shId = await second.lanes.shConversation();
	const sh = await second.t.agent.harness.conversation(shId, BG);
	await sh?.submit({ type: "continue" }, BG);
	await waitFor(() => blocked.length >= 2, { what: "both duplicate helper and duplicate bash blocked" });
	await second.t.agent.harness.waitForIdle(BG);

	const childrenAfter = await childConversations(second.t.agent.harness);
	assert.equal(childrenAfter.length, 1, "no second helper conversation created after restart");
	assert.deepEqual(readLines(helperLog), ["helper-did-it"], "helper external effect ran only once");
	assert.match(blocked[0] ?? "", /already recorded/i);
	assert.match(blocked[1] ?? "", /already recorded/i);
	assert.deepEqual(
		port.calls.slice(tgBefore).filter((call) => call.method !== "setMyCommands"),
		[],
		"0 Telegram calls across full helper lifecycle, /stop and restart",
	);
});

// --- 3D. Explicit `/stop sh` command targets staff-lane without interrupting the owner's pi run ---

test("/stop sh stops only staff-lane and leaves the owner's active pi run untouched", async () => {
	const piHold = gate();
	const piStarted = gate();
	const shStarted = gate();
	const faux = newFaux();
	faux.setResponses(
		always((context, options, state, model) => {
			const user = lastLaneUserBody(context.messages);
			if (user === "долгий ход pi") {
				piStarted.open();
				return (async () => {
					await piHold.promise;
					return fauxAssistantMessage("pi: закончил спокойно");
				})();
			}
			if (user === "[infra] долгий ход полосы") {
				shStarted.open();
				return untilAborted(context, options, state, model);
			}
			return fauxAssistantMessage(`pi: ${user}`);
		}),
	);

	const s = await setup(faux);
	cleanups.push(async () => piHold.open());

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "долгий ход pi"));
	await piStarted.promise;
	await s.lanes.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "srv:stopsh:1",
		text: "[infra] долгий ход полосы",
		token: s.tokens["host-watch"],
	});
	await shStarted.promise;

	await s.t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/stop sh"));
	await waitFor(() => s.port.textsIn(CHAT).some((x) => x.includes("Staff stopped")), {
		what: "/stop sh confirmed",
	});
	const shId = await s.lanes.shConversation();
	assert.equal((await s.t.agent.harness.snapshot(LiveDoc, shId, BG))?.run, undefined, "staff-lane run was stopped");

	piHold.open();
	await waitFor(() => s.port.textsIn(CHAT).includes("pi: закончил спокойно"), {
		what: "the owner's pi run finished untouched",
	});
});
