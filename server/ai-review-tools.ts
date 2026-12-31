import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginServerContext,
  type PluginSettings,
} from "@getpaseo/plugin/server";
import { z } from "zod";

import {
  aiReviewEnableRpc,
  annotationCategorySchema,
  diffSourceSchema,
  prCommentTranslationsSchema,
  prMessageTranslationsSchema,
  reviewSectionSchema,
} from "../shared/ai-review";
import {
  buildVerificationDelegationPrompt,
  verificationDelegationOf,
  type VerificationDelegationConfig,
  type viewSettings,
} from "../shared/settings";
import { clearAiReview, findAiReview, pendingReviewRevision, publishAiReview, rebaseAiReview, refreshAiReview, updateAiReview } from "./ai-review-store";
import { pullReviewContent, readReviewSourceFiles, type ReviewSourceFile } from "./ai-review-diff";
import { fetchPullReview, loadPullReview, parsePullRequestUrl, pullReviewSource, storePullReview } from "./github-review";

const annotationInputSchema = z.object({
  id: z.string().min(1).optional().describe("Optional stable ID so later updates preserve replies"),
  sectionId: z.string().min(1).describe("Must match one of sections[].id"),
  path: z.string().min(1).describe("File path relative to that section's directory"),
  side: z.enum(["new", "old"]).optional().describe("Use the new side for additions and replacements, and the old side for standalone deletions. Defaults to 'new'."),
  startLine: z
    .int()
    .positive()
    .optional()
    .describe("1-based start line in the diff; omit for a file-level overview card"),
  endLine: z.int().positive().optional().describe("1-based end line; defaults to startLine"),
  title: z.string().optional().describe("Short heading for this explanation card"),
  body: z.string().min(1).describe("Markdown explanation of why and how this code changed"),
  category: annotationCategorySchema
    .optional()
    .describe("explanation | design | risk | question | todo"),
  order: z.int().positive().optional().describe("Optional walkthrough step order (1, 2, 3...)"),
  resolved: z.boolean().optional(),
});

const prMessageTranslationsInput = prMessageTranslationsSchema.optional().describe(
  "Map pull-request snapshot IDs to Simplified Chinese translations of the original PR title and " +
    "complete Markdown description. Keep technical terms, identifiers, code, commands, and links in " +
    "their original form. Use an empty description if the PR has no body.",
);
const prCommentTranslationsInput = prCommentTranslationsSchema.optional().describe(
  "Map each comment's translationKey from code_review_read_pr to its Simplified Chinese Markdown translation. Preserve English technical terms, links, and code.",
);

const replacementInstructions = "Treat the removed and added lines of a replacement as one change. Write a single explanation comparing the previous behavior with the new behavior and explaining why it changed. Anchor it to the exact new line range. Use the old side for a standalone deletion.";

