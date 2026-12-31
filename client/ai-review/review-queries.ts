import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";

import {
  aiReviewRefreshRpc,
  aiReviewSectionCommitsRpc,
  type AiReviewDocument,
  type ReviewSection,
  type SectionGitTarget,
} from "../../shared/ai-review";
import { sectionSourceCacheKey } from "./review-helpers";

export function useReviewRefresh(
  workspaceId: string,
  workspaceDirectory: string,
  review: AiReviewDocument | undefined,
  scope: "local" | "remote",
) {
  const refresh = useRpc(aiReviewRefreshRpc);
  const hasSources = review?.sections.some(({ source }) => scope === "remote"
    ? source.kind === "pull-request"
    : source.kind !== "pull-request" && source.kind !== "patch") === true;
  return useQuery({
    queryKey: ["ai-code-review", "refresh", workspaceId, review?.id, scope],
    queryFn: () => review !== undefined && hasSources
      ? refresh({ workspaceId, workspaceDirectory, reviewId: review.id, scope })
      : Promise.resolve({ errors: [] }),
    enabled: hasSources,
    refetchInterval: scope === "remote" ? 120_000 : false,
    refetchOnWindowFocus: "always",
    retry: false,
  });
}

export function reviewSectionKey(section: ReviewSection, override?: SectionGitTarget) {
  return [
    section.id,
    section.directory,
    sectionSourceCacheKey(section.source),
    section.revision ?? null,
    section.files ?? [],
    section.git ?? {},
    override ?? {},
  ];
}

export function useSectionCommits(
  workspaceDirectory: string,
  section: ReviewSection | undefined,
  override: SectionGitTarget | undefined,
  hideWhitespace: boolean,
  history = false,
  limit = 100,
) {
  const read = useRpc(aiReviewSectionCommitsRpc);
  return useQuery<RpcOutput<typeof aiReviewSectionCommitsRpc>>({
    queryKey: [
      "ai-code-review",
      "section-commits",
      workspaceDirectory,
      ...(section === undefined ? [null] : reviewSectionKey(section, override)),
      hideWhitespace,
      history,
      limit,
    ],
    queryFn: () =>
      section === undefined
        ? Promise.resolve({ resolvedDirectory: workspaceDirectory, commits: [] })
        : read({
            workspaceDirectory,
            section,
            hideWhitespace,
            history,
            limit,
            ...(override !== undefined ? { gitOverride: override } : {}),
          }),
    enabled: section !== undefined,
    gcTime: 60_000,
  });
}
