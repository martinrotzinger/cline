import { type SubagentIdRequest, SubagentMemory } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Reads the persistent memory attached to one subagent (M3.2): the session's
 * kline topic index and active context, plus the context package the
 * subagent produced (when resolvable). This is the "Persistent Memory" view.
 * Read-only; the store is never mutated.
 *
 * @param controller The controller instance
 * @param request The request identifying the subagent
 * @returns The memory snapshot
 */
export async function getSubagentMemory(controller: Controller, request: SubagentIdRequest): Promise<SubagentMemory> {
	const memory = await controller.readSubAgentMemory(request.subagentId)
	return SubagentMemory.create({
		topicIndex: memory?.topicIndex ?? "",
		activeContext: memory?.activeContext ?? "",
		packageRefs: memory?.packageRefs ?? [],
		packageJson: memory?.packageJson ?? "",
	})
}
