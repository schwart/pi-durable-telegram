import { createHash, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { staffName } from "../runtime/texts.ts";
import { ESCALATION_SOURCE } from "./route.ts";

export class LaneError extends Error {}
export class LaneAuthError extends LaneError {}
export class LaneConflictError extends LaneError {}

/** Sources produced inside the engine itself: never accepted from external `pi-intake` callers. */
const INTERNAL_SOURCES: ReadonlySet<string> = new Set(["lanes", ESCALATION_SOURCE]);

/** Id prefixes reserved for engine-internal ledger and submission keys (escalations, watchdog, stop, helpers). */
const RESERVED_ID_PREFIXES: readonly string[] = [
	"esc:",
	"stuck:",
	"internal:",
	"stop:",
	"helper:",
	"helper-report:",
	"in:",
];

export function assertExternalIdAllowed(id: string): void {
	if (!id) return;
	for (const prefix of RESERVED_ID_PREFIXES) {
		if (id.startsWith(prefix)) {
			throw new LaneError(`reserved internal id prefix "${prefix}" is not allowed for external inputs`);
		}
	}
}

export type ProducerBinding = { readonly tokenFile: string };

type RawProducers = Record<string, unknown>;

function parseBinding(raw: unknown, baseDir: string): ProducerBinding | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const file = (raw as { tokenFile?: unknown }).tokenFile;
	if (typeof file !== "string" || file.trim() === "") return undefined;
	const trimmed = file.trim();
	return { tokenFile: isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed) };
}

function extractProducersObject(parsed: unknown, separateFile: boolean): RawProducers | undefined {
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const obj = parsed as Record<string, unknown>;
	if (obj.producers !== undefined) {
		if (obj.producers === null || typeof obj.producers !== "object" || Array.isArray(obj.producers)) return undefined;
		return obj.producers as RawProducers;
	}
	return separateFile ? obj : undefined;
}

/**
 * Read producer-to-source bindings from `producersPath` (a separate JSON file) or from the `"producers"` field of
 * `allowPath` (`lanes.json`). Unreadable or malformed config returns an empty map (fail closed).
 */
export function readProducers(allowPath: string, producersPath?: string): Map<string, ProducerBinding> {
	const path = producersPath ?? allowPath;
	const out = new Map<string, ProducerBinding>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return out;
	}
	const raw = extractProducersObject(parsed, producersPath !== undefined);
	if (raw === undefined) return out;
	const baseDir = dirname(resolve(path));
	for (const [src, entry] of Object.entries(raw)) {
		const binding = parseBinding(entry, baseDir);
		if (binding !== undefined) out.set(src, binding);
	}
	return out;
}

const MAX_TOKEN_FILE_BYTES = 65_536;

function openTokenFd(path: string): number {
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	try {
		return openSync(path, flags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ELOOP") throw new LaneAuthError(`producer token file must not be a symlink: ${path}`);
		throw new LaneAuthError(`producer token file is unreadable: ${path}`);
	}
}

function verifyTokenStat(fd: number, path: string, expectedUid: number | undefined): void {
	const info = fstatSync(fd);
	if (!info.isFile()) throw new LaneAuthError(`producer token file must be a regular file: ${path}`);
	const mode = info.mode & 0o7777;
	if (mode !== 0o600) {
		throw new LaneAuthError(`producer token file must have mode 0600 (got 0${mode.toString(8)}): ${path}`);
	}
	if (expectedUid !== undefined && info.uid !== expectedUid) {
		throw new LaneAuthError(`producer token file must be owned by uid ${expectedUid} (got ${info.uid}): ${path}`);
	}
	if (info.size > MAX_TOKEN_FILE_BYTES) {
		throw new LaneAuthError(`producer token file is too large: ${path}`);
	}
}

/**
 * Open a producer's token file with `O_NOFOLLOW`, verify regular file type, exact mode `0600` (full `07777` mask),
 * and owner via `fstat` on the same descriptor, then read from that descriptor and close it.
 */
export function readTokenFile(path: string, options?: { readonly expectedUid?: number }): string {
	const fd = openTokenFd(path);
	try {
		verifyTokenStat(fd, path, options?.expectedUid ?? process.getuid?.());
		const raw = readFileSync(fd, "utf8").trim();
		if (raw === "") throw new LaneAuthError(`producer token file is empty: ${path}`);
		return raw;
	} catch (error) {
		if (error instanceof LaneAuthError) throw error;
		throw new LaneAuthError(`producer token file is unreadable: ${path}`);
	} finally {
		closeSync(fd);
	}
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison of secrets via SHA-256 digests (no length leak). */
export function tokensMatch(provided: string, expected: string): boolean {
	return timingSafeEqual(digest(provided), digest(expected));
}

/**
 * Verify that the caller holds the secret bound to `src` before processing the passport or touching the database.
 * Fails closed when bindings are missing, the token file is not 0600, or the token does not match.
 */
export function authorizeProducer(options: {
	readonly src: string;
	readonly token?: string | undefined;
	readonly allowPath: string;
	readonly producersPath?: string | undefined;
}): void {
	const { src, token, allowPath, producersPath } = options;
	if (!src || INTERNAL_SOURCES.has(src)) {
		throw new LaneAuthError(`unauthorized producer source: ${src || "<empty>"}`);
	}
	const binding = readProducers(allowPath, producersPath).get(src);
	if (binding === undefined) throw new LaneAuthError(`no producer credentials configured for ${src}`);
	if (typeof token !== "string" || token.trim() === "") {
		throw new LaneAuthError(`missing producer token for ${src}`);
	}
	const expected = readTokenFile(binding.tokenFile);
	if (!tokensMatch(token.trim(), expected)) {
		throw new LaneAuthError(`invalid producer token for ${src}`);
	}
}

function canonicalDir(path: string): string {
	const resolved = resolve(path);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function sameDirectory(a: string, b: string): boolean {
	return canonicalDir(a) === canonicalDir(b);
}

/**
 * Validate `PI_LANES_SH_WORKDIR`: required when `PI_LANES=1`, must point to an existing directory distinct from pi's
 * working directory so the staff lane never inherits pi's workspace or AGENTS.md.
 */
export function validateShWorkdir(raw: string | undefined, piWorkdir: string): string {
	const trimmed = raw?.trim();
	if (!trimmed) {
		throw new Error(
			`PI_LANES=1 requires PI_LANES_SH_WORKDIR: a dedicated directory for ${staffName()}, distinct from PI_WORKDIR`,
		);
	}
	const dir = resolve(trimmed);
	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(dir);
	} catch {
		throw new Error(`PI_LANES_SH_WORKDIR does not exist or is not accessible: ${dir}`);
	}
	if (!info.isDirectory()) throw new Error(`PI_LANES_SH_WORKDIR is not a directory: ${dir}`);
	if (sameDirectory(dir, piWorkdir)) {
		throw new Error(`PI_LANES_SH_WORKDIR must differ from PI_WORKDIR (${dir})`);
	}
	return dir;
}
