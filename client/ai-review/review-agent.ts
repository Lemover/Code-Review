import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";

import type { aiReviewEnableRpc } from "../../shared/ai-review";

export async function enableReviewAgent(
  enable: (input: RpcInput<typeof aiReviewEnableRpc>) => Promise<RpcOutput<typeof aiReviewEnableRpc>>,
  workspaceId: string,
  agent: ReturnType<PluginPaseoApi["agents"]["ref"]>,
): Promise<void> {
  const input = { workspaceId, agentId: agent.id };
  if (await enable(input) === "enabled") return;

  const finished = await agent.waitForFinish();
  if (finished.status === "permission") {
    throw new Error("Resolve the agent's permission request before enabling Code Review.");
  }
  if (finished.status === "timeout" || await enable(input) === "busy") {
    throw new Error("The conversation is still busy. Try Code Review after the current turn finishes.");
  }
}
