import { Empty } from "@shared/proto/cline/common"
import { SubagentInfoArray } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Lists the subagents of the active session (M3.2 observability).
 *
 * @param controller The controller instance
 * @param _request Empty request
 * @returns The subagent list (empty when the host has no subagent support)
 */
export async function listSubagents(controller: Controller, _request: Empty): Promise<SubagentInfoArray> {
	const subagents = await controller.listSubAgents()
	return SubagentInfoArray.create({
		subagents: subagents.map((agent) => ({
			subagentId: agent.subAgentId,
			conversationId: agent.conversationId,
			parentAgentId: agent.parentAgentId,
			role: agent.role,
			task: agent.task,
			running: agent.running,
		})),
	})
}
