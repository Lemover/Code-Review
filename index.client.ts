import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

import { makeReviewPill } from "./client/ai-review/review-pill";
import { enableReviewAgent } from "./client/ai-review/review-agent";
import { registerReviewTimeline } from "./client/ai-review/review-timeline";
import { requests } from "./client/requests";
import { ReviewBadge } from "./client/review-badge";
import { SettingsScreen } from "./client/settings-screen";
import { ChangesPanel } from "./client/workspace-panel";
import { aiReviewEnableRpc } from "./shared/ai-review";

export default function contribute(client: PluginClientContext): PluginCleanup {
  const cleanups: (() => void)[] = [];

  cleanups.push(
    client.addWorkspacePanel({
      id: "changes",
      title: "Code Review",
      icon: "GitCompareArrows",
      Component: ChangesPanel,
    }),
  );

  // Opens the panel with focus in it, as keys reach it.
  cleanups.push(
    client.addCommandCenterItem({
      id: "open",
      title: "Code Review",
      icon: "GitCompare",
      keywords: ["diff", "changes", "review", "ai", "explain"],
      context: "workspace",
      onSelect: ({ workspace, openPanel }) => {
        requests.ask(workspace.id);
        openPanel("changes");
      },
    }),
  );

  const openReviewPanel = (workspaceId: string) => {
    requests.ask(workspaceId);
    void client.workspaceLayout(workspaceId).open({ panelId: "changes" });
  };

  cleanups.push(
    client.addSlashCommand({
      name: "code-review",
      context: "agent",
      description: "Enable Code Review for this conversation and optionally request a review",
      argumentHint: "[review request or pull request URL]",
      async onSubmit({ agent, workspace, args, paseo, rpc }) {
        const target = paseo.agents.ref(agent.id);
        await enableReviewAgent((input) => rpc(aiReviewEnableRpc, input), workspace.id, target);
        const request = args.trim();
        if (request) {
          await target.send(`Use the Code Review panel for this request.\n\n${request}`, { activeTurnBehavior: "queue" });
        }
        openReviewPanel(workspace.id);
      },
    }),
  );

  if (typeof client.addComposerPillItem === "function") {
    const AiReviewPill = makeReviewPill(openReviewPanel);

    cleanups.push(
      client.addComposerPillItem({
        id: "ai-review-pill",
        title: "Code Review",
        Component: AiReviewPill,
      }),
    );
  }

  cleanups.push(...registerReviewTimeline(client, openReviewPanel));

  cleanups.push(
    client.addWorkspaceRowBadgeItem({
      id: "review",
      title: "Pending review comments",
      icon: "MessageSquare",
      Component: ReviewBadge,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "settings",
      title: "Settings",
      icon: "SlidersHorizontal",
      Component: SettingsScreen,
    }),
  );

  return () => {
    for (const stop of cleanups.toReversed()) {
      stop();
    }
  };
}
