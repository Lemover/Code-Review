import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  discoverWorkspaceGitRepos,
  listAiReviewSectionCommits,
  listAiReviewSectionFiles,
  readAiReviewFileLines,
  readAiReviewSectionDiff,
  resolveAiReviewSectionLinks,
  searchAiReview,
} from "./server/ai-review-diff";
import {
  handleAiReviewDelete,
  handleAiReviewMarkSent,
  handleAiReviewReply,
  listAiReviews,
  refreshAiReview,
  watchAiReviews,
} from "./server/ai-review-store";
import { registerAiReviewAgentTools } from "./server/ai-review-tools";
import { basesKept } from "./server/bases";
import { readBranch } from "./server/branch-review";
import { listChanges } from "./server/changes";
import { readRange } from "./server/commit-ranges";
import {
  countChanged,
  listCommits,
  readCommit,
  readDistance,
  resolveCommit,
} from "./server/commits";
import {
  countCommitted,
  listCommittedFiles,
  readCommittedDiff,
  readCommittedDiffs,
} from "./server/committed";
import { listBranches, readComparison } from "./server/comparison";
import { readContents } from "./server/contents";
import { applyFile, applyLines, applyMode, readDiff } from "./server/diff";
import { readFetched } from "./server/fetched";
import { readPrComments } from "./server/github-review";
import { applyGroup, readGroup } from "./server/groups";
import { syntaxColors } from "./server/highlight";
import { ignore, readExcludesFile, readPatterns } from "./server/ignore";
import { markFiles, readReviewed } from "./server/marks";
import { readNumbering } from "./server/numbering";
import { repliesKept } from "./server/replies";
import { reviewsKept } from "./server/reviews";
import { keepReviewed, keepWorktree } from "./server/snapshots";
import { unsubscribeAll } from "./server/subscribers";
import { turns } from "./server/turns";
import { readVersion, watchChanges } from "./server/versions";
import { inTurns } from "./server/workspace-metadata";
import {
  aiReviewDeleteRpc,
  aiReviewFileLinesRpc,
  aiReviewGitReposRpc,
  aiReviewListRpc,
  aiReviewMarkSentRpc,
  aiReviewPrCommentsRpc,
  aiReviewRefreshRpc,
  aiReviewReplyRpc,
  aiReviewSearchRpc,
  aiReviewSectionCommitsRpc,
  aiReviewSectionDiffRpc,
  aiReviewSectionFilesRpc,
  aiReviewSectionLinksRpc,
  aiReviewWatchRpc,
} from "./shared/ai-review";
import { branchReviewRpc } from "./shared/branch-review";
import { changesRpc, versionRpc, watchRpc } from "./shared/changes";
import {
  branchesRpc,
  changedRpc,
  commitRpc,
  commitsRpc,
  committedCountsRpc,
  committedDiffRpc,
  committedDiffsRpc,
  committedFilesRpc,
  committedNumberingRpc,
  comparisonRpc,
  distanceRpc,
  fetchedRpc,
  rangeRpc,
  resolveRpc,
} from "./shared/comparison";
import { contentsRpc } from "./shared/contents";
import {
  applyFileRpc,
  applyGroupRpc,
  applyLinesRpc,
  applyModeRpc,
  diffRpc,
  groupRpc,
} from "./shared/diff";
import { excludesFileRpc, ignoreRpc, patternsRpc } from "./shared/ignore";
import { keepBaseRpc } from "./shared/kept-base";
import { commentPlacesRpc, postReviewRpc, settlePostingRpc } from "./shared/posting";
import { pullRequestRpc } from "./shared/pull-request";
import { pullThreadsRpc, resolveThreadRpc, threadPlacesRpc } from "./shared/pull-threads";
import { replyChangeRpc } from "./shared/replies";
import { reviewChangeRpc } from "./shared/review";
import { viewSettings } from "./shared/settings";
import { keepReviewedRpc, keepWorktreeRpc, markRpc, reviewedRpc } from "./shared/snapshots";
import { syntaxColorsRpc } from "./shared/syntax";

