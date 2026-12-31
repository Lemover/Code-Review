import type { PluginTheme, RpcOutput } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useQueries } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { useContext, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { aiReviewPrCommentsRpc, type PrComment, type PrCommentTranslations, type ReviewSection } from "../../shared/ai-review";
import { FontSizesContext } from "../fonts";

export type PrDiscussion = RpcOutput<typeof aiReviewPrCommentsRpc>;
export const noPrComments: readonly PrComment[] = [];

export function usePrDiscussions(sections: readonly ReviewSection[]): ReadonlyMap<string, PrDiscussion> {
  const sources = [...new Set(sections.flatMap(({ source }) => source.kind === "pull-request" ? [source.snapshotId] : []))];
  const read = useRpc(aiReviewPrCommentsRpc);
  const queries = useQueries({ queries: sources.map((snapshotId) => ({
    queryKey: ["ai-code-review", "pr-discussion", snapshotId],
    queryFn: () => read({ snapshotId }),
    staleTime: Infinity,
    gcTime: 60_000,
  })) });
  const result = new Map<string, PrDiscussion>();
  for (const [index, snapshotId] of sources.entries()) {
    const query = queries[index];
    if (query?.data !== undefined) result.set(snapshotId, query.data);
    else if (query?.isError === true) result.set(snapshotId, { comments: [], error: "The saved PR discussion could not be loaded." });
  }
  return result;
}

export function fileCommentsBySection(
  sections: readonly ReviewSection[],
  discussions: ReadonlyMap<string, PrDiscussion>,
): ReadonlyMap<string, readonly PrComment[]> {
  const assigned = new Map<string, PrComment[]>();
  for (const [snapshotId, discussion] of discussions) {
    const matching = sections.filter(({ source }) => source.kind === "pull-request" && source.snapshotId === snapshotId);
    if (matching.length === 0) continue;
    for (const comment of discussion.comments) {
      const path = comment.path;
      if (path === undefined) continue;
      const section = matching.find(({ files }) => files?.includes(path)) ??
        matching.find(({ files }) => files === undefined || files.length === 0) ?? matching[0]!;
      const comments = assigned.get(section.id) ?? [];
      comments.push(comment);
      assigned.set(section.id, comments);
    }
  }
  return assigned;
}

export function PrCommentList({ comments, translations, inCommitPreview = false, inlineByReview, showInline = false, theme }: {
  comments: readonly PrComment[];
  translations: PrCommentTranslations | undefined;
  inCommitPreview?: boolean;
  inlineByReview?: ReadonlyMap<string, readonly PrComment[]>;
  showInline?: boolean;
  theme: PluginTheme;
}): ReactElement | null {
  const fonts = useContext(FontSizesContext);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  if (comments.length === 0) return null;

  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fonts.small, fontWeight: "700" }}>
        {showInline ? "Inline comments" : "GitHub comments"} ({comments.length})
      </Text>
      {comments.map((comment) => {
        const open = showInline !== toggled.has(comment.id);
        const line = comment.endLine === undefined ? "File" :
          `${inCommitPreview ? "PR " : ""}${comment.side === "old" ? "Old " : ""}L${comment.startLine ?? comment.endLine}` +
          (comment.startLine !== undefined && comment.startLine !== comment.endLine ? `–L${comment.endLine}` : "");
        const context = comment.path === undefined ? (comment.id.startsWith("review-") ? "Review summary" : "PR discussion") :
          `${comment.outdated === true ? "Earlier revision · " : ""}${line}`;
        const translation = translations?.[comment.translationKey];
        return (
          <View key={comment.id} style={{ borderTopWidth: 1, borderColor: theme.colors.border, paddingVertical: 6, gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
                onPress={() => setToggled((previous) => {
                  const next = new Set(previous);
                  if (next.has(comment.id)) next.delete(comment.id);
                  else next.add(comment.id);
                  return next;
                })}
                style={{ flex: 1, flexDirection: "row", gap: 5, alignItems: "center" }}>
                <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foreground, fontSize: fonts.small }} numberOfLines={1}>
                  {comment.author === null ? "Deleted account" : `@${comment.author}`} · {context}
                  {showInline && comment.path !== undefined ? ` · ${comment.path}` : ""}
                  {comment.replyTo !== undefined ? " · Reply" : ""}
                </Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="Open comment on GitHub"
                onPress={() => { void openExternalUrl(comment.url); }}>
                <Icon name="ExternalLink" size={12} color={theme.colors.accent} />
              </Pressable>
            </View>
            {open ? (
              <View style={{ gap: 4, paddingLeft: 16 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fonts.small }}>Original</Text>
                <Markdown>{comment.body}</Markdown>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fonts.small }}>Chinese translation</Text>
                {translation !== undefined ? <Markdown>{translation}</Markdown> : (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fonts.small }}>Translation pending</Text>
                )}
                <PrCommentList
                  comments={inlineByReview?.get(comment.id) ?? noPrComments}
                  translations={translations}
                  showInline
                  theme={theme}
                />
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
