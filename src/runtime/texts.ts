import { readFileSync } from "node:fs";

/**
 * Texts the engine shows to the owner or to the model: the staff lane's name, `/stop sh` replies, the activity card,
 * the `bot_note` and `escalate` tools, the stuck-lane notice and the failed-compaction notice. Defaults are neutral
 * English. An installation replaces any of them with `PI_TEXTS=<path to a JSON object>`: keys below, string values;
 * `{name}` placeholders are filled in, `{staff}` everywhere. A missing or broken file keeps the defaults and is named in
 * `textsProblems()`. Read once per process.
 */
export const TEXT_DEFAULTS = Object.freeze({
	/** The quiet lane `sh`: its name in replies, tool descriptions and notices. */
	staff: "Staff",
	stopStillRunAndHelpers: "{staff} is stopping; its run and {helpers} are still finishing.",
	stopStillRun: "{staff} is stopping; its run is still finishing.",
	stopStillHelper: "{staff} is stopping; {helpers} is still finishing.",
	stopStillHelpers: "{staff} is stopping; {helpers} are still finishing.",
	stopStopping: "{staff} is stopping.",
	stopHelperOne: "helper {names}",
	stopHelperMany: "helpers {names}",
	stopNotActive: "{staff} lane is not active.",
	stopNothing: "{staff}: nothing is running.",
	stopDone: "{staff} stopped.",
	stopDoneQueued: "{staff} stopped. {queued} queued message(s) will continue.",
	activityHeading: "{staff} · recent actions",
	botNoteDescription:
		"{staff} only, after finished work on a machine input: one short line to the owner in the {staff} bot. " +
		"No codes or paths. Skip it for a check without action. The card updates after the run ends.",
	botNoteNeedsMachineInput: "bot_note needs a machine input of the {staff} lane",
	botNoteOnlyStaff: "bot_note works only in the {staff} lane",
	botNoteOneLine: "One line of up to 300 characters is needed",
	botNoteQueued: "Line recorded.",
	botNoteKnown: "A line for this run is already recorded.",
	escalateDescription:
		"Use for a decision or action that requires pi or the owner. Report routine work through bot_note. " +
		"{staff} only: report to pi (and through pi to the owner) about one input you work on. `about` is the input's id " +
		"from its header (for example notice:wake_pi:T12:e34). The report reaches pi once, even if this call repeats.",
	escalateReport: "[{staff} → pi, re {about}] {text}",
	escalateAdmitted: "Escalation on {about}: passed to pi.",
	escalateKnown: "Escalation on {about}: already passed to pi earlier.",
	stuckNotice:
		"[{staff} stuck] the {staff} run (task {task}) has been running {minutes} min, inputs in the run: {inputs}. " +
		"/stop sh stops the {staff} run and continues the queue.",
	unknownClass: "[unknown class {src}/{cls}] {text}",
	compactionFailed:
		"⚠ The run stopped: the conversation memory could not be compacted. The next message retries the compaction " +
		"automatically.",
});

export type TextKey = keyof typeof TEXT_DEFAULTS;
export type Texts = { readonly [K in TextKey]: string };

let loaded: { texts: Texts; problems: string[] } | undefined;

/** Parse the texts from `env.PI_TEXTS`. Pure apart from reading that file. */
export function loadTexts(env: NodeJS.ProcessEnv = process.env): { texts: Texts; problems: string[] } {
	const texts: Record<string, string> = { ...TEXT_DEFAULTS };
	const problems: string[] = [];
	const path = env.PI_TEXTS?.trim();
	if (path === undefined || path === "") return { texts: texts as Texts, problems };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		problems.push(`PI_TEXTS: cannot read ${path}: ${String(error)}`);
		return { texts: texts as Texts, problems };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		problems.push("PI_TEXTS: the file must hold a JSON object");
		return { texts: texts as Texts, problems };
	}
	for (const [key, value] of Object.entries(parsed)) {
		const problem = textProblem(key, value);
		if (problem === undefined) texts[key] = value as string;
		else problems.push(problem);
	}
	return { texts: texts as Texts, problems };
}

function textProblem(key: string, value: unknown): string | undefined {
	if (!Object.hasOwn(TEXT_DEFAULTS, key)) return `PI_TEXTS: unknown key ${key}`;
	if (typeof value !== "string" || value === "") return `PI_TEXTS: ${key} must be a non-empty string`;
	return undefined;
}

function current(): { texts: Texts; problems: string[] } {
	loaded ??= loadTexts();
	return loaded;
}

/** Problems found reading `PI_TEXTS`, for one startup warning. */
export function textsProblems(): readonly string[] {
	return current().problems;
}

/** Test seam: read the texts again from `env` (default `process.env`). */
export function reloadTexts(env: NodeJS.ProcessEnv = process.env): void {
	loaded = loadTexts(env);
}

/** The text `key` with `{name}` placeholders filled from `vars`; `{staff}` is always the staff lane's name. */
export function text(key: TextKey, vars: Readonly<Record<string, string | number>> = {}): string {
	const { texts } = current();
	const all: Record<string, string | number> = { staff: texts.staff, ...vars };
	return texts[key].replace(/\{(\w+)\}/g, (match, name: string) =>
		Object.hasOwn(all, name) ? String(all[name]) : match,
	);
}

/** The staff lane's name. */
export function staffName(): string {
	return current().texts.staff;
}
