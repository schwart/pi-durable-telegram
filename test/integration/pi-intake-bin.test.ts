import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("pi-intake follows the npm bin symlink and exits 75 when the socket is absent", (t) => {
	const root = mkdtempSync(join(tmpdir(), "intake-bin-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const installed = join(root, "node_modules", "pi-durable-telegram");
	const binDir = join(root, "node_modules", ".bin");
	mkdirSync(installed, { recursive: true });
	mkdirSync(binDir);
	copyFileSync(join(repo, "package.json"), join(installed, "package.json"));
	execFileSync(
		process.execPath,
		[join(repo, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(installed, "dist")],
		{ cwd: repo, encoding: "utf8", timeout: 60_000 },
	);
	const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
	const target = join(installed, manifest.bin["pi-intake"]);
	const entry = join(binDir, "pi-intake");
	chmodSync(target, 0o755);
	symlinkSync(relative(binDir, target), entry);

	const socket = join(root, "absent.sock");
	const run = (program: string) =>
		spawnSync(program, ["--src", "book", "--cls", "factory.wake_pi", "--id", "notice:wake_pi:offline"], {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
				PI_LANES_SOCKET: socket,
				PI_INTAKE_TOKEN_FILE: "",
			},
			input: "offline wake fixture",
			timeout: 5_000,
		});
	const direct = run(target);
	const viaBin = run(entry);
	for (const [label, result] of [
		["direct", direct],
		["via .bin", viaBin],
	] as const) {
		t.diagnostic(
			`${label}: exit=${result.status} stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`,
		);
		assert.ifError(result.error);
		assert.equal(result.status, 75, label);
		assert.equal(result.stdout, "", label);
		assert.ok(result.stderr.includes(`no answer from ${socket}`), label);
	}
});