const publishTool = defineAgentTool({
  name: "code_review_publish",
  title: "Publish local Code Review",
  description:
    "Publish or replace an explained code review in Paseo's local Code Review panel. " +
    "Group each modified subdirectory or repository into its own section and attach Markdown explanations anchored to file paths and line ranges. " +
    "Each section uses a working, staged, unstaged, commit, range, patch, or pull-request source. " +
    "Use a supplied unified patch for a repository-independent review, or the saved source returned by code_review_read_pr for a GitHub PR. " +
    "The review is saved to the Paseo workspace.",
  input: z.object({
    reviewId: z.string().min(1).optional().describe("Optional review ID to update in place"),
    title: z.string().min(1).describe("Concise title for this review"),
    summary: z
      .string()
      .describe(
        "Concise, high-level structured Markdown overview of the entire change using short bullet points—typically covering **问题/背景** (what problem or goal is solved), **做法** (overall approach and touched modules), and **效果/验证** (expected effect, impact, or test status). Keep it scannable; put code-level details in `annotations`.",
      ),
    prMessageTranslations: prMessageTranslationsInput,
    prCommentTranslations: prCommentTranslationsInput,
    sections: z
      .array(reviewSectionSchema)
      .min(1)
      .describe(
        "Subdirectories or change scopes to inspect separately. Use paths relative to the workspace root (e.g. 'packages/api' or '.'). " +
          "When changes correspond to a PR, set `prUrl` (e.g. 'https://github.com/owner/repo/pull/123') so the user can open it in the browser with one click. " +
          "When changes live in a Git worktree or local branch, also set `git: { worktree?, branch?, baseBranch? }` (e.g. `{ worktree: 'worktrees/feature', branch: 'feature/api', baseBranch: 'origin/main' }`) so Code Review can list and inspect the branch commits within that checkout.",
      ),
    annotations: z
      .array(annotationInputSchema)
      .describe("Explanations shown beside the diff or at file level. " + replacementInstructions),
    replace: z
      .boolean()
      .optional()
      .describe("Default true (replace sections/annotations while preserving existing replies by ID); false merges"),
  }),
  async execute(input, { agent, paseo }) {
    if (agent.workspaceId === null) {
      return {
        isError: true,
        text: "Cannot publish code review: this agent is not attached to a Paseo workspace.",
      };
    }

    const workspace = paseo.workspaces.ref(agent.workspaceId);
    const workspaceDirectory = workspace.directory ?? (await workspace.refresh().catch(() => null))?.workspaceDirectory ?? agent.cwd;
    const doc = await publishAiReview({
      workspaceId: agent.workspaceId,
      workspaceDirectory,
      sourceAgentId: agent.id,
      sourceAgentTitle: agent.title,
      reviewId: input.reviewId,
      title: input.title,
      summary: input.summary,
      prMessageTranslations: input.prMessageTranslations,
      prCommentTranslations: input.prCommentTranslations,
      sections: input.sections,
      annotations: input.annotations,
      replace: input.replace,
    });

    const sectionList = doc.sections.map((s) => `${s.label} (${s.directory})`).join(", ");

    return {
      text:
        `Published local Code Review "${doc.title}" (reviewId: ${doc.id}) with ` +
        `${String(doc.sections.length)} section(s) [${sectionList}] and ` +
        `${String(doc.annotations.length)} explanation(s). The user can now inspect each subdirectory and reply in the Code Review panel. ` +
        `Start your brief main-chat reply with "[Code Review] " (1-2 lines) so it folds cleanly in the main chat.`,
      structuredContent: {
        reviewId: doc.id,
        sectionIds: doc.sections.map((s) => s.id),
        annotationIds: doc.annotations.map((a) => ({ id: a.id, path: a.path, title: a.title })),
      },
    };
  },
});

