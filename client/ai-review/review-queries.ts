import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";

import {
  aiReviewSectionCommitsRpc,
  type ReviewSection,
  type SectionGitTarget,
} from "../../shared/ai-review";
import { sectionSourceCacheKey } from "./review-helpers";

export function reviewSectionKey(section: ReviewSection, override?: SectionGitTarget) {
  return [
    section.id,
    section.directory,
    sectionSourceCacheKey(section.source),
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
