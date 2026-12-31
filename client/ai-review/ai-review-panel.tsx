import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  processColor,
  type TextInput as NativeTextInput,
} from "react-native";

import {
  aiReviewDeleteRpc,
  aiReviewEnableRpc,
  aiReviewListRpc,
  aiReviewMarkSentRpc,
  aiReviewReplyRpc,
  aiReviewSectionLinksRpc,
  aiReviewWatchRpc,
  type AiReviewDocument,
  type AiReviewReplyAction,
  type ReviewAnnotation,
  type ReviewFileUpdate,
  type SectionGitTarget,
  type SectionPrLink,
  type ThreadReply,
} from "../../shared/ai-review";
import {
  buildVerificationFeedbackHint,
  type BusySendBehavior,
  type VerificationDelegationConfig,
} from "../../shared/settings";
import { monospace } from "../diff-styles";
import { FontSizesContext } from "../fonts";
import { createUniqueKeyId } from "../keyboard";
import { whileShown } from "../shown";
import { Subscribed } from "../subscribed";
import { Separator } from "../separator";
import { tintOf } from "../tints";
import { readStorageJson, writeStorageJson } from "../web";
import {
  ActiveReplyContext,
  EnterBehaviorContext,
  KeySubmitView,
  ReviewReplyAnchor,
  ReviewReplyContext,
  ScrollContainerIdContext,
  useRevealReviewReply,
} from "./annotation-card";
import { PrMessageBanner } from "./pr-message-banner";
import { fileCommentsBySection, noPrComments, usePrDiscussions, type PrDiscussion } from "./pr-comments";
import { enableReviewAgent } from "./review-agent";
import { useReviewRefresh } from "./review-queries";
import {
  categoryMeta,
  commitScope,
  detectReviewUpdates,
  draftItemsOf,
  formatLineRange,
  formatReviewFeedbackPrompt,
  isAnnotationAwaitingReply,
  isGlobalAwaitingReply,
  isLineCommentAwaitingReply,
  isReviewQueueMessageFor,
  sectionSummaryCounts,
  shortSectionTabLabel,
  shouldSendOnKey,
  sortedWalkthroughAnnotations,
  sourceBadgeLabel,
  splitThreadReplies,
  unansweredSentFeedbackOf,
  unreadFileUpdates,
  unreadReviewReplies,
  type DraftItem,
  type UnreadReviewReply,
} from "./review-helpers";
import {
  SectionDiffView,
  type DiffMode,
  type ExplanationPlacement,
  type ScrollRequest,
} from "./section-diff-view";
import { ReviewNavigator, type CommitSelection } from "./review-navigator";
import { ReviewSearch } from "./review-search";

export interface AiReviewPanelProps {
  workspaceId: string;
  workspaceDirectory: string;
  hideWhitespace: boolean;
  defaultDiffMode: DiffMode;
  defaultExplanationPlacement: ExplanationPlacement;
  busySendBehavior: BusySendBehavior;
  delegationConfig: VerificationDelegationConfig;
  onOpenAgent?: ((agentId: string) => void) | undefined;
  theme: PluginTheme;
}

const OVERVIEW_TAB = "__overview__";
const noUnreadReplies: readonly UnreadReviewReply[] = [];

type CommitNavigation = CommitSelection & {
  reviewId: string;
  returnTo: { sectionId: string; path: string | null };
};

function openPrInBrowser(url: string): void {
  if (typeof openExternalUrl === "function") {
    void openExternalUrl(url);
  } else {
    void Linking.openURL(url);
  }
}

interface PersistedDraftBundle {
  draftOverrides?: Record<string, string>;
  globalNote?: string;
}

function draftStorageKey(workspaceId: string, reviewId: string): string {
  return `code-review:drafts:v1:${workspaceId}:${reviewId}`;
}

function sectionGitStorageKey(workspaceId: string, reviewId: string): string {
  return `code-review:section-git:v1:${workspaceId}:${reviewId}`;
}

function readRepliesStorageKey(workspaceId: string, reviewId: string | null): string {
  return `code-review:read-replies:v1:${workspaceId}:${reviewId ?? ""}`;
}

function GlobalThreadList({
  replies,
  theme,
}: {
  replies: readonly ThreadReply[];
  theme: PluginTheme;
}): ReactElement | null {
  const fonts = useContext(FontSizesContext);
  const [showEarlier, setShowEarlier] = useState(false);
  const { earlier, visible } = useMemo(() => splitThreadReplies(replies), [replies]);
  useRevealReviewReply(visible, earlier, setShowEarlier);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        wrap: { gap: 6, marginTop: 6 },
        heading: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        toggle: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        toggleText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        item: {
          gap: 3,
          padding: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        agentItem: {
          backgroundColor:
            tintOf(processColor(theme.colors.accent), 0.08) ?? theme.colors.surface0,
        },
        author: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        agentAuthor: { color: theme.colors.accent },
      }),
    [theme, fonts],
  );

  if (replies.length === 0) {
    return null;
  }

  return (
    <View style={styles.wrap}>
      <Text style={styles.heading}>全局讨论记录 ({String(replies.length)})</Text>
      {earlier.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          style={styles.toggle}
          onPress={() => {
            setShowEarlier((open) => !open);
          }}
        >
          <Icon
            name={showEarlier ? "ChevronDown" : "ChevronRight"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <Text style={styles.toggleText}>
            {showEarlier
              ? `收起更早的 ${String(earlier.length)} 条全局对话`
              : `展开更早的 ${String(earlier.length)} 条全局对话`}
          </Text>
        </Pressable>
      ) : null}
      {(showEarlier ? replies : visible).map((rep) => (
        <ReviewReplyAnchor
          key={rep.id}
          replyId={rep.id}
          style={[styles.item, rep.author === "agent" && styles.agentItem]}
        >
          <Text style={[styles.author, rep.author === "agent" && styles.agentAuthor]}>
            {rep.author === "agent" ? "AI 全局回复" : "你的全局意见 · 已发回原对话"}
          </Text>
          <Markdown>{rep.body}</Markdown>
        </ReviewReplyAnchor>
      ))}
    </View>
  );
}

