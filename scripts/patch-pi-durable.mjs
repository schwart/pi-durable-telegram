// Version-pinned upstream patch: no fork and no patch-tool runtime dependency.
// Resolve from this package so both hoisted and nested npm dependencies work.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const root = dirname(dirname(require.resolve("@earendil-works/pi-durable")));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (manifest.version !== "1.7.0") throw new Error(`INF-18: unsupported pi-durable ${manifest.version}`);
const target = join(root, "dist/harness/generation.js");
const source = readFileSync(target, "utf8");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const originalSha = "c47cbc7bedfb6e073dfee740acc7f3caceebdbc27ef714da0db3e13bb5c8134d";
const patchedSha = "304eaa8bf0733491a1a7e4242b9ba4d71283ce11bbed273cbb8e8f02b37e1ce9";
const before =
	'    // An overflow is never retried: only a compaction can make the next request fit.\n    const retry = message.stopReason === "error" &&\n        !overflow &&\n        isRetryableAssistantError(message) &&\n        policy.enabled &&\n        attempt <= policy.maxRetries;\n    const until = retry ? runtime.now() + retryDelayMs(policy, attempt) : 0;\n';
const after =
	'    // An overflow is never retried: only a compaction can make the next request fit.\n    // INF-18: allow the external OAuth owner to rotate access during 10/20/40 s backoffs.\n    const authRotation = message.stopReason === "error" &&\n        !overflow &&\n        /\\b401\\b[\\s\\S]*\\b(authentication_error|revoked|expired)\\b|\\baccess token has been revoked\\b/i.test(message.errorMessage ?? "") &&\n        attempt <= 3;\n    const retry = policy.enabled && (authRotation || (message.stopReason === "error" &&\n        !overflow &&\n        isRetryableAssistantError(message) &&\n        attempt <= policy.maxRetries));\n    const until = retry ? runtime.now() + (authRotation ? 10000 * 2 ** (attempt - 1) : retryDelayMs(policy, attempt)) : 0;\n';

// Later stages (T2003, compaction) leave these checksums; each counts as "already applied" for the stages before it.
const generationFinal = "bbe177b92f3818da0c6b891bfca5af96054b4e5a54aba4f9aed95571627ef4de";
const compactionFinal = "2ff8ba0f010b517dc3406f8dad46e789c245eade91745bf1e89af1fbd58eace0";
if (
	sha(source) === patchedSha ||
	sha(source) === "cf878d2976dcc7b8d569632bc2e0a9db6ffb62db447a70069ffa60836e641104" ||
	sha(source) === generationFinal
) {
	console.log("INF-18: pi-durable 1.7.0 auth retry patch already applied");
} else {
	if (sha(source) !== originalSha) throw new Error("INF-18: unexpected generation.js; refusing to patch");
	const patched = source.replace(before, after);
	if (sha(patched) !== patchedSha) throw new Error("INF-18: patched generation.js checksum mismatch");
	writeFileSync(target, patched);
	console.log("INF-18: applied pi-durable 1.7.0 auth retry patch");
}

// T2003: let the Telegram gateway identify model attempts and preserve priority at the durable boundary.
function patch(file, base, candidate, changes, later = []) {
	const path = join(root, "dist/harness", file);
	const current = readFileSync(path, "utf8");
	if (sha(current) === candidate || later.includes(sha(current))) return;
	if (sha(current) !== base) throw new Error(`T2003: unexpected ${file}`);
	let next = current;
	for (const [from, to] of changes) {
		if (next.split(from).length !== 2) throw new Error(`T2003: ambiguous patch in ${file}`);
		next = next.replace(from, to);
	}
	if (sha(next) !== candidate) throw new Error(`T2003: patch checksum ${file}`);
	writeFileSync(path, next);
	console.log(`patched ${file} ${sha(next)}`);
}

const requestOrigin = (kind) =>
	'[Symbol.for("pi-durable-telegram.request-origin")]: { conversation: Number(runtime.conversationId), task: Number(runtime.taskId), kind: "' +
	kind +
	'" }';

patch(
	"generation.js",
	patchedSha,
	"cf878d2976dcc7b8d569632bc2e0a9db6ffb62db447a70069ffa60836e641104",
	[
		[
			"const events = runtime.models.streamSimple(model, { messages: [...messages] }, options);",
			`const events = runtime.models.streamSimple(model, { messages: [...messages] }, { ...options, ${requestOrigin("generation")} });`,
		],
		[
			"const message = await runtime.models.fetchDeferred(model, handle, {\n",
			`const message = await runtime.models.fetchDeferred(model, handle, {\n                ${requestOrigin("poll")},\n`,
		],
	],
	[generationFinal],
);
patch(
	"compaction.js",
	"b5cc2294787fdf3513f42a6398cb1d3575ded6c0cf8dd9104e7819a9a7aafaba",
	"21f7e68562a06277e5d398d56ddeb0b54439e3a1bce21e3fc09a22450112fce4",
	[
		[
			"const message = await runtime.models.completeSimple(model, { messages }, options);",
			`const message = await runtime.models.completeSimple(model, { messages }, { ...options, ${requestOrigin("compaction")} });`,
		],
	],
	[compactionFinal],
);
patch(
	"inbox.js",
	"805cf9dbb0d19371bc6d7747e11f69b662de1f20aba1e20b1bd7cb8450a91436",
	"026d7e2f72d3f8bf0a4d90b5aa67957a396f8f31f694c1ba8864a2b0bc012c63",
	[
		[
			"    const pick = (mode, queueMode) => {",
			"    const owner = (item) => item.telegramOwner === true;\n" +
				'    const preferOwner = items.some((item) => item.mode !== "write" && (final || item.mode === "steer") && owner(item));\n' +
				"    const pick = (mode, queueMode) => {",
		],
		["(item.mode === mode ? [index] : [])", "(item.mode === mode && (!preferOwner || owner(item)) ? [index] : [])"],
	],
);

patch(
	"submissions.js",
	"e8f0314825d70fff8200e7626198cb73e607d1f597439cbdde0abe09cbdba2d6",
	"2aefc8ae5c4e96a37d92ca1cdcc1bb9f26357319ddba0959b9f32c4fdee2d8e1",
	[
		[
			"items.push({ id, mode, content, ...entry,",
			'items.push({ id, mode, content, ...entry, ...(/^tg:[0-9]+:/.test(draft.requestId ?? "") ? { telegramOwner: true } : {}),',
		],
	],
);

// Compaction (summary size guard, PI_COMPACT_* settings, a smaller target after a token-limited summary) and a failed
// blocking compaction that names its task, so the gateway can route it (T2568, T2569). Exact replacements, checked by
// checksum before and after; an unknown source is left intact.
const compactionPatch = JSON.parse(readFileSync(new URL("./pi-durable-compaction.json", import.meta.url), "utf8"));
patch(
	"generation.js",
	"cf878d2976dcc7b8d569632bc2e0a9db6ffb62db447a70069ffa60836e641104",
	generationFinal,
	compactionPatch["generation.js"],
);
patch(
	"compaction.js",
	"21f7e68562a06277e5d398d56ddeb0b54439e3a1bce21e3fc09a22450112fce4",
	compactionFinal,
	compactionPatch["compaction.js"],
);
