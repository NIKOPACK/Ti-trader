import { ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
import type { ModelWorkerRequest } from "./model-process.ts";
import { failureCode } from "./runtime.ts";
import { runWorkerDecision } from "./worker-session.ts";

// Entry point of the forked model worker. The decision logic lives in worker-session.ts, so importing it
// never registers process-level listeners.
if (process.send) {
	process.once("message", (message: unknown) => {
		if (
			!message ||
			typeof message !== "object" ||
			!("kind" in message) ||
			message.kind !== "start" ||
			!("request" in message)
		) {
			process.send!({ kind: "error", reason: "invalid-start-message" });
			return;
		}
		const request = message.request as ModelWorkerRequest;
		// The worker environment is allowlisted; extensions such as market-lab (saved strategies) resolve their
		// files from the agent directory, which must match the parent's.
		process.env[ENV_AGENT_DIR] = request.agentDir;
		const controller = new AbortController();
		const stop = (): void => controller.abort();
		process.on("SIGTERM", stop);
		void runWorkerDecision(
			request,
			{
				send: (outgoing) => process.send?.(outgoing),
				listen: (handler) => {
					process.on("message", handler);
					return () => process.removeListener("message", handler);
				},
			},
			{ signal: controller.signal },
		)
			.catch((error) => {
				process.send?.({ kind: "error", reason: failureCode(error) });
			})
			.finally(() => process.removeListener("SIGTERM", stop));
	});
}
