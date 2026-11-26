import { SubagentCancelResult, type SubagentIdRequest } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Cancels one running subagent without touching the parent task (M3.2).
 *
 * @param controller The controller instance
 * @param request The request identifying the subagent
 * @returns Whether the subagent was actually aborted
 */
export async function cancelSubagent(controller: Controller, request: SubagentIdRequest): Promise<SubagentCancelResult> {
	const aborted = await controller.cancelSubAgent(request.subagentId)
	return SubagentCancelResult.create({ aborted })
}
