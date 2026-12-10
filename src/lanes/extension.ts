import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	type Extension,
	GenerationTask,
	hook,
	type ToolExecutionApi,
	ToolTask,
	wrapSection,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { StartupError } from "../agent/models.ts";
import { createInstructionsReader } from "../agent/prompt.ts";
import type { Logger } from "../runtime/log.ts";
import { staffName, text as uiText } from "../runtime/texts.ts";
import type { prepareActivity } from "./activity.ts";
import { validateShWorkdir } from "./auth.ts";
import { LaneHelperConv, LaneLedger, LaneMap, LaneShActiveScope, LaneStaffById } from "./docs.ts";
import { afterStaffTool, beforeStaffTool, belongsToStaff, syncStaffRunScope } from "./intent.ts";
import { LaneError, type Lanes, openLanes } from "./lanes.ts";
import { ESCALATION_SOURCE } from "./route.ts";

export const STAFF_LANE_EXTENSION = "shtab-lane";

/** Test seam only: runs after the escalation commit, before the tool returns (W690 п. 5, «crash after esc»). */
export const escalateTestHooks: { afterCommit?: (context: Context) => Promise<void> } = {};

/**
 * `escalate` (ARCH-MSG-1203, `tla/EscTool.tla`): the staff lane reports to pi about one of the inputs it works on. The
 * effect is its own action, before the run ends: one commit checks `esc:<input id>` in the ledger and admits the
 * report to pi. A replay of the tool after a crash finds the key and admits nothing; two inputs of one run have two
 * keys. Built in (core registration), because a plugin may not register tasks or reach the harness.
 */
async function resolveEscalateTarget(
	lanes: Lanes,
	shId: ToolExecutionApi["conversationId"],
	about: string,
	context: Context,
): Promise<string> {
	if (about.startsWith("in:")) return about;
	const candidates: string[] = [];
	const byId = await lanes.harness.snapshot(LaneStaffById, about, context);
	if (byId?.keys.length) candidates.push(...byId.keys);
	const legacy = await lanes.harness.snapshot(LaneLedger, about, context);
	if (legacy?.lane === "sh" && !candidates.includes(about)) candidates.push(about);
	if (candidates.length === 0) throw new LaneError(`${about} is not an input of the ${staffName()} lane`);
	if (candidates.length === 1) return candidates[0] as string;
	const activeScope = (await lanes.harness.snapshot(LaneShActiveScope, shId, context))?.scope;
	return activeScope !== undefined && candidates.includes(activeScope) ? activeScope : (candidates[0] as string);
}

function requireEscalationDecision(source: string | undefined, decisionFor: string | undefined): void {
	if ((source === "pi-factory-ack" || source === "book") && decisionFor !== "pi" && decisionFor !== "owner") {
		throw new LaneError("factory escalation needs decisionFor: pi or owner; use bot_note for routine reports");
	}
}

export async function escalate(
	lanes: Lanes,
	api: Pick<ToolExecutionApi, "commit" | "conversationId">,
	about: string,
	text: string,
	context: Context,
	decisionFor?: string,
): Promise<"admitted" | "known"> {
	const mapSnap = await lanes.harness.snapshot(LaneMap, context);
	if (mapSnap?.sh === undefined || (api.conversationId as number) !== mapSnap.sh) {
		throw new LaneError(`escalate works only in the ${staffName()} lane`);
	}
	const resolvedKey = await resolveEscalateTarget(lanes, api.conversationId, about, context);
	const legacyEscKey = `esc:${about}`;
	const hasLegacyEsc = (await lanes.harness.snapshot(LaneLedger, legacyEscKey, context))?.lane !== undefined;
	const escKey = `internal:esc:${resolvedKey}`;

	return api.commit(async (tx) => {
		const map = await tx.doc(LaneMap);
		if (map.sh !== (api.conversationId as number))
			throw new LaneError(`escalate works only in the ${staffName()} lane`);
		const input = await tx.doc(LaneLedger, resolvedKey, null);
		if (input.lane !== "sh") throw new LaneError(`${about} is not an input of the ${staffName()} lane`);
		if (hasLegacyEsc && (await tx.doc(LaneLedger, legacyEscKey, null)).lane !== undefined) return "known" as const;
		const record = await tx.doc(LaneLedger, escKey, null);
		if (record.lane !== undefined) return "known" as const;
		requireEscalationDecision(input.src, decisionFor);
		await lanes.admitToPi(tx, escKey, uiText("escalateReport", { about, text }));
		Object.assign(record, { lane: "pi", cls: "escalation", src: ESCALATION_SOURCE, id: escKey, at: lanes.now() });
		return "admitted" as const;
	}, context);
}

