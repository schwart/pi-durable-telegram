import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTexts, reloadTexts, staffName, TEXT_DEFAULTS, text, textsProblems } from "../../src/runtime/texts.ts";

test("texts: neutral defaults, {staff} everywhere, placeholders filled once", () => {
	reloadTexts({});
	assert.equal(staffName(), "Staff");
	assert.equal(text("stopDone"), "Staff stopped.");
	assert.equal(text("escalateReport", { about: "a:1", text: "need {staff}" }), "[Staff → pi, re a:1] need {staff}");
	assert.equal(
		text("stuckNotice", { task: 7, minutes: 31, inputs: 2 }).startsWith("[Staff stuck] the Staff run (task 7)"),
		true,
	);
	for (const value of Object.values(TEXT_DEFAULTS)) assert.doesNotMatch(value, /[Ѐ-ӿ]/, "defaults are English");
});

test("texts: PI_TEXTS replaces keys; a broken file or unknown key keeps the defaults and is reported", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdt-texts-"));
	try {
		const path = join(dir, "texts.json");
		await writeFile(
			path,
			JSON.stringify({ staff: "Ops", stopDone: "{staff} has stopped.", nope: "x", stopNothing: "" }),
		);
		const loaded = loadTexts({ PI_TEXTS: path });
		assert.equal(loaded.texts.staff, "Ops");
		assert.equal(loaded.texts.stopNothing, TEXT_DEFAULTS.stopNothing);
		assert.deepEqual(loaded.problems, [
			"PI_TEXTS: unknown key nope",
			"PI_TEXTS: stopNothing must be a non-empty string",
		]);
		reloadTexts({ PI_TEXTS: path });
		assert.equal(text("stopDone"), "Ops has stopped.");
		await writeFile(path, "{ broken");
		reloadTexts({ PI_TEXTS: path });
		assert.equal(text("stopDone"), "Staff stopped.");
		assert.equal(textsProblems().length, 1);
	} finally {
		reloadTexts({});
		await rm(dir, { recursive: true, force: true });
	}
});
