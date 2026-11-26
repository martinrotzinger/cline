import { SubagentDeliveryResult, type SubagentIdRequest } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Sends a user message directly into one running subagent's own context
 * (M3.2). Delivery waits for the subagent's next model-request boundary;
 * the message is dropped (not rerouted) when the subagent already settled.
 *
 * @param controller The controller instance
 * @param request The request with subagent id and message text
 * @returns Whether the message was queued for delivery
 */
export async function sendSubagentMessage(controller: Controller, request: SubagentIdRequest): Promise<SubagentDeliveryResult> {
	const delivered = await controller.sendSubAgentMessage(request.subagentId, request.text)
	return SubagentDeliveryResult.create({ delivered })
}