async function isStaffConversationForPrompt(
	lanes: Lanes | undefined,
	input: {
		readonly conversationId: ToolExecutionApi["conversationId"];
		readonly read: { snapshot: Lanes["harness"]["snapshot"] };
	},
	context: Context,
): Promise<boolean> {
	const shId = (await input.read.snapshot(LaneMap, context))?.sh;
	if (shId === undefined) return false;
	if ((input.conversationId as number) === shId) return true;
	const helperMeta = await input.read.snapshot(LaneHelperConv, input.conversationId, context);
	if (helperMeta?.ownerShId === shId) return true;
	return lanes === undefined ? false : belongsToStaff(lanes.harness, input.conversationId, shId, context);
}

export function createStaffLaneExtension(
	lanes: () => Lanes | undefined,
	shWorkdir: string,
	activity?: ReturnType<typeof prepareActivity>,
): Extension {
	const shInstructions = createInstructionsReader(join(shWorkdir, "AGENTS.md"));
	const activityTool = activity?.tool(lanes);
	return defineExtension({
		name: STAFF_LANE_EXTENSION,
		tools: [
			...(activityTool === undefined ? [] : [activityTool]),
			defineTool({
				name: "escalate",
				description: uiText("escalateDescription"),
				parameters: obj(
					{
						about: str({ minLength: 1, description: "The id of the input this report is about" }),
						decisionFor: opt(
							str({
								pattern: "^(pi|owner)$",
								description: "Who must decide: pi or owner. Required for factory alerts.",
							}),
						),
						text: str({
							minLength: 1,
							description: "Decision or action required from pi or the owner, with the facts needed to take it",
						}),
					},
					{ open: true },
				),
				replay: "safe",
				execute: async ({ about, text, decisionFor }, api, context) => {
					const current = lanes();
					if (current === undefined) throw new Error("lanes are off (PI_LANES is not 1)");
					const status = await escalate(current, api, about, text, context, decisionFor);
					await escalateTestHooks.afterCommit?.(context);
					const said = uiText(status === "admitted" ? "escalateAdmitted" : "escalateKnown", { about });
					return { output: [{ type: "text" as const, text: said }] };
				},
			}),
		],
		wraps: [
			// The staff lane and its helpers (determined by stored owner, never by cwd match) read the staff lane's AGENTS.md, never pi's.
			wrapSection("agents_md", (base) => ({
				...base,
				render: async (input, context) =>
					(await isStaffConversationForPrompt(lanes(), input, context))
						? shInstructions()
						: base.render(input, context),
			})),
		],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					const current = lanes();
					if (current !== undefined) await syncStaffRunScope(current.harness, api.conversationId, context);
					return undefined;
				},
			}),
			hook(ToolTask, {
				beforeTool: (call, api, context) => {
					const current = lanes();
					return current === undefined ? undefined : beforeStaffTool(current, call, api, context);
				},
				afterTool: (call, result, api, context) => {
					const current = lanes();
					return current === undefined ? undefined : afterStaffTool(current, call, result, api, context);
				},
			}),
		],
	});
}

/**
 * With `PI_LANES=1`: validate `PI_LANES_SH_WORKDIR` (fail closed with a clear log error if missing, non-directory, or
 * matching pi's workdir), install `STAFF_LANE_EXTENSION` before `Harness.open`, and return the function that opens the lanes
 * after it. Otherwise nothing is installed and the function returns undefined (lanes off, behavior identical to 0.2.0).
 */
export function prepareLanes(
	env: Readonly<Record<string, string | undefined>>,
	registry: { install(extension: Extension): void },
	options: { readonly piWorkdir: string; readonly log: Logger; readonly activity?: ReturnType<typeof prepareActivity> },
): (deps: Parameters<typeof openLanes>[1]) => Lanes | undefined {
	if (env.PI_LANES !== "1") return () => undefined;
	let shWorkdir: string;
	try {
		shWorkdir = validateShWorkdir(env.PI_LANES_SH_WORKDIR, options.piWorkdir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		options.log.error("lanes_start_refused", { error: message });
		throw new StartupError(message, 1);
	}
	let lanes: Lanes | undefined;
	registry.install(createStaffLaneExtension(() => lanes, shWorkdir, options.activity));
	return (deps) => {
		lanes = openLanes(env, { ...deps, activity: options.activity?.enabled });
		return lanes;
	};
}