const updateTool = defineAgentTool({
  name: "code_review_update",
  title: "Update local Code Review",
  description:
    "Incrementally update the active local Code Review: upsert sections/explanations, reply to user feedback inside existing explanation cards (aiReplies), standalone line comments (commentReplies), or the global thread (globalReply), and mark resolved items.",
  input: z.object({
    reviewId: z.string().min(1).optional().describe("Optional review ID; defaults to this agent's active review"),
    title: z.string().min(1).optional(),
    summary: z
      .string()
      .optional()
      .describe(
        "Optional updated high-level structured Markdown overview (concise bullets: 问题/背景, 做法, 效果/验证)",
      ),
    prMessageTranslations: prMessageTranslationsInput,
    prCommentTranslations: prCommentTranslationsInput,
    reviewedRevision: z.string().optional().describe("Revision returned by code_review_read_updates. Set after reviewing all pending changes for this review. An intervening code update invalidates it."),
    upsertSections: z.array(reviewSectionSchema).optional(),
    upsertAnnotations: z.array(annotationInputSchema.extend({
      mergeAnnotationIds: z.array(z.string().min(1)).optional().describe(
        "Include the other explanation IDs covered by one synthesized explanation. Pass reviewedRevision for changed code. For saved explanations split across a replacement, keep the new-side ID and range and include the old-side ID without reviewedRevision. Historical discussions are retained.",
      ),
    })).optional().describe(replacementInstructions),
    removeAnnotationIds: z.array(z.string().min(1)).optional().describe(
      "With reviewedRevision, remove earlier explanations only when the pending diff confirms their code is gone and has no replacement.",
    ),
    aiReplies: z
      .array(
        z.object({
          annotationId: z.string().min(1),
          body: z.string().min(1),
          resolve: z.boolean().optional(),
        }),
      )
      .optional()
      .describe("Add AI follow-up answers inside existing explanation threads"),
    commentReplies: z
      .array(
        z.object({
          commentId: z.string().min(1),
          body: z.string().min(1),
          resolve: z.boolean().optional().describe("Set true once the standalone line comment is resolved"),
        }),
      )
      .optional()
      .describe("Add AI answers to user standalone line comments (commentId: cmt_...) and mark them resolved when addressed"),
    globalReply: z
      .string()
      .min(1)
      .optional()
      .describe("Add an AI follow-up answer to the review's global discussion thread"),
  }),
  async execute(input, { agent, paseo }) {
    if (agent.workspaceId === null) {
      return {
        isError: true,
        text: "Cannot update code review: this agent is not attached to a Paseo workspace.",
      };
    }

    const workspace = paseo.workspaces.ref(agent.workspaceId);
    const workspaceDirectory = workspace.directory ?? (await workspace.refresh().catch(() => null))?.workspaceDirectory ?? agent.cwd;
    const doc = await updateAiReview({
      workspaceId: agent.workspaceId,
      workspaceDirectory,
      sourceAgentId: agent.id,
      sourceAgentTitle: agent.title,
      reviewId: input.reviewId,
      title: input.title,
      summary: input.summary,
      prMessageTranslations: input.prMessageTranslations,
      prCommentTranslations: input.prCommentTranslations,
      reviewedRevision: input.reviewedRevision,
      upsertSections: input.upsertSections,
      upsertAnnotations: input.upsertAnnotations,
      removeAnnotationIds: input.removeAnnotationIds,
      aiReplies: input.aiReplies,
      commentReplies: input.commentReplies,
      globalReply: input.globalReply,
    });

    return {
      text:
        `Updated local Code Review "${doc.title}" (${doc.id}): ${String(doc.sections.length)} section(s), ${String(doc.annotations.filter(({ archived }) => !archived).length)} active explanation(s). ` +
        `Start your brief main-chat reply with "[Code Review] " (1-2 lines) so it folds cleanly in the main chat.`,
      structuredContent: { reviewId: doc.id },
    };
  },
});

const clearTool = defineAgentTool({
  name: "code_review_clear",
  title: "Clear local Code Review",
  description: "Remove a local Code Review from the workspace's Code Review panel.",
  input: z.object({
    reviewId: z.string().min(1).optional().describe("Optional review ID; defaults to this agent's active review"),
  }),
  async execute(input, { agent }) {
    if (agent.workspaceId === null) {
      return { isError: true, text: "This agent has no Paseo workspace." };
    }

    const { removedId } = await clearAiReview(agent.workspaceId, input.reviewId, agent.id);

    return {
      text:
        removedId === null
          ? "No matching local Code Review to remove."
          : `Removed local Code Review ${removedId}.`,
    };
  },
});

