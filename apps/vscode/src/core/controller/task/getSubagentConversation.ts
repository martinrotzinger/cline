import { SubagentConversation, type SubagentIdRequest } from "@shared/proto/cline/task"
import { Controller } from ".."
import { flattenSubagentMessage } from "./subagent-flatten"

/**
 * Reads one subagent's own conversation (M3.2): its isolated LLM context.
 * Live while the agent is running; the persisted child-session transcript is
 * served after completion. This is the source for the "Conversation History"
 * and "Active LLM Context" views.
 *
 * @param controller The controller instance
 * @param request The request identifying the subagent
 * @returns The flattened conversation snapshot
 */
export async function getSubagentConversation(controller: Controller, request: SubagentIdRequest): Promise<SubagentConversation> {
	const [messages, subagents] = await Promise.all([
		controller.readSubAgentConversation(request.subagentId),
		controller.listSubAgents(),
	])
	const registered = subagents.find((agent) => agent.subAgentId === request.subagentId)
	return SubagentConversation.create({
		conversationId: registered?.conversationId ?? request.subagentId,
		// A registered control serves the live in-memory conversation; anything
		// else came from the persisted child-session transcript.
		source: registered ? "live" : "persisted",
		messages: messages.map(flattenSubagentMessage),
	})
}
