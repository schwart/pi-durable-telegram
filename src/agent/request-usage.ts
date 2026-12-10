import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	AssistantMessage,
	Models,
	ModelsDeferredFetchOptions,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Logger } from "../runtime/log.ts";

export const USAGE_FILE = "model-requests.sqlite";
const ORIGIN = Symbol.for("pi-durable-telegram.request-origin");
type Origin = { conversation: number; task: number; kind: "generation" | "compaction" | "poll" };
type Attributed<T> = T & { [ORIGIN]?: Origin };

export async function openRequestUsage(dataDir: string, models: Models, log: Logger) {
	const db = new DatabaseSync(join(dataDir, USAGE_FILE));
	db.exec(
		"CREATE TABLE IF NOT EXISTS requests (" +
			"id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, conversation INTEGER NOT NULL, task INTEGER NOT NULL," +
			"kind TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL," +
			"input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, total INTEGER)",
	);
	const insert = db.prepare(
		"INSERT INTO requests (started_at, conversation, task, kind, provider, model, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
	);
	const update = db.prepare(
		"UPDATE requests SET status = ?, input = ?, output = ?, cache_read = ?, cache_write = ?, total = ? WHERE id = ?",
	);
	let closed = false;
	function start(origin: Origin, model: { provider: string; id: string }) {
		return insert.run(Date.now(), origin.conversation, origin.task, origin.kind, model.provider, model.id)
			.lastInsertRowid;
	}
	function finish(id: number | bigint, message?: AssistantMessage) {
		if (closed) return;
		const usage = message?.usage;
		try {
			update.run(
				message?.stopReason ?? "error",
				usage?.input ?? null,
				usage?.output ?? null,
				usage?.cacheRead ?? null,
				usage?.cacheWrite ?? null,
				usage?.totalTokens ?? null,
				id,
			);
		} catch {
			// The request was already sent. Preserve the pending row and the user's response.
			log.error("model_request_usage_write_failed", { request: String(id) });
		}
	}
	function settled<T extends Promise<AssistantMessage>>(id: number | bigint, work: T): T {
		void work.then(
			(message) => finish(id, message),
			() => finish(id),
		);
		return work;
	}
	function dispatch<T extends Promise<AssistantMessage>>(
		origin: Origin,
		model: { provider: string; id: string },
		send: () => T,
	): T {
		const id = start(origin, model);
		try {
			return settled(id, send());
		} catch (error) {
			finish(id);
			throw error;
		}
	}
	const observed: Pick<Models, "streamSimple" | "completeSimple" | "fetchDeferred"> = {
		streamSimple(model, context, options?: Attributed<ModelsSimpleStreamOptions>) {
			const origin = options?.[ORIGIN];
			if (options === undefined || origin === undefined) return models.streamSimple(model, context, options);
			const { [ORIGIN]: _origin, ...providerOptions } = options;
			const id = start(origin, model);
			try {
				const stream = models.streamSimple(model, context, providerOptions);
				settled(id, stream.result());
				return stream;
			} catch (error) {
				finish(id);
				throw error;
			}
		},
		completeSimple(model, context, options?: Attributed<ModelsSimpleStreamOptions>) {
			const origin = options?.[ORIGIN];
			if (options === undefined || origin === undefined) return models.completeSimple(model, context, options);
			const { [ORIGIN]: _origin, ...providerOptions } = options;
			return dispatch(origin, model, () => models.completeSimple(model, context, providerOptions));
		},
		fetchDeferred(model, handle, options?: Attributed<ModelsDeferredFetchOptions>) {
			const origin = options?.[ORIGIN];
			if (options === undefined || origin === undefined) return models.fetchDeferred(model, handle, options);
			const { [ORIGIN]: _origin, ...providerOptions } = options;
			return dispatch(origin, model, () => models.fetchDeferred(model, handle, providerOptions));
		},
	};
	return {
		models: new Proxy(models, {
			get(target, property) {
				if (Object.hasOwn(observed, property)) return Reflect.get(observed, property);
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}),
		close: () => {
			closed = true;
			db.close();
		},
	};
}