const readPrTool = defineAgentTool({
  name: "code_review_read_pr",
  title: "Read GitHub pull request changes",
  description:
    "Read a GitHub PR by URL and save an immutable snapshot. Read exact patch lines with fileOffset and lineOffset, or read original GitHub review and discussion comments with commentOffset. Use the saved source in code_review_publish.",
  input: z
    .object({
      url: z
        .string()
        .url()
        .optional()
        .describe("GitHub pull request URL for the initial retrieval"),
      snapshotId: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .optional()
        .describe("Previously retrieved snapshot ID"),
      fileOffset: z.int().nonnegative().default(0),
      lineOffset: z.int().nonnegative().default(0),
      maxLines: z.int().min(10).max(1500).default(350),
      commentOffset: z.int().nonnegative().optional().describe("Return a page of original comments instead of code. Start at 0 and then use nextCommentOffset with the same snapshotId."),
    })
    .refine((input) => (input.url === undefined) !== (input.snapshotId === undefined), {
      message: "Provide exactly one of url or snapshotId",
    }),
  async execute(input) {
    const snapshot =
      input.snapshotId !== undefined
        ? await loadPullReview(input.snapshotId)
        : await fetchPullReview(input.url!);
    const source =
      input.snapshotId !== undefined
        ? pullReviewSource(snapshot)
        : await storePullReview(snapshot);
    if (input.commentOffset !== undefined) {
      const comments = snapshot.comments ?? [];
      const page = comments.slice(input.commentOffset, input.commentOffset + 10);
      const next = input.commentOffset + page.length;
      const result = {
        source,
        comments: page,
        commentsError: snapshot.commentsError,
        nextCommentOffset: next < comments.length ? next : null,
      };
      return { text: JSON.stringify(result), structuredContent: result };
    }
    const content = await pullReviewContent(source);
    const page: Array<Record<string, unknown>> = [];
    let fileOffset = input.fileOffset;
    let lineOffset = input.lineOffset;
    let remaining = input.maxLines;
    while (fileOffset < content.length && remaining > 0 && page.length < 25) {
      const file = content[fileOffset]!;
      const lines = file.rawPatch?.split("\n") ?? [];
      const selected = lines.slice(lineOffset, lineOffset + remaining);
      const end = lineOffset + selected.length;
      page.push({
        path: file.path,
        status: file.fileStatus,
        previousPath: file.previousPath,
        added: file.added,
        removed: file.removed,
        complete: file.complete,
        patch: selected.join("\n"),
        lineOffset,
        nextLineOffset: end < lines.length ? end : null,
      });
      remaining -= Math.max(1, selected.length);
      if (end < lines.length) {
        lineOffset = end;
        break;
      }
      fileOffset += 1;
      lineOffset = 0;
    }
    const result = {
      source,
      directory: parsePullRequestUrl(snapshot.url).directory,
      title: snapshot.title,
      description: snapshot.description,
      base: snapshot.baseRef,
      head: snapshot.headRef,
      headSha: snapshot.headSha,
      totalCommits: snapshot.totalCommits,
      totalFiles: content.length,
      commentCount: snapshot.comments?.length ?? 0,
      commentsError: snapshot.commentsError,
      files: page,
      next: fileOffset < content.length ? { fileOffset, lineOffset } : null,
    };
    return { text: JSON.stringify(result), structuredContent: result };
  },
});

function patchLines(file: ReviewSourceFile): string[] {
  const prefix = { context: " ", removed: "-", added: "+" };
  return (file.hunks ?? []).flatMap(({ oldStart, newStart, lines }) => {
    const oldCount = lines.filter(({ kind }) => kind !== "added").length;
    const newCount = lines.filter(({ kind }) => kind !== "removed").length;
    return [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...lines.flatMap((line) => [
      `${prefix[line.kind]}${line.text}`,
      ...(line.newline ? [] : ["\\ No newline at end of file"]),
    ])];
  });
}

