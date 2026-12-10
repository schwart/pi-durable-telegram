import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { escalateTestHooks } from "../../src/lanes/extension.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { blockUntilAborted, FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastLaneUserBody, toolCall, untilAborted } from "../helpers/faux-steps.ts";
import { TEST_SOURCES } from "../helpers/lane-sources.ts";
import { textUpdate } from "../helpers/updates.ts";

/**
 * W690 п. 4: start 0.3.0 and return to 0.2.0 on one base that holds unfinished work of pi, the staff lane and a tool;
 * then 0.3.0 again. 0.2.0 is the tagged source (`LANES_V020_DIR`, a checkout of v0.2.0 = the deployed dist without patches).
 */
const V020 = process.env.LANES_V020_DIR;

function echo(seen: string[], steps: Record<string, FauxResponseFactory> = {}): FauxResponseFactory {
	return (context, options, state, model) => {
		const user = lastLaneUserBody(context.messages);
		seen.push(user);
		if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("sh: reported");
		for (const [prefix, step] of Object.entries(steps))
			if (user.includes(prefix)) return step(context, options, state, model);
		return fauxAssistantMessage(user.startsWith("[infra") ? `sh: ${user}` : `pi: ${user}`);
	};
}
const always = (f: FauxResponseFactory) => Array.from({ length: 60 }, () => f);

test("0.3.0 → 0.2.0 → 0.3.0 on one base with a held pi run, queued pi inputs and a staff-lane tool mid-call", {
	skip: V020 === undefined ? "LANES_V020_DIR is not set" : false,
}, async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const shWorkdir = join(dir, "sh-work");
	await mkdir(shWorkdir, { recursive: true });
	const ctoTokenFile = join(dir, "host-watch.token");
	const clientTokenFile = join(dir, "client-watch.token");
	await writeFile(ctoTokenFile, "cto-rollback-secret\n", { mode: 0o600 });
	await chmod(ctoTokenFile, 0o600);
	await writeFile(clientTokenFile, "client-rollback-secret\n", { mode: 0o600 });
	await chmod(clientTokenFile, 0o600);
	const allow = join(dir, "lanes.json");
	await writeFile(
		allow,
		JSON.stringify({
			sources: TEST_SOURCES,
			allow: ["infra.*"],
			producers: {
				"host-watch": { tokenFile: ctoTokenFile },
				"client-watch": { tokenFile: clientTokenFile },
			},
		}),
	);
	const env = {
		PI_LANES: "1",
		PI_LANES_SOCKET: join(dir, "intake.sock"),
		PI_LANES_ALLOW: allow,
		PI_LANES_SH_WORKDIR: shWorkdir,
	};
	const seen: string[] = [];
	try {
		// 1. 0.3.0: pi holds a run, a client page and an escalation queue behind it, the staff lane is inside `escalate`.
		const faux = newFaux();
		faux.setResponses(
			always(
				echo(seen, {
					"держи ход": untilAborted,
					"[infra] эскалация": () => toolCall("escalate", { about: "srv:host:9", text: "нужен владелец" }),
				}),
			),
		);
		let committed = false;
		escalateTestHooks.afterCommit = (context) => {
			committed = true;
			return blockUntilAborted(context.abortSignal);
		};
		const a = await startTestAgent({ dir, faux, port, deps: { pluginEnv: env } });
		const lanes = a.agent.lanes;
		assert.ok(lanes);
		await lanes.start();
		await a.agent.channel.handleUpdate(textUpdate(CHAT, 1, "привет"));
		await waitFor(() => port.textsIn(CHAT).includes("pi: привет"), { what: "pi answer" });
		await a.agent.channel.handleUpdate(textUpdate(CHAT, 2, "держи ход"));
		await waitFor(() => seen.includes("держи ход"), { what: "pi run held" });
		const client = "[клиент] чат 5 сообщения 0..3";
		await lanes.admit({
			src: "client-watch",
			cls: "client",
			id: "client:5:0-3",
			text: client,
			stream: "5",
			from: "",
			pos: "3",
			token: "client-rollback-secret",
		});
		await lanes.admit({
			src: "host-watch",
			cls: "infra.host_down",
			id: "srv:host:9",
			text: "[infra] эскалация",
			token: "cto-rollback-secret",
		});
		await waitFor(() => committed, { what: "escalation committed, tool still running" });
		await lanes.stop();
		await a.close();
		escalateTestHooks.afterCommit = undefined;

		// 2. 0.2.0 on the same base: opens, finishes pi's run and answers the queued client page and escalation.
		const old = (await import(join(V020 as string, "test/helpers/agent.ts"))) as typeof import("../helpers/agent.ts");
		const faux2 = old.newFaux();
		faux2.setResponses(always(echo(seen)));
		const b = await old.startTestAgent({ dir, faux: faux2, port });
		const report = "[Staff → pi, re srv:host:9] нужен владелец";
		await waitFor(() => port.textsIn(CHAT).some((x) => x.includes(client)), {
			what: "0.2.0 pi answers the client page",
		});
		await waitFor(() => port.textsIn(CHAT).some((x) => x.includes(report)), {
			what: "0.2.0 pi answers the escalation",
		});
		await b.agent.harness.waitForIdle(BG);
		assert.deepEqual(b.fatal, [], "0.2.0 ran without a fatal error");
		for (const line of b.logs)
			if (/escalate|unknown|tool|lane|extension/i.test(line)) console.error("0.2.0 log:", line.slice(0, 300));
		await b.close();

		// 3. 0.3.0 again: the ledger and the position survived; the same ids are known, the stream moves on.
		const faux3 = newFaux();
		faux3.setResponses(always(echo(seen)));
		const c = await startTestAgent({ dir, faux: faux3, port, deps: { pluginEnv: env } });
		try {
			const again = c.agent.lanes;
			assert.ok(again);
			await again.start();
			assert.deepEqual(
				await again.admit({
					src: "client-watch",
					cls: "client",
					id: "client:5:0-3",
					text: client,
					stream: "5",
					from: "",
					pos: "3",
					token: "client-rollback-secret",
				}),
				{ status: "known", lane: "pi" },
			);
			assert.equal(await again.position("client-watch", "5"), "3");
			await c.agent.harness.waitForIdle(BG);
			assert.equal(seen.filter((x) => x === client).length, 1, "the client page reached pi once");
			assert.equal(seen.filter((x) => x === report).length, 1, "the escalation reached pi once");
			assert.deepEqual(c.fatal, []);
			await again.stop();
		} finally {
			await c.close();
		}
	} finally {
		escalateTestHooks.afterCommit = undefined;
		await cleanup();
	}
});