export default function contribute(server: PluginServerContext): PluginCleanup {
  const inTurn = inTurns();
  const reviews = reviewsKept(inTurn);
  const replies = repliesKept(inTurn);
  const bases = basesKept();
  const { first, after } = turns();

  const settings = server.registerSettings(viewSettings);
  server.handle(changesRpc, listChanges);
  server.handle(watchRpc, watchChanges);
  server.handle(versionRpc, readVersion);
  server.handle(diffRpc, readDiff);
  server.handle(applyLinesRpc, after(applyLines));
  server.handle(applyFileRpc, after(applyFile));
  server.handle(applyModeRpc, after(applyMode));
  server.handle(groupRpc, readGroup);
  server.handle(applyGroupRpc, after(applyGroup));
  server.handle(contentsRpc, readContents);
  server.handle(patternsRpc, readPatterns);
  server.handle(excludesFileRpc, readExcludesFile);
  server.handle(ignoreRpc, ignore);
  server.handle(syntaxColorsRpc, syntaxColors);
  server.handle(comparisonRpc, readComparison);
  server.handle(keepBaseRpc, bases.keep);
  // The AI review tools read PR snapshots. These older review RPCs only manage local state.
  server.handle(pullRequestRpc, async () => ({ read: true, pullRequest: null }));
  server.handle(pullThreadsRpc, async () => ({
    kind: "refused" as const,
    reason: "Use code_review_read_pr to read GitHub pull request changes for the Code Review panel.",
  }));
  server.handle(resolveThreadRpc, async () => ({
    kind: "refused" as const,
    reason: "GitHub pull request writes are disabled in local Code Review mode.",
  }));
  server.handle(threadPlacesRpc, async () => ({ places: [] }));
  server.handle(commentPlacesRpc, async () => ({ places: [] }));
  server.handle(branchesRpc, listBranches);
  server.handle(distanceRpc, readDistance);
  server.handle(fetchedRpc, readFetched);
  server.handle(resolveRpc, resolveCommit);
  server.handle(commitsRpc, listCommits);
  server.handle(changedRpc, countChanged);
  server.handle(commitRpc, readCommit);
  server.handle(rangeRpc, readRange);
  server.handle(committedFilesRpc, listCommittedFiles);
  server.handle(committedCountsRpc, countCommitted);
  server.handle(committedDiffRpc, readCommittedDiff);
  server.handle(committedDiffsRpc, readCommittedDiffs);
  server.handle(committedNumberingRpc, readNumbering);
  server.handle(branchReviewRpc, readBranch);
  server.handle(reviewChangeRpc, reviews.change);
  server.handle(replyChangeRpc, replies.change);
  server.handle(postReviewRpc, async () => {
    throw new Error("Posting reviews to GitHub is disabled in local Code Review mode.");
  });
  server.handle(settlePostingRpc, async () => ({ isSettled: true }));
  server.handle(aiReviewListRpc, listAiReviews);
  server.handle(aiReviewWatchRpc, watchAiReviews);
  server.handle(aiReviewRefreshRpc, refreshAiReview);
  server.handle(aiReviewPrCommentsRpc, readPrComments);
  server.handle(aiReviewSectionDiffRpc, readAiReviewSectionDiff);
  server.handle(aiReviewSearchRpc, searchAiReview);
  server.handle(aiReviewFileLinesRpc, readAiReviewFileLines);
  server.handle(aiReviewSectionFilesRpc, listAiReviewSectionFiles);
  server.handle(aiReviewSectionCommitsRpc, listAiReviewSectionCommits);
  server.handle(aiReviewSectionLinksRpc, resolveAiReviewSectionLinks);
  server.handle(aiReviewGitReposRpc, discoverWorkspaceGitRepos);
  server.handle(aiReviewReplyRpc, handleAiReviewReply);
  server.handle(aiReviewMarkSentRpc, handleAiReviewMarkSent);
  server.handle(aiReviewDeleteRpc, handleAiReviewDelete);
  registerAiReviewAgentTools(server, settings);
  server.handle(keepWorktreeRpc, keepWorktree);
  server.handle(keepReviewedRpc, keepReviewed);
  server.handle(reviewedRpc, readReviewed);
  server.handle(markRpc, first(markFiles));

  return unsubscribeAll;
}