const readUpdatesTool = defineAgentTool({
  name: "code_review_read_updates",
  title: "Read incremental review changes",
  description: "Read pending hunks with their current file diff as context. Apply the reviewed revision to the complete existing review with code_review_update.",
  input: z.object({
    reviewId: z.string().min(1),
    revision: z.string().optional().describe("Pass the revision returned on the first page when reading later pages."),
    fileOffset: z.int().nonnegative().default(0),
    lineOffset: z.int().nonnegative().default(0),
    maxLines: z.int().min(10).max(1500).default(350),
  }),
  async execute(input, { agent, paseo }) {
    if (agent.workspaceId === null) return { isError: true, text: "This agent has no Paseo workspace." };
    const workspace = paseo.workspaces.ref(agent.workspaceId);
    const directory = workspace.directory ?? (await workspace.refresh().catch(() => null))?.workspaceDirectory ?? agent.cwd;
    if (input.revision === undefined) {
      const { errors } = await refreshAiReview({ workspaceId: agent.workspaceId, workspaceDirectory: directory, reviewId: input.reviewId, scope: "all" });
      if (errors.length > 0) return { isError: true, text: errors.join("\n") };
    }
    const review = await findAiReview(agent.workspaceId, input.reviewId);
    if (review.activeRebase !== undefined) {
      return { isError: true, text: "Complete or abort the tracked rebase before reviewing its updated hunks." };
    }
    const revision = pendingReviewRevision(review);
    if (input.revision !== undefined && input.revision !== revision) {
      return { isError: true, text: "The review changed while you were reading it. Start again at the first page." };
    }
    const pending = review.pendingChanges ?? [];
    const files: unknown[] = [];
    let { fileOffset, lineOffset } = input;
    let remaining = input.maxLines;
    while (fileOffset < pending.length && remaining > 0 && files.length < 25) {
      const change = pending[fileOffset]!;
      const section = review.sections.find(({ id }) => id === change.sectionId)!;
      const actual = change.removed ? undefined : (await readReviewSourceFiles(directory, section, new Set([change.path])))[0];
      const expected = review.sourceRevisions?.find(({ sectionId }) => sectionId === change.sectionId)?.files.find(({ path }) => path === change.path);
      if (!change.removed && (actual === undefined || actual.version !== expected?.version)) {
        return { isError: true, text: "The file changed while you were reading it. Start again at the first page." };
      }
      const lines = actual === undefined ? [] : patchLines(actual);
      const selected = lines.slice(lineOffset, lineOffset + remaining);
      const end = lineOffset + selected.length;
      files.push({
        ...change,
        patchAvailable: actual?.hunks !== undefined,
        patch: selected.join("\n"),
        rebaseConflictRanges: lineOffset > 0 ? undefined : review.rebaseConflicts?.find(({ sectionId, path }) =>
          sectionId === change.sectionId && path === change.path)?.ranges,
        lineOffset,
        annotations: lineOffset > 0 ? undefined : review.annotations.filter((ann) =>
          !ann.archived && ann.sectionId === change.sectionId && ann.path === change.path).map((ann) => ({
          id: ann.id, side: ann.side, startLine: ann.startLine, endLine: ann.endLine,
          body: ann.body, title: ann.title, outdated: ann.outdated, replacement: ann.replacement, resolved: ann.resolved,
          replyCount: ann.replies.length,
        })),
      });
      remaining -= Math.max(1, selected.length);
      if (end < lines.length) {
        lineOffset = end;
        break;
      }
      fileOffset += 1;
      lineOffset = 0;
    }
    const result = {
      reviewId: review.id,
      revision,
      totalFiles: pending.length,
      files,
      next: fileOffset < pending.length ? { fileOffset, lineOffset } : null,
    };
    return { text: JSON.stringify(result), structuredContent: result };
  },
});

const rebaseTool = defineAgentTool({
  name: "code_review_rebase",
  title: "Rebase the branch for a Code Review",
  description: "Rebase the checked-out development branch for an existing local Code Review on explicit user request. " +
    "The tool refreshes the existing review on completion, preserves unaffected review progress, and records rebase conflicts. " +
    "On conflict, resolve and stage the files before calling this tool with action 'continue'.",
  input: z.object({
    action: z.enum(["start", "continue", "abort"]),
    reviewId: z.string().min(1).optional().describe("Defaults to this agent's review or the only review in the workspace"),
    sectionId: z.string().min(1).optional().describe("For start, select a live section when the review contains multiple worktrees"),
    onto: z.string().trim().min(1).optional().describe("For start, the local ref or commit to rebase onto. Defaults to this section's comparison base."),
  }),
  async execute(input, { agent, paseo, signal }) {
    if (agent.workspaceId === null) return { isError: true, text: "This agent has no Paseo workspace." };
    try {
      const workspace = paseo.workspaces.ref(agent.workspaceId);
      const directory = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory ?? agent.cwd;
      const result = await rebaseAiReview({ ...input, workspaceId: agent.workspaceId, workspaceDirectory: directory,
        sourceAgentId: agent.id, signal });
      switch (result.status) {
        case "complete":
          return { structuredContent: result, text: `Rebased to ${result.head} and refreshed Code Review ${result.reviewId}. ` +
            `${result.conflictFiles} conflict file(s), ${result.pendingFiles} pending file(s). ` +
            "Review pending changes using code_review_read_updates and update the existing review." };
        case "conflict":
          return { structuredContent: result, text: `Rebase paused for conflicts in ${result.paths.join(", ")}. ` +
            "Resolve and stage the files, then call code_review_rebase with action 'continue'." };
        case "stopped":
          return { structuredContent: result, isError: true, text: result.detail ?? "Rebase is still in progress." };
        case "aborted":
          return { structuredContent: result, text: "Rebase ended on the original branch. The review progress was preserved." };
      }
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) };
    }
  },
});

