/**
 * pi-intake — local entry of machine inputs into the running pi-durable-telegram (ARCH-MSG-1203).
 *
 *   pi-intake --src <source> --cls <class> --id <id> [--token-file <path>] [--stream <s> --from <read position> --pos <p>] < text
 *   pi-intake --position <source> <stream> [--token-file <path>]
 *
 * The text is read whole from stdin; its UTF-8 length and sha256 travel with it, and the engine refuses a body that
 * does not match. The producer secret is read from `--token-file` or `PI_INTAKE_TOKEN_FILE` (never passed on argv).
 * Exit codes:
 *   0  — admitted or already known (the reply after the commit, printed as `admitted <lane>` / `known <lane>`)
 *   65 — refused (bad request, length or hash): fix the sender
 *   75 — the engine is not reachable or did not answer: keep the input, retry with the same id
 *   76 — stale: the stream position moved since `--from` was read, nothing admitted: re-read with `--position`
 *   77 — unauthorized: missing, invalid, or misconfigured producer credentials for `--src`
 * Socket: `PI_LANES_SOCKET`, default `$PI_DATA_DIR/pi-intake.sock` or `~/.pi-durable-telegram/pi-intake.sock`.
 */
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { readTokenFile } from "../lanes/auth.ts";

const EX_OK = 0;
const EX_DATAERR = 65;
export const EX_TEMPFAIL = 75;
const EX_STALE = 76;
const EX_NOPERM = 77;
const TIMEOUT_MS = Number(process.env.PI_INTAKE_TIMEOUT_MS ?? 20_000);

function socketPath(): string {
	if (process.env.PI_LANES_SOCKET) return process.env.PI_LANES_SOCKET;
	const dataDir = process.env.PI_DATA_DIR ?? join(homedir(), ".pi-durable-telegram");
	return join(dataDir, "pi-intake.sock");
}

function arg(argv: readonly string[], name: string): string | undefined {
	const at = argv.indexOf(name);
	return at >= 0 ? argv[at + 1] : undefined;
}

function readToken(argv: readonly string[]): { ok: true; token?: string } | { ok: false; error: string } {
	const file = arg(argv, "--token-file") ?? process.env.PI_INTAKE_TOKEN_FILE;
	if (!file) return { ok: true };
	try {
		return { ok: true, token: readTokenFile(file) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : `cannot read token file: ${file}` };
	}
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** Send one JSON line, read one JSON line back; undefined when the engine is not reachable or silent. */
export function request(
	path: string,
	body: object,
	timeoutMs = TIMEOUT_MS,
): Promise<Record<string, unknown> | undefined> {
	return new Promise((resolve) => {
		let reply = "";
		let done = false;
		const finish = (value: Record<string, unknown> | undefined) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const socket = connect(path, () => socket.write(`${JSON.stringify(body)}\n`));
		const timer = setTimeout(() => finish(undefined), timeoutMs);
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			reply += chunk;
			const end = reply.indexOf("\n");
			if (end < 0) return;
			try {
				finish(JSON.parse(reply.slice(0, end)) as Record<string, unknown>);
			} catch {
				finish(undefined);
			}
		});
		socket.on("error", () => finish(undefined));
		socket.on("end", () => finish(undefined));
	});
}

function refusalCode(reply: Record<string, unknown>): number {
	if (reply.code === "unauthorized") return EX_NOPERM;
	return reply.retry === true ? EX_TEMPFAIL : EX_DATAERR;
}

async function positionMain(path: string, argv: readonly string[], src: string, token?: string): Promise<number> {
	const stream = argv[argv.indexOf("--position") + 2];
	const reply = await request(path, { op: "position", src, stream, ...(token === undefined ? {} : { token }) });
	if (reply === undefined) return EX_TEMPFAIL;
	if (reply.ok !== true) {
		process.stderr.write(`pi-intake: ${String(reply.error)}\n`);
		return refusalCode(reply);
	}
	process.stdout.write(`${reply.pos ?? ""}\n`);
	return EX_OK;
}

function admitBody(
	argv: readonly string[],
	text: string,
	src: string,
	cls: string,
	expectedLane?: string,
	token?: string,
): Record<string, unknown> {
	const stream = arg(argv, "--stream");
	const from = arg(argv, "--from");
	return {
		op: expectedLane === undefined ? "admit" : "admit-lane",
		src,
		cls,
		...(expectedLane === undefined ? {} : { expectedLane }),
		id: arg(argv, "--id"),
		text,
		len: Buffer.byteLength(text, "utf8"),
		sha256: createHash("sha256").update(text, "utf8").digest("hex"),
		...(token === undefined ? {} : { token }),
		...(stream === undefined ? {} : { stream, pos: arg(argv, "--pos") }),
		...(from === undefined ? {} : { from }),
	};
}

/** Exit code and output for the engine's reply to an admit. */
function answer(path: string, reply: Record<string, unknown> | undefined): number {
	if (reply === undefined) {
		process.stderr.write(`pi-intake: no answer from ${path}; keep the input and retry with the same id\n`);
		return EX_TEMPFAIL;
	}
	if (reply.ok !== true) {
		process.stderr.write(`pi-intake: ${String(reply.error)}\n`);
		return refusalCode(reply);
	}
	if (reply.status === "stale") {
		process.stdout.write(`stale ${String(reply.pos)}\n`);
		return EX_STALE;
	}
	process.stdout.write(`${String(reply.status)} ${String(reply.lane)}\n`);
	return EX_OK;
}

export async function main(argv: readonly string[]): Promise<number> {
	const path = socketPath();
	const loaded = readToken(argv);
	if (!loaded.ok) {
		process.stderr.write(`pi-intake: ${loaded.error}\n`);
		return EX_NOPERM;
	}
	const position = arg(argv, "--position");
	if (position !== undefined) return positionMain(path, argv, position, loaded.token);
	const strict = argv.includes("--expect-lane");
	const lane = arg(argv, "--expect-lane");
	const src = arg(argv, strict ? "--source" : "--src");
	const cls = arg(argv, strict ? "--class" : "--cls");
	if (!src || !cls || !arg(argv, "--id") || (strict && lane !== "pi" && lane !== "sh")) {
		process.stderr.write(
			"usage: pi-intake --src <source> --cls <class> --id <id> [--token-file <path>] [--stream S --from F --pos P] < text\n",
		);
		process.stderr.write("   or: pi-intake --expect-lane <pi|sh> --source <source> --class <class> --id <id> < text\n");
		return EX_DATAERR;
	}
	return answer(path, await request(path, admitBody(argv, await readStdin(), src, cls, lane, loaded.token)));
}