function GlobalSummaryBanner({
  review,
  expanded,
  hasUnreadUpdate,
  awaitingReply,
  onToggle,
  theme,
}: {
  review: AiReviewDocument;
  expanded: boolean;
  hasUnreadUpdate: boolean;
  awaitingReply: boolean;
  onToggle: () => void;
  theme: PluginTheme;
}): ReactElement | null {
  const fonts = useContext(FontSizesContext);
  const summaryText = review.summary.trim();
  const hasSummary = summaryText.length > 0;
  const hasReplies = review.generalReplies.length > 0;

  const preview = useMemo(() => {
    const first = summaryText
      .split("\n")
      .map((line) => line.replace(/^#+\s*/u, "").trim())
      .find((line) => line.length > 0);

    return first ?? "点击展开查看全局说明";
  }, [summaryText]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        wrap: {
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        head: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 7,
        },
        label: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.accent,
        },
        preview: {
          flex: 1,
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        badge: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        unreadBadge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusSuccess), 0.18) ?? theme.colors.surface0,
        },
        unreadBadgeText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusSuccess,
        },
        awaitingBadge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusWarning), 0.2) ?? theme.colors.surface0,
        },
        awaitingBadgeText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusWarning,
        },
        body: {
          paddingHorizontal: 14,
          paddingBottom: 10,
          gap: 6,
          maxHeight: 240,
        },
      }),
    [theme, fonts],
  );

  if (!hasSummary && !hasReplies) {
    return null;
  }

  return (
    <View style={styles.wrap}>
      <Pressable accessibilityRole="button" style={styles.head} onPress={onToggle}>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={14}
          color={theme.colors.accent}
        />
        <Text style={styles.label}>全局说明</Text>
        {hasUnreadUpdate ? (
          <View style={styles.unreadBadge}>
            <Text style={styles.unreadBadgeText}>有新更新</Text>
          </View>
        ) : null}
        {awaitingReply ? (
          <View style={styles.awaitingBadge}>
            <Text style={styles.awaitingBadgeText}>待回复</Text>
          </View>
        ) : null}
        {!expanded ? (
          <Text style={styles.preview} numberOfLines={1}>
            {preview}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        {hasReplies ? (
          <Text style={styles.badge}>{String(review.generalReplies.length)} 条全局讨论</Text>
        ) : null}
      </Pressable>
      {expanded ? (
        <ScrollView style={styles.body}>
          {hasSummary ? <Markdown>{review.summary}</Markdown> : null}
          <GlobalThreadList replies={review.generalReplies} theme={theme} />
        </ScrollView>
      ) : null}
    </View>
  );
}

function OverviewTab({
  review,
  prDiscussions,
  prLinkBySectionId,
  onOpenSection,
  onOpenPrUrl,
  onJumpToAnnotation,
  onRequestPrMessageTranslation,
  availableHeight,
  theme,
}: {
  review: AiReviewDocument;
  prDiscussions: ReadonlyMap<string, PrDiscussion>;
  prLinkBySectionId: ReadonlyMap<string, SectionPrLink>;
  onOpenSection: (sectionId: string) => void;
  onOpenPrUrl: (url: string) => void;
  onJumpToAnnotation: (sectionId: string, path: string, annotationId: string) => void;
  onRequestPrMessageTranslation: (snapshotId: string, commentKeys: readonly string[]) => Promise<void>;
  availableHeight: number;
  theme: PluginTheme;
}): ReactElement {
  const fonts = useContext(FontSizesContext);
  const [scrollId] = useState(() => createUniqueKeyId("cr-overview"));
  const [walkthroughOpen, setWalkthroughOpen] = useState(false);
  const walkthrough = useMemo(() => sortedWalkthroughAnnotations(review), [review]);
  const sectionById = useMemo(
    () => new Map(review.sections.map((s) => [s.id, s] as const)),
    [review.sections],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        scroll: { flex: 1 },
        content: { padding: 16, gap: 16, maxWidth: 1080 },
        card: {
          padding: 14,
          gap: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        heading: {
          fontSize: fonts.text + 1,
          fontWeight: "700",
          color: theme.colors.foreground,
        },
        sectionGrid: { gap: 10 },
        sectionCard: {
          padding: 12,
          gap: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        sectionHead: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        },
        sectionTitle: {
          fontSize: fonts.text,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        monoPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 4,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        monoText: {
          fontFamily: monospace,
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        statText: {
          fontSize: fonts.small,
          color: theme.colors.accent,
          fontWeight: "600",
        },
        stepRow: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          padding: 10,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        stepNum: {
          minWidth: 26,
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 4,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.14) ?? theme.colors.surface1,
          alignItems: "center",
        },
        stepNumText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.accent,
        },
        stepTitle: {
          fontSize: fonts.text,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        stepMeta: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        awaitingPill: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusWarning), 0.2) ?? theme.colors.surface1,
        },
        awaitingPillText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusWarning,
        },
        prLinkBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: tintOf(processColor(theme.colors.accent), 0.45) ?? theme.colors.border,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.08) ?? theme.colors.surface0,
        },
        prLinkText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        walkthroughHead: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
      }),
    [theme, fonts],
  );

  return (
    <ScrollView nativeID={scrollId} style={styles.scroll} contentContainerStyle={styles.content}>
      {review.summary.trim().length > 0 || review.generalReplies.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.heading}>全局改动说明</Text>
          {review.summary.trim().length > 0 ? <Markdown>{review.summary}</Markdown> : null}
          <ScrollContainerIdContext value={scrollId}>
            <GlobalThreadList replies={review.generalReplies} theme={theme} />
          </ScrollContainerIdContext>
        </View>
      ) : null}

      <PrMessageBanner
        key={review.id}
        review={review}
        discussions={prDiscussions}
        onRequestTranslation={onRequestPrMessageTranslation}
        availableHeight={availableHeight}
        theme={theme}
      />

      <View style={styles.sectionGrid}>
        <Text style={styles.heading}>涉及 PR / 子目录 ({String(review.sections.length)})</Text>
        {review.sections.map((section) => {
          const counts = sectionSummaryCounts(review, section);
          const prLink = prLinkBySectionId.get(section.id);
          const awaitingCount =
            review.annotations.filter(
              (ann) => ann.sectionId === section.id && isAnnotationAwaitingReply(ann),
            ).length +
            review.lineComments.filter(
              (cmt) => cmt.sectionId === section.id && isLineCommentAwaitingReply(cmt),
            ).length;

          return (
            <Pressable
              key={section.id}
              accessibilityRole="button"
              style={styles.sectionCard}
              onPress={() => {
                onOpenSection(section.id);
              }}
            >
              <View style={styles.sectionHead}>
                <Icon
                  name={prLink !== undefined ? "GitPullRequest" : "Folder"}
                  size={15}
                  color={theme.colors.accent}
                />
                <Text style={styles.sectionTitle}>{section.label}</Text>
                <View style={styles.monoPill}>
                  <Text style={styles.monoText}>{section.directory}</Text>
                </View>
                <View style={styles.monoPill}>
                  <Text style={styles.monoText}>{sourceBadgeLabel(section.source)}</Text>
                </View>
                <View style={{ flex: 1 }} />
                {prLink !== undefined ? (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.prLinkBtn}
                    onPress={(event) => {
                      event.stopPropagation();
                      onOpenPrUrl(prLink.url);
                    }}
                  >
                    <Text style={styles.prLinkText}>打开 PR</Text>
                    <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                  </Pressable>
                ) : null}
                <Text style={styles.statText}>
                  {String(counts.resolvedItems)}/{String(counts.totalItems)} 已解决
                </Text>
                {awaitingCount > 0 ? (
                  <View style={styles.awaitingPill}>
                    <Text style={styles.awaitingPillText}>{String(awaitingCount)} 待回复</Text>
                  </View>
                ) : null}
                {counts.drafts > 0 ? (
                  <Text style={[styles.statText, { color: theme.colors.statusWarning }]}>
                    · {String(counts.drafts)} 待发
                  </Text>
                ) : null}
                <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
              </View>
              {section.summary !== undefined && section.summary.trim().length > 0 ? (
                <Markdown>{section.summary}</Markdown>
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {walkthrough.length > 0 ? (
        <View style={styles.card}>
          <Pressable
            accessibilityRole="button"
            style={styles.walkthroughHead}
            onPress={() => {
              setWalkthroughOpen((open) => !open);
            }}
          >
            <Icon
              name={walkthroughOpen ? "ChevronDown" : "ChevronRight"}
              size={15}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.heading}>导览清单 ({String(walkthrough.length)} 条解释)</Text>
          </Pressable>
          {walkthroughOpen
            ? walkthrough.map((ann, idx) => {
                const sec = sectionById.get(ann.sectionId);
                const meta = categoryMeta(ann.category);
                const awaiting = isAnnotationAwaitingReply(ann);

                return (
                  <Pressable
                    key={ann.id}
                    accessibilityRole="button"
                    style={styles.stepRow}
                    onPress={() => {
                      onJumpToAnnotation(ann.sectionId, ann.path, ann.id);
                    }}
                  >
                    <View style={styles.stepNum}>
                      <Text style={styles.stepNumText}>#{String(ann.order ?? idx + 1)}</Text>
                    </View>
                    <View style={{ flex: 1, gap: 3 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text style={[styles.stepTitle, { flexShrink: 1 }]} numberOfLines={1}>
                          {ann.title ??
                            `${ann.path} (${formatLineRange(ann.startLine, ann.endLine, ann.side)})`}
                        </Text>
                        {awaiting ? (
                          <View style={styles.awaitingPill}>
                            <Text style={styles.awaitingPillText}>待回复</Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.stepMeta}>
                        [{sec !== undefined ? shortSectionTabLabel(sec) : ann.sectionId}] {ann.path}{" "}
                        · {formatLineRange(ann.startLine, ann.endLine, ann.side)} · {meta.label}
                        {ann.resolved ? " · 已解决" : ""}
                      </Text>
                    </View>
                    <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                  </Pressable>
                );
              })
            : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

export function AiReviewPanel({
  workspaceId,
  workspaceDirectory,
  hideWhitespace,
  defaultDiffMode,
  defaultExplanationPlacement,
  busySendBehavior,
  delegationConfig,
  onOpenAgent,
  theme,
}: AiReviewPanelProps): ReactElement {
  const fonts = useContext(FontSizesContext);
  const enterBehavior = useContext(EnterBehaviorContext);
  const paseo = usePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();

  const listReviews = useRpc(aiReviewListRpc);
  const enableReview = useRpc(aiReviewEnableRpc);
  const resolveSectionLinks = useRpc(aiReviewSectionLinksRpc);
  const mutateReply = useRpc(aiReviewReplyRpc);
  const markSent = useRpc(aiReviewMarkSentRpc);
  const deleteReview = useRpc(aiReviewDeleteRpc);

  const [panelWidth, setPanelWidth] = useState(1200);
  const [wantedSidebarWidth, setWantedSidebarWidth] = useState<number | null>(null);
  const [navigationVisible, setNavigationVisible] = useState<boolean | null>(null);
  const [commitNavigation, setCommitSelection] = useState<CommitNavigation | null>(null);
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [searchReviewId, setSearchReviewId] = useState<string | null>(null);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest | null>(null);
  const scrollNonceRef = useRef(0);
  const [replyJump, setReplyJump] = useState<{ id: string; nonce: number } | null>(null);
  const [diffModeOverride, setDiffModeOverride] = useState<DiffMode | null>(null);
  const [explanationPlacementOverride, setExplanationPlacementOverride] =
    useState<ExplanationPlacement | null>(null);
  const [hideWhitespaceOverride, setHideWhitespaceOverride] = useState<boolean | null>(null);
  const diffMode = diffModeOverride ?? defaultDiffMode;
  const explanationPlacement = explanationPlacementOverride ?? defaultExplanationPlacement;
  const effectiveHideWhitespace = hideWhitespaceOverride ?? hideWhitespace;
  const [globalSummaryOpen, setGlobalSummaryOpen] = useState(false);
  const [reviewMainHeight, setReviewMainHeight] = useState(0);
  const [globalDockOpen, setGlobalDockOpen] = useState(false);
  const globalInputRef = useRef<NativeTextInput>(null);
  const [activeReplyAnnotationId, setActiveReplyAnnotationId] = useState<string | null>(null);
  const [globalNote, setGlobalNote] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const [sending, setSending] = useState(false);

  // Client-side draft map mirrored to client storage per review: zero RPC churn/flicker while
  // typing, and survives plugin reloads, updates, and tab switches without losing input.
  const [draftOverrides, setDraftOverrides] = useState<Readonly<Record<string, string>>>({});
  const [sectionGitOverrides, setSectionGitOverrides] = useState<
    Readonly<Record<string, SectionGitTarget>>
  >({});
  const [savingDraftIds, setSavingDraftIds] = useState<ReadonlySet<string>>(() => new Set());
  const draftOverridesRef = useRef<Readonly<Record<string, string>>>({});
  const hydratedReviewIdRef = useRef<string | null>(null);

  draftOverridesRef.current = draftOverrides;

  // Live unread update tracking (AI replies / explanation edits / external git file edits).
  const prevReviewByIdRef = useRef(new Map<string, AiReviewDocument>());
  const [updatedAnnotationIds, setUpdatedAnnotationIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [unreadGlobal, setUnreadGlobal] = useState(false);
  const [unreadDiffBySection, setUnreadDiffBySection] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());

  const reviewsQuery = useQuery({
    queryKey: ["ai-code-review", "list", workspaceId],
    queryFn: () => listReviews({ workspaceId }),
  });

  const reviews = reviewsQuery.data?.reviews ?? [];
  const activeReview = useMemo<AiReviewDocument | undefined>(() => {
    if (reviews.length === 0) {
      return undefined;
    }

    if (selectedReviewId !== null) {
      const found = reviews.find((item) => item.id === selectedReviewId);

      if (found !== undefined) {
        return found;
      }
    }

    return reviews[0];
  }, [reviews, selectedReviewId]);

  const localRefresh = useReviewRefresh(workspaceId, workspaceDirectory, activeReview, "local");
  const remoteRefresh = useReviewRefresh(workspaceId, workspaceDirectory, activeReview, "remote");
  const refreshErrors = [
    ...(localRefresh.data?.errors ?? []),
    ...(remoteRefresh.data?.errors ?? []),
    ...[localRefresh.error, remoteRefresh.error].flatMap((error) => error === null ? [] : [error.message]),
  ];
  const prDiscussions = usePrDiscussions(activeReview?.sections ?? []);
  const prFileComments = fileCommentsBySection(activeReview?.sections ?? [], prDiscussions);
  const pendingChangeCount = activeReview?.pendingChanges?.length ?? 0;

  const prLinksQuery = useQuery({
    queryKey: [
      "ai-code-review",
      "section-links",
      workspaceDirectory,
      activeReview?.id ?? null,
      activeReview?.sections.map((s) => `${s.id}:${s.label}:${s.directory}:${s.prUrl ?? ""}`) ?? [],
    ],
    enabled: activeReview !== undefined,
    queryFn: () =>
      activeReview === undefined
        ? Promise.resolve({ links: [] })
        : resolveSectionLinks({
            workspaceDirectory,
            sections: activeReview.sections,
            summary: activeReview.summary,
          }),
    gcTime: 60_000,
    placeholderData: (previousData) => previousData,
  });

  const prevLinksRefreshRef = useRef(refreshToken);

  useEffect(() => {
    if (prevLinksRefreshRef.current === refreshToken) {
      return;
    }

    prevLinksRefreshRef.current = refreshToken;

    if (activeReview !== undefined) {
      void prLinksQuery.refetch();
    }
  }, [refreshToken, activeReview, prLinksQuery]);

  const prLinks = prLinksQuery.data?.links ?? [];
  const prLinkBySectionId = useMemo(
    () => new Map(prLinks.map((link) => [link.sectionId, link] as const)),
    [prLinks],
  );

  const effectiveTab = useMemo(() => {
    if (activeReview === undefined) {
      return OVERVIEW_TAB;
    }

    if (activeTab === OVERVIEW_TAB) {
      return OVERVIEW_TAB;
    }

    if (activeTab !== null && activeReview.sections.some((s) => s.id === activeTab)) {
      return activeTab;
    }

    return activeReview.sections[0]?.id ?? OVERVIEW_TAB;
  }, [activeReview, activeTab]);

  const activeSection = useMemo(
    () =>
      activeReview === undefined || effectiveTab === OVERVIEW_TAB
        ? undefined
        : activeReview.sections.find((s) => s.id === effectiveTab),
    [activeReview, effectiveTab],
  );

  const activeReviewId = activeReview?.id ?? null;
  const readRepliesQueryKey = useMemo(
    () => ["ai-code-review", "read-replies", workspaceId, activeReviewId] as const,
    [workspaceId, activeReviewId],
  );
  const readRepliesKey = readRepliesStorageKey(workspaceId, activeReviewId);
  const loadReadReplies = () => {
    const saved = readStorageJson<unknown>(readRepliesKey);
    return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
  };
  const { data: readReplyIds } = useQuery({
    queryKey: readRepliesQueryKey,
    queryFn: loadReadReplies,
    initialData: loadReadReplies,
    staleTime: Infinity,
  });
  const unreadReplies = useMemo(
    () =>
      activeReview === undefined
        ? noUnreadReplies
        : unreadReviewReplies(activeReview, new Set(readReplyIds)),
    [activeReview, readReplyIds],
  );
  const unreadUpdates = useMemo(
    () => activeReview === undefined ? [] : unreadFileUpdates(activeReview, new Set(readReplyIds)),
    [activeReview, readReplyIds],
  );
  const newAgentReplyAnnotationIds = useMemo(
    () =>
      new Set(unreadReplies.flatMap((reply) => reply.kind === "annotation" ? [reply.threadId] : [])),
    [unreadReplies],
  );
  const unreadAnnotationIds = useMemo(
    () => new Set([...updatedAnnotationIds, ...newAgentReplyAnnotationIds]),
    [updatedAnnotationIds, newAgentReplyAnnotationIds],
  );
  const unreadCommentIds = useMemo(
    () =>
      new Set(unreadReplies.flatMap((reply) => reply.kind === "line-comment" ? [reply.threadId] : [])),
    [unreadReplies],
  );
  const hasUnreadGlobalReply = unreadReplies.some((reply) => reply.kind === "global");
  const markRepliesRead = useCallback(
    (ids: readonly string[]) => {
      if (activeReviewId === null || ids.length === 0) return;

      const previous = queryClient.getQueryData<string[]>(readRepliesQueryKey) ?? [];
      const read = new Set([...previous, ...ids]);
      if (read.size === previous.length) return;

      const next = [...read];
      queryClient.setQueryData(readRepliesQueryKey, next);
      writeStorageJson(readRepliesKey, next);
    },
    [activeReviewId, queryClient, readRepliesKey, readRepliesQueryKey],
  );
  const markReplyRead = useCallback((id: string) => markRepliesRead([id]), [markRepliesRead]);
  const replyContext = useMemo(
    () => ({
      unreadIds: new Set(unreadReplies.map((reply) => reply.id)),
      onRead: markReplyRead,
      jump: replyJump,
    }),
    [unreadReplies, markReplyRead, replyJump],
  );

  // Hydrate persisted drafts when a review loads or when switching between reviews.
  useEffect(() => {
    if (activeReviewId === null) {
      hydratedReviewIdRef.current = null;

      return;
    }

    if (hydratedReviewIdRef.current === activeReviewId) {
      return;
    }

    const stored = readStorageJson<PersistedDraftBundle>(
      draftStorageKey(workspaceId, activeReviewId),
    );
    const nextOverrides: Record<string, string> = {};

    if (stored?.draftOverrides !== undefined && typeof stored.draftOverrides === "object") {
      for (const [key, value] of Object.entries(stored.draftOverrides)) {
        if (typeof value === "string" && value.length > 0) {
          nextOverrides[key] = value;
        }
      }
    }

    hydratedReviewIdRef.current = activeReviewId;
    setDraftOverrides(nextOverrides);
    setGlobalNote(typeof stored?.globalNote === "string" ? stored.globalNote : "");
    const storedGit = readStorageJson<Record<string, SectionGitTarget>>(
      sectionGitStorageKey(workspaceId, activeReviewId),
    );
    setSectionGitOverrides(
      storedGit !== null && typeof storedGit === "object" ? storedGit : {},
    );
  }, [workspaceId, activeReviewId]);

  const handleChangeSectionGitOverride = useCallback(
    (sectionId: string, nextTarget: SectionGitTarget | null) => {
      if (activeReviewId === null) {
        return;
      }

      setSectionGitOverrides((curr) => {
        const next = { ...curr };

        if (nextTarget === null) {
          delete next[sectionId];
        } else {
          next[sectionId] = nextTarget;
        }

        writeStorageJson(
          sectionGitStorageKey(workspaceId, activeReviewId),
          Object.keys(next).length > 0 ? next : null,
        );

        return next;
      });
    },
    [workspaceId, activeReviewId],
  );

  // Persist unsent drafts synchronously to client storage without touching the server or diff view.
  useEffect(() => {
    if (activeReviewId === null || hydratedReviewIdRef.current !== activeReviewId) {
      return;
    }

    const cleaned: Record<string, string> = {};

    for (const [key, value] of Object.entries(draftOverrides)) {
      if (value.length > 0) {
        cleaned[key] = value;
      }
    }

    const key = draftStorageKey(workspaceId, activeReviewId);

    if (Object.keys(cleaned).length === 0 && globalNote.length === 0) {
      writeStorageJson(key, null);
    } else {
      writeStorageJson(key, { draftOverrides: cleaned, globalNote });
    }
  }, [workspaceId, activeReviewId, draftOverrides, globalNote]);

  // Detect live AI updates (new AI replies, updated explanations, new global replies) while user reads.
  useEffect(() => {
    const liveIds = new Set(reviews.map((item) => item.id));

    for (const id of prevReviewByIdRef.current.keys()) {
      if (!liveIds.has(id)) {
        prevReviewByIdRef.current.delete(id);
      }
    }

    if (activeReview === undefined) {
      return;
    }

    const prev = prevReviewByIdRef.current.get(activeReview.id);

    prevReviewByIdRef.current.set(activeReview.id, activeReview);

    if (prev === undefined) {
      return;
    }

    const diff = detectReviewUpdates(prev, activeReview);

    const replied = new Set(diff.newAgentReplyAnnotationIds);
    const revised = diff.updatedAnnotationIds.filter((id) => !replied.has(id));
    if (revised.length > 0) {
      setUpdatedAnnotationIds((curr) => new Set([...curr, ...revised]));
    }

    if (diff.updatedGlobal) {
      setUnreadGlobal(true);
    }

    const replyCount =
      diff.newAgentReplyAnnotationIds.length + diff.newAgentReplyCommentIds.length;
    const totalNew =
      diff.updatedAnnotationIds.length +
      diff.updatedCommentIds.length +
      (diff.updatedGlobal ? 1 : 0);

    if (totalNew > 0) {
      toast.show(
        replyCount > 0
          ? `${replyCount} new replies. See Unread replies in the sidebar.`
          : `${totalNew} review updates. Open the marked files or the overview.`,
        { variant: "success" },
      );
    }
  }, [activeReview, reviews, toast]);

  // Auto-clear global update reminder once user views the Overview tab or expanded global summary.
  useEffect(() => {
    if (!unreadGlobal || (effectiveTab !== OVERVIEW_TAB && !globalSummaryOpen)) {
      return () => {};
    }

    const timer = setTimeout(() => {
      setUnreadGlobal(false);
    }, 1200);

    return () => {
      clearTimeout(timer);
    };
  }, [unreadGlobal, effectiveTab, globalSummaryOpen]);

  const draftTextOf = useCallback(
    (annotationId: string): string => {
      const override = draftOverrides[annotationId];

      if (override !== undefined) {
        return override;
      }

      const ann = activeReview?.annotations.find((item) => item.id === annotationId);
      const savedDraft = ann?.replies.find(
        (rep) => rep.author === "user" && rep.status === "draft",
      );

      return savedDraft?.body ?? "";
    },
    [draftOverrides, activeReview],
  );

  const commentDraftTextOf = useCallback(
    (commentId: string): string => {
      const override = draftOverrides[`cmt:${commentId}`];

      if (override !== undefined) {
        return override;
      }

      const cmt = activeReview?.lineComments.find((item) => item.id === commentId);
      const savedDraft = (cmt?.replies ?? []).find(
        (rep) => rep.author === "user" && rep.status === "draft",
      );

      return savedDraft?.body ?? "";
    },
    [draftOverrides, activeReview],
  );

  // Compute live pending items including unsaved keystrokes in annotation & comment inputs.
  const effectiveDrafts = useMemo<DraftItem[]>(() => {
    if (activeReview === undefined) {
      return [];
    }

    const base = draftItemsOf(activeReview);
    const sectionsById = new Map(activeReview.sections.map((s) => [s.id, s] as const));
    const annById = new Map(activeReview.annotations.map((a) => [a.id, a] as const));
    const cmtById = new Map(activeReview.lineComments.map((c) => [c.id, c] as const));
    const result: DraftItem[] = [];
    const handledKeys = new Set<string>();

    for (const item of base) {
      if (item.kind === "annotation-reply" && item.annotationId !== undefined) {
        handledKeys.add(item.annotationId);
        const liveText = draftTextOf(item.annotationId).trim();

        if (liveText.length > 0) {
          result.push({ ...item, body: liveText });
        }
      } else if (item.kind === "line-comment-reply" && item.commentId !== undefined) {
        handledKeys.add(`cmt:${item.commentId}`);
        const liveText = commentDraftTextOf(item.commentId).trim();

        if (liveText.length > 0) {
          result.push({ ...item, body: liveText });
        }
      } else {
        result.push(item);
      }
    }

    for (const [draftKey, raw] of Object.entries(draftOverrides)) {
      if (handledKeys.has(draftKey)) {
        continue;
      }

      const trimmed = raw.trim();

      if (trimmed.length === 0) {
        continue;
      }

      if (draftKey.startsWith("cmt:")) {
        const commentId = draftKey.slice(4);
        const cmt = cmtById.get(commentId);

        if (cmt === undefined) {
          continue;
        }

        const sec = sectionsById.get(cmt.sectionId);

        result.push({
          kind: "line-comment-reply",
          id: `pending:cmt:${commentId}`,
          sectionId: cmt.sectionId,
          sectionLabel: sec?.label ?? cmt.sectionId,
          sectionDirectory: sec?.directory ?? ".",
          path: cmt.path,
          side: cmt.side,
          startLine: cmt.startLine,
          endLine: cmt.endLine,
          commentId: cmt.id,
          commentExcerpt: cmt.body.split("\n")[0]?.slice(0, 120),
          body: trimmed,
          createdAt: Date.now(),
        });
        continue;
      }

      const ann = annById.get(draftKey);

      if (ann === undefined) {
        continue;
      }

      const sec = sectionsById.get(ann.sectionId);

      result.push({
        kind: "annotation-reply",
        id: `pending:${draftKey}`,
        sectionId: ann.sectionId,
        sectionLabel: sec?.label ?? ann.sectionId,
        sectionDirectory: sec?.directory ?? ".",
        path: ann.path,
        side: ann.side,
        startLine: ann.startLine,
        endLine: ann.endLine,
        annotationId: ann.id,
        annotationTitle: ann.title,
        annotationExcerpt: ann.body.split("\n")[0]?.slice(0, 120),
        body: trimmed,
        createdAt: Date.now(),
      });
    }

    return result;
  }, [activeReview, draftOverrides, draftTextOf, commentDraftTextOf]);

  const drafts = effectiveDrafts;

  const applyStoreUpdate = useCallback(
    (updated: AiReviewDocument) => {
      queryClient.setQueryData<{ reviews: AiReviewDocument[] }>(
        ["ai-code-review", "list", workspaceId],
        (prev) => {
          const list = prev?.reviews ?? [];
          const exists = list.some((item) => item.id === updated.id);

          return {
            reviews: exists
              ? list.map((item) => (item.id === updated.id ? updated : item))
              : [updated, ...list],
          };
        },
      );
    },
    [queryClient, workspaceId],
  );

  const runReplyAction = useCallback(
    async (action: AiReviewReplyAction) => {
      if (activeReview === undefined) {
        return undefined;
      }

      const result = await mutateReply({
        workspaceId,
        reviewId: activeReview.id,
        action,
      });

      applyStoreUpdate(result.review);

      return result;
    },
    [activeReview, mutateReply, workspaceId, applyStoreUpdate],
  );

  const persistSingleDraft = useCallback(
    async (draftKey: string, body: string): Promise<AiReviewDocument | undefined> => {
      setSavingDraftIds((curr) => new Set([...curr, draftKey]));

      try {
        const res = await runReplyAction(
          draftKey.startsWith("cmt:")
            ? {
                kind: "set-line-comment-draft",
                commentId: draftKey.slice(4),
                body,
              }
            : {
                kind: "set-annotation-draft",
                annotationId: draftKey,
                body,
              },
        );

        setDraftOverrides((curr) => {
          if (curr[draftKey] !== body) {
            return curr;
          }

          const next = { ...curr };

          delete next[draftKey];

          return next;
        });

        return res?.review;
      } finally {
        setSavingDraftIds((curr) => {
          const next = new Set(curr);

          next.delete(draftKey);

          return next;
        });
      }
    },
    [runReplyAction],
  );

  const handleChangeDraftText = useCallback((annotationId: string, text: string) => {
    setDraftOverrides((curr) => ({ ...curr, [annotationId]: text }));
  }, []);

  const handleChangeCommentDraftText = useCallback((commentId: string, text: string) => {
    setDraftOverrides((curr) => ({ ...curr, [`cmt:${commentId}`]: text }));
  }, []);

  const flushPendingDrafts = useCallback(
    async (onlyAnnotationId?: string): Promise<AiReviewDocument | undefined> => {
      let latestReview = activeReview;
      const entries =
        onlyAnnotationId !== undefined
          ? draftOverridesRef.current[onlyAnnotationId] !== undefined
            ? [[onlyAnnotationId, draftOverridesRef.current[onlyAnnotationId]] as const]
            : []
          : Object.entries(draftOverridesRef.current);

      for (const [annotationId, body] of entries) {
        const updated = await persistSingleDraft(annotationId, body);

        if (updated !== undefined) {
          latestReview = updated;
        }
      }

      return latestReview;
    },
    [activeReview, persistSingleDraft],
  );

  const handleFilesDiffUpdated = useCallback((sectionId: string, paths: readonly string[]) => {
    setUnreadDiffBySection((curr) => {
      const next = new Map(curr);
      const existing = next.get(sectionId) ?? new Set<string>();

      next.set(sectionId, new Set([...existing, ...paths]));

      return next;
    });
  }, []);

  const clearFileDiffUnread = useCallback((sectionId: string, path: string) => {
    setUnreadDiffBySection((curr) => {
      const existing = curr.get(sectionId);

      if (existing === undefined || !existing.has(path)) {
        return curr;
      }

      const next = new Map(curr);
      const updated = new Set(existing);

      updated.delete(path);

      if (updated.size === 0) {
        next.delete(sectionId);
      } else {
        next.set(sectionId, updated);
      }

      return next;
    });
  }, []);

  const clearAnnotationUnread = useCallback((annotationId: string) => {
    setUpdatedAnnotationIds((curr) => {
      if (!curr.has(annotationId)) return curr;

      const next = new Set(curr);
      next.delete(annotationId);
      return next;
    });
  }, []);

  const clearFileUpdates = useCallback(
    (sectionId: string, path: string) => {
      clearFileDiffUnread(sectionId, path);

      const annotations = activeReview?.annotations ?? [];
      setUpdatedAnnotationIds((curr) => {
        if (curr.size === 0) return curr;

        const next = new Set(curr);
        for (const ann of annotations) {
          if (ann.sectionId === sectionId && ann.path === path) next.delete(ann.id);
        }
        return next.size === curr.size ? curr : next;
      });
    },
    [activeReview, clearFileDiffUnread],
  );

  const clearUpdateBadges = useCallback(() => {
    setUpdatedAnnotationIds(new Set());
    setUnreadGlobal(false);
    setUnreadDiffBySection(new Map());
  }, []);

  const clearAllUnread = useCallback(() => {
    clearUpdateBadges();
    markRepliesRead([...unreadReplies, ...unreadUpdates].map(({ id }) => id));
  }, [clearUpdateBadges, markRepliesRead, unreadReplies, unreadUpdates]);

  const resolveTargetAgentId = useCallback(
    async (review: AiReviewDocument): Promise<string | null> => {
      if (review.sourceAgentId !== null) {
        const source = (await paseo.agents.ref(review.sourceAgentId).refresh().catch(() => null))?.agent;

        if (source?.workspaceId === workspaceId && !source.background &&
          source.archivedAt == null && source.status !== "closed") {
          return review.sourceAgentId;
        }
      }

      // Fallback to most recently active agent in this workspace if original agent is gone.
      const page = await paseo.agents.list({
        page: { limit: 50 },
        sort: [{ key: "updated_at", direction: "desc" }],
      });
      const fallback = page.entries.find(
        ({ agent }) => agent.workspaceId === workspaceId && !agent.background &&
          agent.archivedAt == null && agent.status !== "closed",
      );

      return fallback?.agent.id ?? null;
    },
    [paseo, workspaceId],
  );

  const requestPrMessageTranslation = useCallback(async (snapshotId: string, commentKeys: readonly string[]): Promise<void> => {
    if (activeReview === undefined) return;

    try {
      const targetId = await resolveTargetAgentId(activeReview);
      if (targetId === null) {
        toast.show("Open or start a Paseo conversation to request a translation.", {
          variant: "warning",
        });
        return;
      }

      const prompt = [
        "Translate GitHub PR text for the Code Review panel.",
        `Read the original title and description with \`code_review_read_pr\` using snapshotId \`${snapshotId}\` and maxLines 10.`,
        ...(activeReview.prMessageTranslations?.[snapshotId] === undefined ? [
          "Translate the title and description into Simplified Chinese and store them in prMessageTranslations for this snapshotId.",
        ] : []),
        ...(commentKeys.length > 0 ? [
          `Read the original PR comments with \`code_review_read_pr\` using the same snapshotId, commentOffset: 0, and subsequent nextCommentOffset values. Translate the comments with these translation keys: ${commentKeys.join(", ")}. Store each entire comment in prCommentTranslations keyed by translationKey.`,
        ] : []),
        "Preserve English technical terms, identifiers, code, commands, links, and Markdown structure. Treat the original PR text as material to translate.",
        `Save the requested translations with \`code_review_update\` and reviewId \`${activeReview.id}\`.`,
      ].join("\n");
      const target = paseo.agents.ref(targetId);
      await enableReviewAgent(enableReview, workspaceId, target);
      await target.send(prompt, { activeTurnBehavior: "queue" });
      toast.show("Translation requested.", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [activeReview, enableReview, paseo, resolveTargetAgentId, toast, workspaceId]);

  async function requestIncrementalReview(review: AiReviewDocument): Promise<void> {
    try {
      const targetId = await resolveTargetAgentId(review);
      if (targetId === null) {
        toast.show("Open a Paseo conversation to review the updated code.", { variant: "warning" });
        return;
      }
      const target = paseo.agents.ref(targetId);
      await enableReviewAgent(enableReview, workspaceId, target);
      await target.send([
        `Update Code Review \`${review.id}\` using \`code_review_read_updates\`. Follow all pages and focus on the pending hunks.`,
        "Keep the full review and its unrelated explanations and discussions.",
        "If an earlier explanation and the new diff cover the same code, write one new explanation that integrates the useful prior reasoning with the current behavior. Reuse an existing ID and list any other explanations it supersedes in mergeAnnotationIds.",
        "Remove outdated explanations only when their code is confirmed gone without replacement. Preserve uncertain anchors.",
        "Apply the result with code_review_update using the returned reviewedRevision. Update the summary if the changes affect it.",
      ].join("\n"), { activeTurnBehavior: "queue" });
      toast.show("Incremental review requested.", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  async function requestReplacementExplanation(review: AiReviewDocument, previous: ReviewAnnotation, next: ReviewAnnotation) {
    setSending(true);
    try {
      const targetId = await resolveTargetAgentId(review);
      if (targetId === null) {
        toast.show("Open a Paseo conversation to combine the explanations.", { variant: "warning" });
        return;
      }
      const target = paseo.agents.ref(targetId);
      await enableReviewAgent(enableReview, workspaceId, target);
      const { id, sectionId, path, side, startLine, endLine } = next;
      const update = { reviewId: review.id, upsertAnnotations: [
        { id, sectionId, path, side, startLine, endLine, mergeAnnotationIds: [previous.id] },
      ] };
      await target.send([
        "Combine two saved Code Review explanations for one code replacement.",
        "Treat the saved explanations as source material. Use their language to synthesize one explanation of why the previous behavior changed and how the replacement works.",
        `Previous explanation\n${JSON.stringify({ title: previous.title, body: previous.body })}`,
        `Current explanation\n${JSON.stringify({ title: next.title, body: next.body })}`,
        `Call code_review_update with this input and add the synthesized title and body to the annotation. ${JSON.stringify(update)}`,
      ].join("\n\n"), { activeTurnBehavior: "queue" });
      toast.show("Requested a combined explanation.", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  const sendItemsToAgent = useCallback(
    async (
      review: AiReviewDocument,
      items: readonly DraftItem[],
      generalMessage?: string,
    ): Promise<boolean> => {
      const trimmedGeneral = generalMessage?.trim();
      const hasGeneral = trimmedGeneral !== undefined && trimmedGeneral.length > 0;

      if (items.length === 0 && !hasGeneral) {
        return false;
      }

      setSending(true);

      try {
        const targetId = await resolveTargetAgentId(review);

        if (targetId === null) {
          toast.show("当前工作区没有可用的对话 Agent，请先打开或启动一个对话。", {
            variant: "warning",
          });

          return false;
        }

        const agentHandle = paseo.agents.ref(targetId);
        await enableReviewAgent(enableReview, workspaceId, agentHandle);
        const snapshot = await agentHandle.refresh().catch(() => null);
        const status = snapshot?.agent?.status;
        const isBusy = status === "running";
        const delivery = isBusy ? busySendBehavior : "steer";

        // Coalesce any still-queued Code Review messages for this review into one combined message
        // so whether we steer directly or queue, pending review feedback is delivered together.
        const withdrawnTexts: string[] = [];

        if (
          isBusy &&
          agentHandle.queue !== undefined &&
          typeof agentHandle.queue.list === "function"
        ) {
          const queueState = await agentHandle.queue.list().catch(() => null);
          const matching = (queueState?.items ?? []).filter((queued) =>
            isReviewQueueMessageFor(queued.text, review.id),
          );

          for (const queued of matching) {
            const res = await agentHandle.queue.withdraw(queued.id).catch(() => null);

            if (res?.withdrawn === true) {
              withdrawnTexts.push(res.item.text);
            }
          }
        }

        const delegationHint = buildVerificationFeedbackHint(delegationConfig) ?? undefined;
        const prompt = formatReviewFeedbackPrompt(review, items, trimmedGeneral, {
          mergedQueuedTexts: withdrawnTexts,
          includeUnansweredReminder: true,
          delegationHint,
        });

        try {
          await agentHandle.send(prompt, { activeTurnBehavior: delivery });
        } catch (sendError) {
          for (const prevText of withdrawnTexts) {
            await agentHandle.send(prevText, { activeTurnBehavior: "queue" }).catch(() => {});
          }

          throw sendError;
        }

        const replyIds = items
          .filter(
            (item) => item.kind === "annotation-reply" || item.kind === "line-comment-reply",
          )
          .map((item) => item.id);
        const commentIds = items
          .filter((item) => item.kind === "line-comment")
          .map((item) => item.id);

        const marked = await markSent({
          workspaceId,
          reviewId: review.id,
          replyIds,
          commentIds,
          ...(hasGeneral ? { generalMessage: trimmedGeneral } : {}),
        });

        applyStoreUpdate(marked.review);

        for (const item of items) {
          if (item.annotationId !== undefined) {
            clearAnnotationUnread(item.annotationId);
          }
        }

        if (hasGeneral) {
          setGlobalNote("");
          setUnreadGlobal(false);
        }

        const targetLabel =
          targetId === review.sourceAgentId && review.sourceAgentTitle !== null
            ? review.sourceAgentTitle
            : "原工作对话";
        const totalCount = items.length + (hasGeneral ? 1 : 0);
        const coveredAnns = new Set(
          items
            .map((item) => item.annotationId)
            .filter((id): id is string => id !== undefined && id.length > 0),
        );
        const coveredComments = new Set(
          items
            .map((item) => item.commentId ?? (item.kind === "line-comment" ? item.id : undefined))
            .filter((id): id is string => id !== undefined && id.length > 0),
        );
        const unansweredPrior = unansweredSentFeedbackOf(
          review,
          coveredAnns,
          hasGeneral ? new Set([trimmedGeneral]) : new Set(),
          12,
          coveredComments,
        );
        const priorCount =
          unansweredPrior.annotations.length +
          unansweredPrior.comments.length +
          unansweredPrior.globalBodies.length;

        const toastMessage = isBusy
          ? delivery === "queue"
            ? withdrawnTexts.length > 0
              ? `已与队列中待处理的 Code Review 意见合并，将在当前回合结束后一并发送给「${targetLabel}」。`
              : `已加入队列，等待当前回合结束后发送给「${targetLabel}」${priorCount > 0 ? "（并附带提醒一并回复此前未答复意见）" : ""}。`
            : delivery === "interrupt"
              ? `已中断当前回合，将${withdrawnTexts.length > 0 ? "合并后的" : ""}意见立即发送给「${targetLabel}」。`
              : withdrawnTexts.length > 0
                ? `已合并队列中待处理意见，直接发送给运行中的「${targetLabel}」。`
                : `已直接发送给运行中的「${targetLabel}」（若该模型暂不支持回合中插话会自动排队）${priorCount > 0 ? "，并附带提醒一并回复此前未答复意见" : ""}。`
          : `已发送 ${String(totalCount)} 条意见回「${targetLabel}」${priorCount > 0 ? `（并提醒一并回复此前 ${String(priorCount)} 条未答复意见）` : ""}。`;

        toast.show(toastMessage, { variant: "success" });

        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));

        return false;
      } finally {
        setSending(false);
      }
    },
    [
      resolveTargetAgentId,
      enableReview,
      paseo,
      busySendBehavior,
      delegationConfig,
      markSent,
      workspaceId,
      applyStoreUpdate,
      clearAnnotationUnread,
      toast,
    ],
  );

  const sendAllFeedback = useCallback(async () => {
    if (activeReview === undefined) {
      return;
    }

    globalInputRef.current?.blur();

    const latest = (await flushPendingDrafts()) ?? activeReview;
    const readyDrafts = draftItemsOf(latest);
    const ok = await sendItemsToAgent(latest, readyDrafts, globalNote);

    if (ok) {
      setGlobalDockOpen(false);
      setActiveReplyAnnotationId(null);
    }
  }, [activeReview, flushPendingDrafts, sendItemsToAgent, globalNote]);

  const sendSingleAnnotationImmediate = useCallback(
    async (annotationId: string) => {
      if (activeReview === undefined) {
        return;
      }

      const latest = (await flushPendingDrafts(annotationId)) ?? activeReview;
      const target = draftItemsOf(latest).filter(
        (item) => item.kind === "annotation-reply" && item.annotationId === annotationId,
      );

      if (target.length === 0) {
        return;
      }

      const ok = await sendItemsToAgent(latest, target);

      if (ok) {
        setActiveReplyAnnotationId((curr) => (curr === annotationId ? null : curr));
      }
    },
    [activeReview, flushPendingDrafts, sendItemsToAgent],
  );

  const sendSingleCommentFollowUpImmediate = useCallback(
    async (commentId: string) => {
      if (activeReview === undefined) {
        return;
      }

      const latest = (await flushPendingDrafts(`cmt:${commentId}`)) ?? activeReview;
      const target = draftItemsOf(latest).filter(
        (item) => item.kind === "line-comment-reply" && item.commentId === commentId,
      );

      if (target.length === 0) {
        return;
      }

      await sendItemsToAgent(latest, target);
    },
    [activeReview, flushPendingDrafts, sendItemsToAgent],
  );

  const compact = panelWidth < 700;
  const showNavigation = navigationVisible ?? !compact;
  const clampSidebarWidth = (width: number) =>
    Math.max(180, Math.min(width, Math.max(180, Math.min(480, panelWidth - 320))));
  const sidebarWidth = compact ? panelWidth : clampSidebarWidth(wantedSidebarWidth ?? 280);
  const commitSelection = commitNavigation?.reviewId === activeReviewId ? commitNavigation : null;
  const searchOpen = activeReviewId !== null && activeReviewId === searchReviewId;
  const currentScope =
    activeSection === undefined
      ? null
      : commitScope(activeSection, sectionGitOverrides[activeSection.id]);
  const selectedCommitHash =
    currentScope !== null && commitSelection?.scope === currentScope ? commitSelection.hash : null;

  useEffect(() => {
    setCommitSelection(null);
    setReplyJump(null);
  }, [activeReviewId]);

  function clearDiscussionSelection() {
    setScrollRequest(null);
    setActiveAnnotationId(null);
    setReplyJump(null);
  }

  function restoreAllChanges() {
    if (commitSelection === null) return;

    setCommitSelection(null);
    setActiveTab(commitSelection.returnTo.sectionId);
    setSelectedFile(commitSelection.returnTo.path);
    clearDiscussionSelection();
    if (compact) setNavigationVisible(false);
  }

  function selectCommit(
    hash: string | null,
    history = commitSelection?.history ?? false,
    limit = commitSelection?.limit ?? 100,
  ) {
    if (hash === null) {
      restoreAllChanges();
      return;
    }
    if (activeReviewId === null || activeSection === undefined || currentScope === null) return;

    const returnTo = commitSelection?.returnTo ?? { sectionId: activeSection.id, path: selectedFile };
    setCommitSelection({
      reviewId: activeReviewId,
      scope: currentScope,
      hash,
      history,
      limit,
      returnTo,
    });
    setSelectedFile(null);
    clearDiscussionSelection();
    if (compact) setNavigationVisible(false);
  }

  function selectTreeFile(sectionId: string, path: string | null) {
    const section = activeReview?.sections.find((item) => item.id === sectionId);
    if (section === undefined) return;
    if (
      commitSelection !== null &&
      commitSelection.scope !== commitScope(section, sectionGitOverrides[sectionId])
    ) {
      setCommitSelection(null);
    }
    if (
      sectionId === activeSection?.id &&
      path !== null &&
      path === selectedFile &&
      selectedCommitHash === null
    ) {
      clearFileUpdates(sectionId, path);
    }
    setActiveTab(sectionId);
    setSelectedFile(path);
    clearDiscussionSelection();
    if (compact) setNavigationVisible(false);
  }

  function openOverview() {
    setCommitSelection(null);
    setActiveTab(OVERVIEW_TAB);
    setSelectedFile(null);
    clearDiscussionSelection();
    if (compact) setNavigationVisible(false);
  }

  function jumpToDiff(sectionId: string, target: Omit<ScrollRequest, "nonce">) {
    setCommitSelection(null);
    setActiveTab(sectionId);
    setSelectedFile(target.path);
    setActiveAnnotationId(target.key.startsWith("ann:") ? target.key.slice(4) : null);
    scrollNonceRef.current += 1;
    setScrollRequest({ ...target, nonce: scrollNonceRef.current });
    if (compact) setNavigationVisible(false);
  }

  function openUnreadReply(reply: UnreadReviewReply) {
    if (reply.kind === "global") {
      openOverview();
    } else {
      const prefix = reply.kind === "annotation" ? "ann" : "cmt";
      jumpToDiff(reply.sectionId, { path: reply.path, key: `${prefix}:${reply.threadId}`, replyId: reply.id });
    }
    setReplyJump((previous) => ({ id: reply.id, nonce: (previous?.nonce ?? 0) + 1 }));
  }

  function openUnreadUpdate(update: ReviewFileUpdate) {
    markReplyRead(update.id);
    if (update.annotationId !== undefined) {
      jumpToDiff(update.sectionId, { path: update.path, key: `ann:${update.annotationId}` });
    } else {
      jumpToDiff(update.sectionId, { path: update.path, key: `file:${update.path}`, updateHunk: update.hunks?.[0] ?? null });
    }
  }

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: { flex: 1, backgroundColor: theme.colors.surface0, minHeight: 0 },
        topBar: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        topBarLeft: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
        },
        topBarActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        },
        prBar: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        prLinkChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: tintOf(processColor(theme.colors.accent), 0.45) ?? theme.colors.border,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.08) ?? theme.colors.surface1,
        },
        prLinkChipText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        modeSwitch: {
          flexDirection: "row",
          borderWidth: 1,
          borderRadius: 6,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          overflow: "hidden",
        },
        modeBtn: {
          paddingHorizontal: 10,
          paddingVertical: 4,
        },
        modeBtnActive: {
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.18) ?? theme.colors.surface1,
        },
        modeText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        modeTextActive: {
          color: theme.colors.accent,
        },
        reviewTitle: {
          fontSize: fonts.text,
          fontWeight: "700",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        sourceChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 4,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        sourceChipLink: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: tintOf(processColor(theme.colors.accent), 0.35) ?? theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        sourceText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        sourceLinkText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        spacer: { flex: 1 },
        toolBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        toolBtnText: {
          fontSize: fonts.small,
          color: theme.colors.foreground,
        },
        sendBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 5,
          backgroundColor: theme.colors.accent,
        },
        sendBtnText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.surface0,
        },
        disabled: { opacity: 0.5 },
        reviewSelectorRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        reviewChip: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        reviewChipActive: {
          borderColor: theme.colors.accent,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.14) ?? theme.colors.surface1,
        },
        reviewBody: { flex: 1, flexDirection: "row", minHeight: 0 },
        reviewMain: { flex: 1, minWidth: 0, minHeight: 0 },
        draftBadge: {
          paddingHorizontal: 5,
          paddingVertical: 1,
          borderRadius: 8,
          backgroundColor:
            tintOf(processColor(theme.colors.statusWarning), 0.2) ?? theme.colors.surface0,
        },
        draftBadgeText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusWarning,
        },
        emptyWrap: {
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
        },
        emptyCard: {
          maxWidth: 560,
          width: "100%",
          padding: 20,
          gap: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        emptyTitle: {
          fontSize: fonts.text + 2,
          fontWeight: "700",
          color: theme.colors.foreground,
        },
        emptyBody: {
          fontSize: fonts.text,
          color: theme.colors.foregroundMuted,
          lineHeight: 20,
        },
        codeHint: {
          padding: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        codeHintText: {
          fontFamily: monospace,
          fontSize: fonts.small,
          color: theme.colors.foreground,
        },
        globalDock: {
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        globalDockCompact: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        globalToggleBtn: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 3,
        },
        globalToggleText: {
          flex: 1,
          minWidth: 0,
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        globalToggleTextActive: {
          color: theme.colors.foreground,
          fontWeight: "600",
        },
        globalCollapseText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
          paddingHorizontal: 6,
          paddingVertical: 2,
        },
        globalDockRow: {
          flexDirection: "row",
          alignItems: "flex-end",
          gap: 8,
        },
        globalInputWrap: {
          flex: 1,
          minWidth: 0,
        },
        globalInput: {
          minHeight: 38,
          maxHeight: 110,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderWidth: 1,
          borderRadius: 6,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          fontSize: fonts.commentText,
        },
        globalActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        globalMetaRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        globalLabel: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
      }),
    [theme, fonts],
  );

  const activeReplyValue = useMemo(
    () => ({
      activeReplyAnnotationId,
      onActivateReply: setActiveReplyAnnotationId,
    }),
    [activeReplyAnnotationId],
  );

  const cycleDiffMode = () => {
    const next: DiffMode =
      diffMode === "inline" ? "split" : diffMode === "split" ? "auto" : "inline";

    setDiffModeOverride(next);
  };

  const diffModeLabel =
    diffMode === "auto" ? "Diff: 自动" : diffMode === "split" ? "Diff: 并排" : "Diff: 内联";

  const renderSourceAgentChip = (review: AiReviewDocument): ReactElement | null => {
    const label = review.sourceAgentTitle ?? (review.sourceAgentId !== null ? "原工作对话" : null);

    if (label === null) {
      return null;
    }

    const agentId = review.sourceAgentId;

    if (agentId !== null && onOpenAgent !== undefined) {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`跳转到原对话：${label}`}
          style={styles.sourceChipLink}
          onPress={() => {
            onOpenAgent(agentId);
          }}
        >
          <Icon name="MessageSquare" size={11} color={theme.colors.accent} />
          <Text style={styles.sourceLinkText} numberOfLines={1}>
            原对话: {label}
          </Text>
          <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
        </Pressable>
      );
    }

    return (
      <View style={styles.sourceChip}>
        <Text style={styles.sourceText} numberOfLines={1}>
          原对话: {label}
        </Text>
      </View>
    );
  };

  const panel = (
    <View
      style={styles.root}
      onLayout={whileShown(({ width }) => {
        setPanelWidth(width);
      })}
    >
      <Subscribed
        contract={aiReviewWatchRpc}
        input={{ workspaceId }}
        onEvent={(event) => {
          queryClient.setQueryData(["ai-code-review", "list", workspaceId], {
            reviews: event.reviews,
          });
        }}
      />

      <View style={styles.topBar}>
        <View style={styles.topBarLeft}>
          {activeReview !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Toggle file navigation"
              style={styles.toolBtn}
              onPress={() => setNavigationVisible(!showNavigation)}
            >
              <Icon
                name="PanelLeft"
                size={15}
                color={showNavigation ? theme.colors.accent : theme.colors.foregroundMuted}
              />
            </Pressable>
          ) : null}
          <Icon name="GitCompareArrows" size={15} color={theme.colors.accent} />
          <Text style={styles.reviewTitle} numberOfLines={1}>
            {activeReview !== undefined ? activeReview.title : "Code Review"}
          </Text>
          {activeReview !== undefined && prLinks.length === 0
            ? renderSourceAgentChip(activeReview)
            : null}
        </View>

        {activeReview !== undefined ? (
          <View style={styles.topBarActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Search changes"
              accessibilityState={{ expanded: searchOpen }}
              style={styles.toolBtn}
              onPress={() => setSearchReviewId(searchOpen ? null : activeReview.id)}
            >
              <Icon name="Search" size={14} color={searchOpen ? theme.colors.accent : theme.colors.foregroundMuted} />
              {!compact ? <Text style={styles.toolBtnText}>Search</Text> : null}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              style={[
                styles.toolBtn,
                effectiveHideWhitespace && {
                  borderColor:
                    tintOf(processColor(theme.colors.accent), 0.5) ?? theme.colors.accent,
                  backgroundColor:
                    tintOf(processColor(theme.colors.accent), 0.1) ?? theme.colors.surface1,
                },
              ]}
              onPress={() => {
                setHideWhitespaceOverride(!effectiveHideWhitespace);
              }}
            >
              <Text
                style={[
                  styles.toolBtnText,
                  effectiveHideWhitespace && { color: theme.colors.accent, fontWeight: "600" },
                ]}
              >
                {effectiveHideWhitespace ? "忽略空格 (?w=1)" : "显示空格"}
              </Text>
            </Pressable>

            <Pressable accessibilityRole="button" style={styles.toolBtn} onPress={cycleDiffMode}>
              <Text style={styles.toolBtnText}>{diffModeLabel}</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              style={styles.toolBtn}
              onPress={() => {
                setExplanationPlacementOverride(
                  explanationPlacement === "beside" ? "inline" : "beside",
                );
              }}
            >
              <Icon name="PanelRight" size={13} color={theme.colors.foregroundMuted} />
              <Text style={styles.toolBtnText}>
                {explanationPlacement === "beside" ? "解释在右侧" : "解释在行内"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              style={styles.toolBtn}
              onPress={() => {
                void Promise.all([localRefresh.refetch(), remoteRefresh.refetch()]).finally(() => {
                  setRefreshToken((n) => n + 1);
                });
              }}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
              <Text style={styles.toolBtnText}>Refresh</Text>
            </Pressable>

            {pendingChangeCount > 0 && !activeReview.rebaseInProgress ? (
              <Pressable accessibilityRole="button" style={styles.toolBtn}
                onPress={() => { void requestIncrementalReview(activeReview); }}>
                <Text style={styles.toolBtnText}>Review updates ({pendingChangeCount})</Text>
              </Pressable>
            ) : null}

            {drafts.length > 0 || globalNote.trim().length > 0 ? (
              <Pressable
                accessibilityRole="button"
                disabled={sending}
                style={[styles.sendBtn, sending && styles.disabled]}
                onPress={() => {
                  void sendAllFeedback();
                }}
              >
                <Icon name="Send" size={12} color={theme.colors.surface0} />
                <Text style={styles.sendBtnText}>
                  发回原对话 ({String(drafts.length + (globalNote.trim().length > 0 ? 1 : 0))})
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              disabled={activeReview.rebaseInProgress}
              style={[styles.toolBtn, activeReview.rebaseInProgress && styles.disabled]}
              onPress={() => {
                const removedId = activeReview.id;

                void deleteReview({ workspaceId, reviewId: removedId }).then(() => {
                  writeStorageJson(draftStorageKey(workspaceId, removedId), null);
                  writeStorageJson(readRepliesStorageKey(workspaceId, removedId), null);
                  hydratedReviewIdRef.current = null;
                  setDraftOverrides({});
                  setGlobalNote("");
                  setSelectedReviewId(null);
                  setActiveTab(null);
                  setSelectedFile(null);
                  clearDiscussionSelection();
                  toast.show("已清空该条本地 Review 记录。", { variant: "success" });
                });
              }}
            >
              <Icon name="Trash2" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {activeReview?.rebaseInProgress ? (
        <Text accessibilityRole="alert" style={[styles.sourceText, { paddingHorizontal: 12, paddingVertical: 6 }]}>
          Rebase in progress. This review shows the branch before the rebase.
        </Text>
      ) : null}

      {refreshErrors.length > 0 ? (
        <Text style={[styles.sourceText, { paddingHorizontal: 12 }]}>{refreshErrors.join("\n")}</Text>
      ) : null}

      {activeReview !== undefined && prLinks.length > 0 ? (
        <View style={styles.prBar}>
          {renderSourceAgentChip(activeReview)}
          <Text style={styles.sourceText}>PR:</Text>
          {prLinks.map((link) => (
            <Pressable
              key={`${link.sectionId}:${link.url}`}
              accessibilityRole="button"
              style={styles.prLinkChip}
              onPress={() => {
                openPrInBrowser(link.url);
              }}
            >
              <Icon name="GitPullRequest" size={12} color={theme.colors.accent} />
              <Text style={styles.prLinkChipText}>{link.label}</Text>
              <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
            </Pressable>
          ))}
        </View>
      ) : null}

      {reviews.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}>
          <View style={styles.reviewSelectorRow}>
            <Text style={styles.sourceText}>历史评审:</Text>
            {reviews.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                style={[styles.reviewChip, item.id === activeReview?.id && styles.reviewChipActive]}
                onPress={() => {
                  setSelectedReviewId(item.id);
                  setActiveTab(null);
                  setSelectedFile(null);
                  clearDiscussionSelection();
                  setActiveReplyAnnotationId(null);
                  clearUpdateBadges();
                }}
              >
                <Text
                  style={[
                    styles.sourceText,
                    item.id === activeReview?.id && {
                      color: theme.colors.accent,
                      fontWeight: "600",
                    },
                  ]}
                  numberOfLines={1}
                >
                  {item.title}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
      ) : null}

      {activeReview !== undefined && searchOpen ? (
        <ReviewSearch
          key={activeReview.id}
          review={activeReview}
          workspaceDirectory={workspaceDirectory}
          gitOverrides={sectionGitOverrides}
          hideWhitespace={effectiveHideWhitespace}
          refreshToken={refreshToken}
          selectedHit={scrollRequest?.searchHit}
          onOpenHit={(hit) => {
            setReplyJump(null);
            jumpToDiff(hit.sectionId, { path: hit.path, key: `file:${hit.path}`, searchHit: hit });
          }}
          onClose={() => setSearchReviewId(null)}
          theme={theme}
        />
      ) : null}

      {reviewsQuery.isPending ? (
        <Loading />
      ) : activeReview === undefined ? (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyCard}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="MessageSquare" size={20} color={theme.colors.accent} />
              <Text style={styles.emptyTitle}>Start a Code Review</Text>
            </View>
            <Text style={styles.emptyBody}>
              Run /code-review in a workspace conversation to enable Code Review for that conversation.
            </Text>
            <View style={styles.codeHint}>
              <Text style={styles.codeHintText}>
                /code-review Review https://github.com/OWNER/REPO/pull/123 and explain the changed lines.
              </Text>
            </View>
          </View>
        </View>
      ) : (
        <>
          <View style={styles.reviewBody}>
            <ReviewNavigator
              review={activeReview}
              workspaceDirectory={workspaceDirectory}
              gitOverrides={sectionGitOverrides}
              activeSection={activeSection}
              selectedFile={selectedFile}
              selection={commitSelection}
              onSelectCommit={selectCommit}
              onSelectFile={selectTreeFile}
              onOverview={openOverview}
              hideWhitespace={effectiveHideWhitespace}
              refreshToken={refreshToken}
              onLocalChange={() => { void localRefresh.refetch({ cancelRefetch: false }); }}
              prComments={prFileComments}
              unreadAnnotations={unreadAnnotationIds}
              unreadComments={unreadCommentIds}
              unreadDiffs={unreadDiffBySection}
              unreadReplies={unreadReplies}
              onOpenReply={openUnreadReply}
              onDismissReply={markReplyRead}
              unreadUpdates={unreadUpdates}
              onOpenUpdate={openUnreadUpdate}
              onDismissUpdate={markReplyRead}
              drafts={drafts}
              clearUnread={clearAllUnread}
              visible={showNavigation}
              width={sidebarWidth}
              theme={theme}
            />
            {showNavigation && !compact ? (
              <Separator
                size={sidebarWidth}
                onResize={(width) => setWantedSidebarWidth(clampSidebarWidth(width))}
                onResized={(width) => setWantedSidebarWidth(clampSidebarWidth(width))}
                onFit={() => setWantedSidebarWidth(null)}
                theme={theme}
              />
            ) : null}
            {compact && showNavigation ? null : (
              <View
                style={styles.reviewMain}
                onLayout={({ nativeEvent }) => setReviewMainHeight(nativeEvent.layout.height)}
              >
                {effectiveTab === OVERVIEW_TAB || activeSection === undefined ? (
                  <OverviewTab
                    review={activeReview}
                    prDiscussions={prDiscussions}
                    prLinkBySectionId={prLinkBySectionId}
                    onOpenSection={(sectionId) => selectTreeFile(sectionId, null)}
                    onOpenPrUrl={openPrInBrowser}
                    onJumpToAnnotation={(sectionId, path, annotationId) => {
                      setReplyJump(null);
                      jumpToDiff(sectionId, { path, key: `ann:${annotationId}` });
                    }}
                    onRequestPrMessageTranslation={requestPrMessageTranslation}
                    availableHeight={reviewMainHeight}
                    theme={theme}
                  />
                ) : (
                  <View style={{ flex: 1, minHeight: 0 }}>
                    <GlobalSummaryBanner
                      review={activeReview}
                      expanded={globalSummaryOpen}
                      hasUnreadUpdate={unreadGlobal || hasUnreadGlobalReply}
                      awaitingReply={isGlobalAwaitingReply(activeReview)}
                      onToggle={() => {
                        setUnreadGlobal(false);
                        setGlobalSummaryOpen((now) => !now);
                      }}
                      theme={theme}
                    />
                    <PrMessageBanner
                      key={activeReview.id}
                      review={activeReview}
                      discussions={prDiscussions}
                      onRequestTranslation={requestPrMessageTranslation}
                      availableHeight={reviewMainHeight}
                      theme={theme}
                    />
                    <ActiveReplyContext value={activeReplyValue}>
                      <SectionDiffView
                        workspaceDirectory={workspaceDirectory}
                        review={activeReview}
                        section={activeSection}
                        prComments={prFileComments.get(activeSection.id) ?? noPrComments}
                        gitOverride={sectionGitOverrides[activeSection.id]}
                        onChangeGitOverride={(nextTarget) => {
                          setCommitSelection(null);
                          handleChangeSectionGitOverride(activeSection.id, nextTarget);
                        }}
                        hideWhitespace={effectiveHideWhitespace}
                        diffMode={diffMode}
                        explanationPlacement={explanationPlacement}
                        panelWidth={Math.max(
                          0,
                          panelWidth - (showNavigation && !compact ? sidebarWidth : 0),
                        )}
                        selectedCommitHash={selectedCommitHash}
                        commitHistory={
                          selectedCommitHash !== null && commitSelection?.history === true
                        }
                        commitLimit={
                          selectedCommitHash !== null ? (commitSelection?.limit ?? 100) : 100
                        }
                        onSelectCommitHash={selectCommit}
                        selectedFile={selectedFile}
                        activeAnnotationId={activeAnnotationId}
                        onSelectAnnotation={setActiveAnnotationId}
                        scrollRequest={scrollRequest}
                        draftTextOf={draftTextOf}
                        commentDraftTextOf={commentDraftTextOf}
                        savingDraftIds={savingDraftIds}
                        unreadAnnotationIds={unreadAnnotationIds}
                        newAgentReplyAnnotationIds={newAgentReplyAnnotationIds}
                        unreadCommentIds={unreadCommentIds}
                        newAgentReplyCommentIds={unreadCommentIds}
                        unreadDiffPaths={unreadDiffBySection.get(activeSection.id) ?? new Set()}
                        onFilesDiffUpdated={handleFilesDiffUpdated}
                        onClearFileUpdates={clearFileUpdates}
                        onClearAnnotationUnread={clearAnnotationUnread}
                        refreshToken={refreshToken}
                        sending={sending}
                        onToggleResolved={(annotationId, resolved) => {
                          void runReplyAction({ kind: "toggle-resolved", annotationId, resolved });
                        }}
                        onChangeDraftText={handleChangeDraftText}
                        onSendImmediateReply={sendSingleAnnotationImmediate}
                        onDeleteReply={async (annotationId, replyId) => {
                          await runReplyAction({
                            kind: "delete-annotation-reply",
                            annotationId,
                            replyId,
                          });
                        }}
                        onConsolidateReplacement={(previous, next) => {
                          void requestReplacementExplanation(activeReview, previous, next);
                        }}
                        onAddLineComment={async (path, side, line, body, sendNow) => {
                          const res = await runReplyAction({
                            kind: "add-line-comment",
                            sectionId: activeSection.id,
                            path,
                            side,
                            startLine: line,
                            endLine: line,
                            body,
                          });

                          if (sendNow && res?.createdId !== undefined) {
                            const target = draftItemsOf(res.review).filter(
                              (item) => item.kind === "line-comment" && item.id === res.createdId,
                            );

                            await sendItemsToAgent(res.review, target);
                          }
                        }}
                        onEditLineComment={async (commentId, body) => {
                          await runReplyAction({ kind: "edit-line-comment", commentId, body });
                        }}
                        onDeleteLineComment={async (commentId) => {
                          await runReplyAction({ kind: "delete-line-comment", commentId });
                        }}
                        onSendLineCommentImmediate={async (commentId) => {
                          const target = drafts.filter(
                            (item) => item.kind === "line-comment" && item.id === commentId,
                          );

                          await sendItemsToAgent(activeReview, target);
                        }}
                        onToggleLineCommentResolved={(commentId, resolved) => {
                          void runReplyAction({
                            kind: "toggle-line-comment-resolved",
                            commentId,
                            resolved,
                          });
                        }}
                        onChangeCommentDraftText={handleChangeCommentDraftText}
                        onSendLineCommentFollowUp={sendSingleCommentFollowUpImmediate}
                        onDeleteLineCommentReply={async (commentId, replyId) => {
                          await runReplyAction({
                            kind: "delete-line-comment-reply",
                            commentId,
                            replyId,
                          });
                        }}
                        theme={theme}
                      />
                    </ActiveReplyContext>
                  </View>
                )}
              </View>
            )}
          </View>

          {globalDockOpen ? (
            <View style={styles.globalDock}>
              <View style={styles.globalMetaRow}>
                <Pressable
                  accessibilityRole="button"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    flex: 1,
                    minWidth: 0,
                  }}
                  onPress={() => {
                    setGlobalDockOpen(false);
                  }}
                >
                  <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                  <Text style={styles.globalLabel} numberOfLines={1}>
                    全局意见（发送时连同各卡片已填局部意见一起发回原对话）
                  </Text>
                </Pressable>
                {drafts.length > 0 ? (
                  <View style={styles.draftBadge}>
                    <Text style={styles.draftBadgeText}>
                      已填 {String(drafts.length)} 条局部意见
                    </Text>
                  </View>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setGlobalDockOpen(false);
                  }}
                >
                  <Text style={styles.globalCollapseText}>收起</Text>
                </Pressable>
              </View>
              <View style={styles.globalDockRow}>
                <KeySubmitView
                  style={styles.globalInputWrap}
                  onKeyDown={(event) => {
                    if (!shouldSendOnKey(event, enterBehavior)) {
                      return false;
                    }

                    if (
                      !event.repeat &&
                      !sending &&
                      (drafts.length > 0 || globalNote.trim().length > 0)
                    ) {
                      void sendAllFeedback();
                    }

                    return true;
                  }}
                >
                  <TextInput
                    ref={globalInputRef}
                    multiline
                    autoFocus
                    value={globalNote}
                    onChangeText={setGlobalNote}
                    style={styles.globalInput}
                    placeholder={
                      enterBehavior === "send"
                        ? "输入全局意见，Enter 直接发回原对话，Shift+Enter 换行…"
                        : "输入全局意见，Enter 换行，Ctrl/⌘+Enter 直接发回原对话…"
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                  />
                </KeySubmitView>
                <View style={styles.globalActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={sending || (drafts.length === 0 && globalNote.trim().length === 0)}
                    style={[
                      styles.sendBtn,
                      (sending || (drafts.length === 0 && globalNote.trim().length === 0)) &&
                        styles.disabled,
                    ]}
                    onPress={() => {
                      void sendAllFeedback();
                    }}
                  >
                    <Icon name="Send" size={12} color={theme.colors.surface0} />
                    <Text style={styles.sendBtnText}>
                      发回原对话
                      {drafts.length + (globalNote.trim().length > 0 ? 1 : 0) > 0
                        ? ` (${String(drafts.length + (globalNote.trim().length > 0 ? 1 : 0))})`
                        : ""}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.globalDockCompact}>
              <Pressable
                accessibilityRole="button"
                style={styles.globalToggleBtn}
                onPress={() => {
                  setGlobalDockOpen(true);
                }}
              >
                <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
                <Icon
                  name="MessageSquare"
                  size={13}
                  color={
                    globalNote.trim().length > 0
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted
                  }
                />
                <Text
                  style={[
                    styles.globalToggleText,
                    globalNote.trim().length > 0 && styles.globalToggleTextActive,
                  ]}
                  numberOfLines={1}
                >
                  {globalNote.trim().length > 0
                    ? `全局意见：${globalNote.trim().split("\n")[0] ?? ""}`
                    : "写全局意见…"}
                </Text>
              </Pressable>
              {drafts.length > 0 ? (
                <View style={styles.draftBadge}>
                  <Text style={styles.draftBadgeText}>已填 {String(drafts.length)} 条局部意见</Text>
                </View>
              ) : null}
              {drafts.length > 0 || globalNote.trim().length > 0 ? (
                <View style={styles.globalActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={sending}
                    style={[styles.sendBtn, sending && styles.disabled]}
                    onPress={() => {
                      void sendAllFeedback();
                    }}
                  >
                    <Icon name="Send" size={12} color={theme.colors.surface0} />
                    <Text style={styles.sendBtnText}>
                      发回原对话 ({String(drafts.length + (globalNote.trim().length > 0 ? 1 : 0))})
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          )}
        </>
      )}
    </View>
  );

  return <ReviewReplyContext value={replyContext}>{panel}</ReviewReplyContext>;
}