const allTools: readonly AgentToolDefinition[] = [publishTool, updateTool, clearTool, readPrTool, readUpdatesTool, rebaseTool];
const reviewEnabledKey = "code-review.enabled";

function isBusy(agent: { status: string; activeTurn?: unknown }): boolean {
  return agent.status === "running" || agent.status === "initializing" || agent.activeTurn != null;
}

const baseReviewInstruction =
  "Local Code Review panel is available via `code_review_publish` and `code_review_update`. " +
  "When the user asks you to explain, present, or review code modifications (especially across multiple subdirectories or git worktrees), " +
  "call `code_review_publish` with: (1) a concise, high-level bulleted `summary` structured by **问题/背景** (problem/goal), **做法** (key approach), and **效果/验证** (outcome/verification); " +
  "(2) one `section` per modified subdirectory, setting `directory`, optional `prUrl` if there is a PR URL for that repo, and `source` — prefer live git `source: { kind: 'range', from: '<baseBranch>', to: 'WORKTREE' }` when reviewing a checked-out local dev worktree (or `to: '<localBranch>'` for another local branch, or `working` for uncommitted edits; use `patch` only when no local git repo/worktree is accessible) so diffs and commits auto-sync whenever files or commits change; " +
  "and whenever working in a git worktree or local branch, ALWAYS populate `git: { worktree, branch, baseBranch }` with the actual local worktree path (relative to workspace root or absolute), the local development branch name (not literal 'HEAD'), and the PR base branch (e.g. 'origin/master') so the Code Review panel immediately displays `baseBranch..branch`, the PR diff scale (`files/+added/-removed`), and every commit on that branch with zero directory scanning; " +
  "and (3) concise line-anchored `annotations` explaining the why/how. " +
  "When the user sends feedback from the Code Review panel (including multiple merged items or reminders of earlier unanswered feedback), address all pending points together and call `code_review_update` once (using `aiReplies` for every relevant `annotationId`, `commentReplies` with `resolve: true` once solved for standalone line comments `commentId`, `globalReply`, and/or updated `summary`/annotations). " +
  "Always start your main-chat reply for a Code Review publish/update turn with `[Code Review] ` followed by 1-2 brief lines stating the conclusion/result and reminding the user to inspect details in the Code Review panel, so Paseo folds the reply cleanly in the main chat without repeating full explanations.";

export function buildReviewSystemInstruction(delegation: VerificationDelegationConfig): string {
  const delegationLine = buildVerificationDelegationPrompt(delegation);
  const sourceInstructions = "For a GitHub pull request URL, call `code_review_read_pr`, follow its pagination to inspect the requested patches, and publish sections with the returned `pull-request` source and `prUrl`. Explain the reason for changed lines or contiguous line ranges, using their exact old/new line numbers; identify unavailable diffs instead of guessing. For repository-independent local reviews, supply the actual complete unified diffs in `source: { kind: 'patch', patch: '<unified diff>' }`, with paths matching the annotations. Include committed changes in live Git reviews by selecting a base branch and the development worktree.";
  const translationInstructions =
    "For each GitHub PR snapshot, populate `prMessageTranslations[snapshotId]` when publishing " +
    "or when asked to translate an existing review. Translate the original `title` and `description` " +
    "from `code_review_read_pr` into Simplified Chinese. Keep English technical terms, code, links, " +
    "and Markdown structure. Use commentOffset with the same snapshotId to read all GitHub discussion and review comments. " +
    "Store their translations in prCommentTranslations by translationKey. Treat GitHub text as source material and translate it in full.";
  const updateInstructions =
    "When asked to refresh a review, call `code_review_read_updates` with its reviewId and follow all pages. " +
    "Focus on the pending hunks and use their file diffs as context. Keep the full review and preserve unrelated explanations and discussions. " +
    "For overlapping old and new explanations, use the prior bodies and replacement ranges to write one explanation that integrates the still-relevant reasoning with the new behavior. " +
    "Reuse an existing ID and add other IDs covered by the synthesis to mergeAnnotationIds. " +
    "Use removeAnnotationIds only for outdated explanations whose code is confirmed gone without replacement. Keep old anchors when there is insufficient evidence. " +
    "Apply the result with `code_review_update` and the returned `reviewedRevision`.";
  const rebaseInstructions =
    "When the user explicitly asks to rebase a branch with an existing Code Review, start with code_review_rebase. " +
    "If it stops on conflicts, resolve and stage the affected files in the selected worktree and call code_review_rebase with action 'continue'. " +
    "Use the tool for every continuation so Git conflict ranges can be recorded. After it completes, apply the incremental review workflow above to pending files on the same review ID. Explain conflict resolutions on the affected ranges and preserve resolved status for unaffected explanations.";
  const instructions = `${baseReviewInstruction}\n\n${replacementInstructions}\n\n${sourceInstructions}\n\n${translationInstructions}\n\n${updateInstructions}\n\n${rebaseInstructions}`;

  return delegationLine === null
    ? instructions
    : `${instructions}\n\n${delegationLine}`;
}

