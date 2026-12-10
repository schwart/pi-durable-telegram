import type { Context } from "@earendil-works/chord/context";
import { defineTask, type RunningTask, type TaskRuntime } from "@earendil-works/pi-durable";
import { guardPhase } from "./phase-guard.ts";
import { sendPhase } from "./send-phase.ts";
import type { DeliverInput, DeliverState, DeliveryDeps, SendState, WaitState } from "./types.ts";
import { waitPhase } from "./wait-phase.ts";

export const DELIVER_TASK = "tg.deliver";

/**
 * One background, conversation-owned task per admitted Telegram message: it submits the message, streams the
 * preview and delivers the answer. Durable checkpoints make delivery survive restarts.
 */
type RoutedDelivery = Pick<DeliveryDeps, "log" | "onFatal"> & {
	readonly name: string;
	readonly route: (input: DeliverInput) => DeliveryDeps | undefined;
};

export function createDeliverTask(deps: DeliveryDeps | RoutedDelivery) {
	type Runtime = TaskRuntime<DeliverInput, DeliverState, null, object>;
	function run<Checkpoint extends DeliverState>(
		phase: (
			task: RunningTask<DeliverInput, Checkpoint, null>,
			runtime: Runtime,
			context: Context,
			route: DeliveryDeps,
		) => Promise<void>,
	) {
		return (task: RunningTask<DeliverInput, Checkpoint, null>, runtime: Runtime, context: Context) =>
			guardPhase(task.state.checkpoint.phase, runtime.signal, deps, () => {
				const route = "route" in deps ? deps.route(task.input) : deps;
				// Keep pending lane replies durable while their bot is disabled or its identity has changed.
				if (route === undefined) return runtime.sleepUntil(runtime.now() + 60_000, task.state.checkpoint, context);
				return phase(task, runtime, context, route);
			});
	}
	return defineTask<DeliverInput, DeliverState, null>({
		name: "name" in deps ? deps.name : DELIVER_TASK,
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: run<WaitState>(waitPhase),
			send: run<SendState>(sendPhase),
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

export type DeliverTask = ReturnType<typeof createDeliverTask>;