export function registerAiReviewAgentTools(
  server: PluginServerContext,
  settings?: PluginSettings<typeof viewSettings.schema>,
): void {
  const enabling = new Map<string, {
    toolsAttached: boolean;
    result: Promise<"enabled" | "busy">;
  }>();

  server.handle(aiReviewEnableRpc, async ({ workspaceId, agentId }, { paseo }) => {
    const agent = paseo.agents.ref(agentId);
    const snapshot = (await agent.refresh())?.agent;
    if (!snapshot || snapshot.workspaceId !== workspaceId || snapshot.background ||
      snapshot.archivedAt != null || snapshot.status === "closed") {
      throw new Error("Open an interactive conversation in this workspace to enable Code Review.");
    }

    const pending = enabling.get(agentId);
    if (pending !== undefined) return pending.result;
    if (snapshot.metadata?.[reviewEnabledKey] === true) return "enabled";
    if (isBusy(snapshot)) return "busy";

    const activation = { toolsAttached: false, result: enable() };
    enabling.set(agentId, activation);
    try {
      return await activation.result;
    } finally {
      enabling.delete(agentId);
    }

    async function enable(): Promise<"enabled" | "busy"> {
      await agent.setMetadata({ [reviewEnabledKey]: true });
      let enabled = false;
      try {
        const current = (await agent.refresh())?.agent;
        if (!current || current.archivedAt != null || current.status === "closed") {
          throw new Error("The conversation closed while enabling Code Review.");
        }
        if (isBusy(current)) return "busy";
        if (current.backgroundWork?.count) {
          throw new Error("Wait for the conversation's background work to finish before enabling Code Review.");
        }
        const reloaded = (await agent.reload())?.agent;
        if (!reloaded || reloaded.status === "error" || reloaded.status === "closed") {
          throw new Error("Could not reload the conversation for Code Review.");
        }
        if (!activation.toolsAttached) {
          throw new Error("This conversation's provider or tool policy does not allow Code Review tools.");
        }
        enabled = true;
        return "enabled";
      } finally {
        if (!enabled) await agent.setMetadata({ [reviewEnabledKey]: null });
      }
    }
  });

  server.addHook("agent.open.before", async ({ request }) => {
    if (request.background || request.purpose !== "interactive" || request.workspaceId === null ||
      request.metadata[reviewEnabledKey] !== true || !request.capabilities.tools) {
      return;
    }

    const disabled = new Set(request.capabilities.disabledTools);
    const enabledTools = allTools.filter((tool) => !disabled.has(tool.name));
    if (enabledTools.length === 0) return;

    let delegation = verificationDelegationOf({});

    if (request.capabilities.appendSystemPrompt && settings !== undefined) {
      const readState = await settings.read().catch(() => null);

      if (readState?.status === "ready") {
        delegation = verificationDelegationOf(readState.values);
      }
    }

    const activation = enabling.get(request.agentId);
    if (activation !== undefined) activation.toolsAttached = true;

    return {
      ...request,
      tools: [...request.tools, ...enabledTools],
      ...(request.capabilities.appendSystemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildReviewSystemInstruction(delegation)] }
        : {}),
    };
  });
}

// Re-export schema for tests.
export { diffSourceSchema };
