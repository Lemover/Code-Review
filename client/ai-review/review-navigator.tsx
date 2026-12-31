import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState, type ReactElement } from "react";
import { Pressable, StyleSheet, Text, View, processColor } from "react-native";

import {
  aiReviewSectionFilesRpc,
  type AiReviewDocument,
  type PrComment,
  type ReviewFile,
  type ReviewFileUpdate,
  type ReviewSection,
  type SectionGitTarget,
} from "../../shared/ai-review";
import { githubDiffPaletteOf, monospace } from "../diff-styles";
import { FontSizesContext } from "../fonts";
import { tintOf } from "../tints";
import { useWindowFocus } from "../window-events";
import { FileStatusBadge, SectionAutoRefresh } from "./section-diff-view";
import {
  buildGitHubFileTree,
  commitGraphRows,
  commitScope,
  isAnnotationAwaitingReply,
  isLineCommentAwaitingReply,
  navigationPath,
  type CommitGraphRow,
  type DraftItem,
  type FileTreeNode,
  type UnreadReviewReply,
} from "./review-helpers";
import { reviewSectionKey, useSectionCommits } from "./review-queries";

export interface CommitSelection {
  scope: string;
  hash: string;
  history: boolean;
  limit: number;
}

interface NavigationFile extends ReviewFile {
  sectionId: string;
  originalPath: string;
  scope: string;
  scopeDepth: number;
  whitelisted: boolean;
  count: number;
  resolvedCount: number;
  unread: boolean;
  pending: boolean;
  needsReview: boolean;
  rebaseConflict: boolean;
  pendingHunks: number;
  githubComments: number;
}

interface Props {
  review: AiReviewDocument;
  workspaceDirectory: string;
  gitOverrides: Readonly<Record<string, SectionGitTarget>>;
  activeSection: ReviewSection | undefined;
  selectedFile: string | null;
  selection: CommitSelection | null;
  onSelectCommit: (hash: string | null, history?: boolean, limit?: number) => void;
  onSelectFile: (sectionId: string, path: string | null) => void;
  onOverview: () => void;
  hideWhitespace: boolean;
  refreshToken: number;
  onLocalChange: () => void;
  prComments: ReadonlyMap<string, readonly PrComment[]>;
  unreadAnnotations: ReadonlySet<string>;
  unreadComments: ReadonlySet<string>;
  unreadDiffs: ReadonlyMap<string, ReadonlySet<string>>;
  unreadReplies: readonly UnreadReviewReply[];
  onOpenReply: (reply: UnreadReviewReply) => void;
  onDismissReply: (id: string) => void;
  unreadUpdates: readonly ReviewFileUpdate[];
  onOpenUpdate: (update: ReviewFileUpdate) => void;
  onDismissUpdate: (id: string) => void;
  drafts: readonly DraftItem[];
  clearUnread: () => void;
  visible: boolean;
  width: number;
  theme: PluginTheme;
}

export function ReviewNavigator({
  review,
  workspaceDirectory,
  gitOverrides,
  activeSection,
  selectedFile,
  selection,
  onSelectCommit,
  onSelectFile,
  onOverview,
  hideWhitespace,
  refreshToken,
  onLocalChange,
  prComments,
  unreadAnnotations,
  unreadComments,
  unreadDiffs,
  unreadReplies,
  onOpenReply,
  onDismissReply,
  unreadUpdates,
  onOpenUpdate,
  onDismissUpdate,
  drafts,
  clearUnread,
  visible,
  width,
  theme,
}: Props): ReactElement {
  const fonts = useContext(FontSizesContext);
  const palette = githubDiffPaletteOf(theme);
  const queryClient = useQueryClient();
  const readFiles = useRpc(aiReviewSectionFilesRpc);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [commitsOpen, setCommitsOpen] = useState(false);
  const [repliesOpen, setRepliesOpen] = useState(true);
  const [updatesOpen, setUpdatesOpen] = useState(true);
  const [browseHistory, setBrowseHistory] = useState(false);
  const [commitLimit, setCommitLimit] = useState(100);
  const activeOverride = activeSection === undefined ? undefined : gitOverrides[activeSection.id];
  const localHistory = activeSection?.source.kind !== "pull-request" && browseHistory;
  const commitsQuery = useSectionCommits(
    workspaceDirectory,
    activeSection,
    activeOverride,
    hideWhitespace,
    localHistory,
    commitLimit,
  );
  const queries = useQueries({
    queries: review.sections.map((section) => {
      const override = gitOverrides[section.id];
      const commitHash =
        selection?.scope === commitScope(section, override) ? selection.hash : undefined;
      return {
        queryKey: [
          "ai-code-review",
          "section-files",
          workspaceDirectory,
          ...reviewSectionKey(section, override),
          commitHash ?? null,
        ],
        queryFn: () =>
          readFiles({
            workspaceDirectory,
            section,
            ...(override !== undefined ? { gitOverride: override } : {}),
            ...(commitHash !== undefined ? { commitHash } : {}),
          }),
        gcTime: 60_000,
      };
    }),
  });

  const watchTargets = new Map<string, string[]>();
  const files: NavigationFile[] = [];
  let failed = 0;
  for (const [index, section] of review.sections.entries()) {
    const query = queries[index];
    const data = query?.data;
    if (query?.isError === true || data?.error !== undefined) failed += 1;
    if (data?.watchDirectory !== undefined) {
      const sections = watchTargets.get(data.watchDirectory) ?? [];
      sections.push(section.id);
      watchTargets.set(data.watchDirectory, sections);
    }
    const inCommit = selection?.scope === commitScope(section, gitOverrides[section.id]);
    const pendingChanges = inCommit ? [] : (review.pendingChanges ?? []).filter(({ sectionId }) => sectionId === section.id);
    const pendingByPath = new Map(pendingChanges.map((change) => [change.path, change]));
    const conflicts = new Set(inCommit || gitOverrides[section.id] !== undefined ? [] :
      review.rebaseConflicts?.filter(({ sectionId }) => sectionId === section.id).map(({ path }) => path));
    const remote = prComments.get(section.id) ?? [];
    const sectionFiles = new Map((data?.files ?? []).map((file): [string, ReviewFile] => [file.path, file]));
    const sectionAnnotations = review.annotations.filter((ann) => ann.sectionId === section.id &&
      (!ann.archived || ann.replies.length > 0 ||
        drafts.some(({ annotationId }) => annotationId === ann.id)));
    const historical = inCommit ? [] : [
      ...pendingChanges.map(({ path }) => path),
      ...conflicts,
      ...sectionAnnotations.filter((ann) => ann.outdated === true).map(({ path }) => path),
      ...review.lineComments.filter((comment) => comment.sectionId === section.id && comment.outdated === true).map(({ path }) => path),
      ...remote.flatMap(({ path }) => path === undefined ? [] : [path]),
    ];
    const missing = new Set(pendingChanges.filter(({ removed }) => removed).map(({ path }) => path));
    for (const path of historical) {
      if (!sectionFiles.has(path)) sectionFiles.set(path, { path, fileStatus: missing.has(path) ? "deleted" : "modified" });
    }
    const directory = data?.directory ?? workspaceDirectory;
    for (const file of sectionFiles.values()) {
      const anns = sectionAnnotations.filter((ann) => ann.path === file.path);
      const activeAnns = anns.filter(({ archived }) => !archived);
      const comments = review.lineComments.filter(
        (comment) => comment.sectionId === section.id && comment.path === file.path,
      );
      files.push({
        ...file,
        sectionId: section.id,
        originalPath: file.path,
        path: navigationPath(workspaceDirectory, directory, file.treePath ?? file.path),
        scope: commitScope(section, gitOverrides[section.id]),
        scopeDepth: directory.split(/[\\/]/u).length,
        whitelisted: section.files?.includes(file.path) === true,
        count: activeAnns.length + comments.length,
        resolvedCount:
          activeAnns.filter((ann) => ann.resolved).length +
          comments.filter((comment) => comment.resolved === true).length,
        unread:
          unreadDiffs.get(section.id)?.has(file.path) === true ||
          anns.some((ann) => unreadAnnotations.has(ann.id)) ||
          comments.some((comment) => unreadComments.has(comment.id)),
        pending:
          anns.some(isAnnotationAwaitingReply) ||
          comments.some(isLineCommentAwaitingReply) ||
          drafts.some((draft) => draft.sectionId === section.id && draft.path === file.path),
        needsReview: pendingByPath.has(file.path),
        rebaseConflict: conflicts.has(file.path),
        pendingHunks: pendingByPath.get(file.path)?.hunks?.length ?? 0,
        githubComments: remote.filter(({ path }) => path === file.path).length,
      });
    }
  }

  // A commit can touch a nested file also visible through its parent section. Prefer the
  // reviewed/most specific section so the tree contains a single entry for that changed file.
  // Preserve separate entries when both sections actually carry review threads for the file.
  const byPath = new Map<string, NavigationFile[]>();
  for (const file of files) {
    const key = `${file.scope}\0${file.path}`;
    const previous = byPath.get(key) ?? [];
    const withFeedback = previous.filter((item) => item.count > 0 || item.githubComments > 0 || item.needsReview);
    if (file.count > 0 || file.githubComments > 0 || file.needsReview) byPath.set(key, [...withFeedback, file]);
    else if (withFeedback.length === 0) {
      const current = previous[0];
      if (
        current === undefined ||
        (!current.whitelisted && file.whitelisted) ||
        (current.whitelisted === file.whitelisted && current.scopeDepth < file.scopeDepth)
      ) {
        byPath.set(key, [file]);
      }
    }
  }
  const uniqueFiles = [...byPath.values()].flat();

  useEffect(() => {
    setCollapsed(new Set());
    setBrowseHistory(false);
    setCommitLimit(100);
  }, [review.id]);
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: ["ai-code-review", "section-files", workspaceDirectory],
    });
    void queryClient.invalidateQueries({
      queryKey: ["ai-code-review", "section-commits", workspaceDirectory],
    });
  };
  useEffect(refresh, [refreshToken, workspaceDirectory, queryClient]);
  useWindowFocus(onLocalChange);

  const tree = buildGitHubFileTree(uniqueFiles);
  const commits = commitsQuery.data?.commits ?? [];
  const graph = commitGraphRows(commits);
  const graphWidth = Math.min(
    6,
    Math.max(1, ...graph.map((row) => Math.max(row.lane + 1, row.above.length, row.below.length))),
  );
  const totalCommits = commitsQuery.data?.totalCommits;
  const commitsError = commitsQuery.error?.message ?? commitsQuery.data?.error;
  const selected =
    activeSection !== undefined && selection?.scope === commitScope(activeSection, activeOverride)
      ? selection.hash
      : null;
  const hasUnread =
    unreadAnnotations.size + unreadComments.size + unreadDiffs.size + unreadReplies.length + unreadUpdates.length > 0;
  const hasCommits =
    activeSection !== undefined &&
    (activeSection.source.kind !== "patch" ||
      activeSection.git !== undefined ||
      activeOverride !== undefined);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        panel: { minHeight: 0, backgroundColor: theme.colors.surface0 },
        head: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 7,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
        },
        headerText: {
          flex: 1,
          minWidth: 0,
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        row: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 5,
          paddingRight: 8,
        },
        active: {
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.15) ?? theme.colors.surface1,
        },
        name: { flex: 1, minWidth: 0, fontSize: fonts.text, color: theme.colors.foreground },
        folder: {
          flex: 1,
          minWidth: 0,
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        hint: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
          paddingHorizontal: 10,
          paddingVertical: 5,
        },
        badge: { fontSize: fonts.small, color: theme.colors.accent, fontWeight: "600" },
        totalCount: { fontSize: fonts.small, color: theme.colors.foregroundMuted, flexShrink: 0 },
        sha: { fontSize: fonts.small, fontFamily: monospace, color: theme.colors.foregroundMuted },
        commitTree: { maxHeight: 245, borderBottomWidth: 1, borderColor: theme.colors.border },
        allChanges: { paddingLeft: 10, borderBottomWidth: 1, borderColor: theme.colors.border },
        replies: { borderTopWidth: 1, borderColor: theme.colors.border, flexShrink: 1 },
        replyList: { flexGrow: 0, maxHeight: 192 },
        replyRow: {
          flexDirection: "row",
          alignItems: "center",
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
        },
        replyLink: { flex: 1, minWidth: 0, gap: 2, paddingHorizontal: 10, paddingVertical: 6 },
        replyQuestion: { fontSize: fonts.small, fontWeight: "600", color: theme.colors.foreground },
        replyDetail: { fontSize: fonts.small, color: theme.colors.foregroundMuted },
        dismissReply: { padding: 8 },
        dot: { width: 7, height: 7, borderRadius: 4 },
      }),
    [fonts, theme],
  );

  function signals(file: NavigationFile): ReactElement {
    return (
      <>
        {file.rebaseConflict ? <Text accessibilityLabel="Rebase conflict"
          style={[styles.badge, { color: theme.colors.statusWarning }]}>Conflict</Text> : null}
        {file.pendingHunks > 0 ? (
          <Text
            accessibilityLabel={`${file.pendingHunks} ${file.pendingHunks === 1 ? "hunk" : "hunks"} pending review`}
            style={styles.badge}
          >
            {file.pendingHunks} pending
          </Text>
        ) : file.needsReview ? (
          <View accessibilityLabel="Needs another review" style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
        ) : null}
        {file.githubComments > 0 ? <Text accessibilityLabel={`${file.githubComments} GitHub comments`}
          style={styles.totalCount}>GH {file.githubComments}</Text> : null}
        {file.unread ? (
          <View
            accessibilityLabel="Updated"
            style={[styles.dot, { backgroundColor: theme.colors.statusSuccess }]}
          />
        ) : null}
        {file.pending ? (
          <View
            accessibilityLabel="Pending feedback"
            style={[styles.dot, { backgroundColor: theme.colors.statusWarning }]}
          />
        ) : null}
        {file.count > 0 ? (
          <Text
            accessibilityLabel={`${file.resolvedCount} of ${file.count} review items resolved`}
            numberOfLines={1}
            style={styles.totalCount}
          >
            <Text style={styles.badge}>{file.resolvedCount}</Text>/{file.count}
          </Text>
        ) : null}
      </>
    );
  }

  function renderNodes(
    nodes: readonly FileTreeNode<NavigationFile>[],
    depth: number,
  ): ReactElement[] {
    return nodes.flatMap((node) => {
      if (node.kind === "dir") {
        const closed = collapsed.has(node.key);
        const descendants = (children: readonly FileTreeNode<NavigationFile>[]): NavigationFile[] =>
          children.flatMap((child) =>
            child.kind === "file" ? [child.file] : descendants(child.children),
          );
        const hidden = closed ? descendants(node.children) : [];
        return [
          <Pressable
            key={`dir:${node.key}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: !closed }}
            style={[styles.row, { paddingLeft: 8 + depth * 12 }]}
            onPress={() =>
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(node.key)) next.delete(node.key);
                else next.add(node.key);
                return next;
              })
            }
          >
            <Icon
              name={closed ? "ChevronRight" : "ChevronDown"}
              size={12}
              color={theme.colors.foregroundMuted}
            />
            <Icon
              name={closed ? "Folder" : "FolderOpen"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text numberOfLines={1} style={styles.folder}>
              {node.name}
            </Text>
            {hidden.some((file) => file.unread) ? (
              <View
                accessibilityLabel="Updated files"
                style={[styles.dot, { backgroundColor: theme.colors.statusSuccess }]}
              />
            ) : null}
            {hidden.some((file) => file.pending) ? (
              <View
                accessibilityLabel="Pending feedback"
                style={[styles.dot, { backgroundColor: theme.colors.statusWarning }]}
              />
            ) : null}
            {closed ? <Text style={styles.badge}>{node.fileCount}</Text> : null}
          </Pressable>,
          ...(closed ? [] : renderNodes(node.children, depth + 1)),
        ];
      }
      const file = node.file;
      return [
        <Pressable
          key={`${file.sectionId}:${file.originalPath}`}
          accessibilityRole="button"
          accessibilityLabel={file.path}
          accessibilityHint={file.count > 0 ? `${file.resolvedCount} of ${file.count} review items resolved` : undefined}
          style={[
            styles.row,
            { paddingLeft: 12 + depth * 12 },
            activeSection?.id === file.sectionId &&
              selectedFile === file.originalPath &&
              styles.active,
          ]}
          onPress={() => onSelectFile(file.sectionId, file.originalPath)}
        >
          <FileStatusBadge status={file.fileStatus} palette={palette} />
          <Text style={styles.name} numberOfLines={1}>
            {node.name}
          </Text>
          {signals(file)}
        </Pressable>,
      ];
    });
  }

  function graphNode(row: CommitGraphRow): ReactElement {
    const step = 10;
    const position = (lane: number) => Math.min(lane, graphWidth - 1) * step + 4;
    const center = position(row.lane);
    const edgePositions = [center, ...row.parents.map(position)];
    const left = Math.min(...edgePositions);
    const right = Math.max(...edgePositions);
    const stroke = theme.colors.foregroundMuted;
    return (
      <View style={{ width: graphWidth * step, alignSelf: "stretch", flexShrink: 0 }}>
        {row.above
          .slice(0, graphWidth)
          .map((line, index) =>
            line ? (
              <View
                key={`top:${index}`}
                style={{
                  position: "absolute",
                  left: position(index),
                  top: 0,
                  height: "50%",
                  width: 1,
                  backgroundColor: stroke,
                }}
              />
            ) : null,
          )}
        {row.below
          .slice(0, graphWidth)
          .map((line, index) =>
            line ? (
              <View
                key={`bottom:${index}`}
                style={{
                  position: "absolute",
                  left: position(index),
                  top: "50%",
                  bottom: 0,
                  width: 1,
                  backgroundColor: stroke,
                }}
              />
            ) : null,
          )}
        {right > left ? (
          <View
            style={{
              position: "absolute",
              left,
              top: "50%",
              width: right - left + 1,
              height: 1,
              backgroundColor: stroke,
            }}
          />
        ) : null}
        <View
          style={{
            position: "absolute",
            left: center - 3,
            top: "50%",
            marginTop: -3,
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: theme.colors.accent,
          }}
        />
      </View>
    );
  }

  return (
    <>
      {[...watchTargets].map(([directory, sectionIds]) => (
        <SectionAutoRefresh
          key={directory}
          directory={directory}
          checkInitial
          onChanged={() => {
            onLocalChange();
            for (const id of sectionIds) {
              if (gitOverrides[id] !== undefined) {
                void queryClient.invalidateQueries({
                  queryKey: ["ai-code-review", "section-files", workspaceDirectory, id],
                });
              }
              void queryClient.invalidateQueries({
                queryKey: ["ai-code-review", "section-commits", workspaceDirectory, id],
              });
            }
          }}
        />
      ))}
      {visible ? (
        <View style={[styles.panel, { width }]}>
          <Pressable
            accessibilityRole="button"
            style={[styles.head, activeSection === undefined && styles.active]}
            onPress={onOverview}
          >
            <Icon name="MessageSquare" size={13} color={theme.colors.foregroundMuted} />
            <Text style={styles.headerText}>Overview</Text>
          </Pressable>
          {hasCommits ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: commitsOpen }}
                style={styles.head}
                onPress={() => setCommitsOpen((open) => !open)}
              >
                <Icon
                  name={commitsOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Icon name="GitCommitHorizontal" size={14} color={theme.colors.accent} />
                <Text style={styles.headerText}>
                  {localHistory || commitsQuery.data?.historyOnly === true ? "History" : "Commits"}{" "}
                  ({commitsQuery.isPending ? "…" : (totalCommits ?? "—")})
                </Text>
                {selected !== null ? <Text style={styles.sha}>{selected.slice(0, 7)}</Text> : null}
              </Pressable>
              {selected !== null ? (
                <Pressable
                  accessibilityRole="button"
                  style={[styles.row, styles.allChanges]}
                  onPress={() => onSelectCommit(null)}
                >
                  <Icon name="ArrowLeft" size={13} color={theme.colors.accent} />
                  <Text style={styles.badge}>All changes</Text>
                </Pressable>
              ) : null}
              {commitsOpen ? (
                <ScrollView style={styles.commitTree}>
                  {activeSection?.source.kind !== "pull-request" ? (
                    <View style={[styles.row, { paddingLeft: 10 }]}>
                      <Pressable
                        accessibilityRole="button"
                        style={[
                          styles.row,
                          { paddingHorizontal: 5 },
                          !localHistory && styles.active,
                        ]}
                        onPress={() => {
                          setBrowseHistory(false);
                          setCommitLimit(100);
                          onSelectCommit(null);
                        }}
                      >
                        <Text style={styles.badge}>Branch</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        style={[
                          styles.row,
                          { paddingHorizontal: 5 },
                          localHistory && styles.active,
                        ]}
                        onPress={() => {
                          setBrowseHistory(true);
                          setCommitLimit(100);
                          onSelectCommit(null);
                        }}
                      >
                        <Text style={styles.badge}>History</Text>
                      </Pressable>
                    </View>
                  ) : null}
                  {commitsQuery.data?.headRef !== undefined ? (
                    <Text style={styles.hint}>
                      {commitsQuery.data.baseRef ?? ""} → {commitsQuery.data.headRef}
                    </Text>
                  ) : null}
                  {commitsError !== undefined ? (
                    <Text style={styles.hint}>{commitsError}</Text>
                  ) : null}
                  {!commitsQuery.isPending && commitsError === undefined && commits.length === 0 ? (
                    <Text style={styles.hint}>No commits ahead of the comparison base.</Text>
                  ) : null}
                  {totalCommits !== undefined && totalCommits > commits.length ? (
                    <Text style={styles.hint}>
                      Showing {commits.length} of {totalCommits} commits
                    </Text>
                  ) : null}
                  {graph.map((row) => (
                    <Pressable
                      key={row.commit.hash}
                      accessibilityRole="button"
                      accessibilityLabel={`${row.commit.short} ${row.commit.subject}`}
                      style={[
                        styles.row,
                        { paddingLeft: 8, paddingVertical: 0, minHeight: 34 },
                        selected === row.commit.hash && styles.active,
                      ]}
                      onPress={() =>
                        onSelectCommit(
                          selected === row.commit.hash ? null : row.commit.hash,
                          localHistory,
                          commitLimit,
                        )
                      }
                    >
                      {graphNode(row)}
                      <Text style={styles.sha}>{row.commit.short}</Text>
                      <Text style={styles.name} numberOfLines={2}>
                        {row.commit.subject}
                      </Text>
                    </Pressable>
                  ))}
                  {activeSection?.source.kind !== "pull-request" &&
                  totalCommits !== undefined &&
                  commits.length < totalCommits &&
                  commitLimit < 1000 ? (
                    <Pressable
                      accessibilityRole="button"
                      style={[styles.row, { paddingLeft: 10 }]}
                      onPress={() => setCommitLimit((limit) => Math.min(1000, limit + 100))}
                    >
                      <Text style={styles.badge}>Load older commits</Text>
                    </Pressable>
                  ) : null}
                </ScrollView>
              ) : null}
            </>
          ) : null}
          <View style={styles.head}>
            <Text style={styles.headerText}>Changed files ({uniqueFiles.length})</Text>
            {hasUnread ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Mark all updates read"
                onPress={clearUnread}
              >
                <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
              </Pressable>
            ) : null}
          </View>
          {activeSection !== undefined ? (
            <Pressable
              accessibilityRole="button"
              style={[styles.row, { paddingLeft: 8 }, selectedFile === null && styles.active]}
              onPress={() => onSelectFile(activeSection.id, null)}
            >
              <Text style={styles.name} numberOfLines={1}>
                All files in {activeSection.label}
              </Text>
            </Pressable>
          ) : null}
          <ScrollView style={{ flex: 1 }}>
            {queries.some((query) => query.isPending) ? (
              <Text style={styles.hint}>Loading changed files…</Text>
            ) : null}
            {failed > 0 ? (
              <Text style={styles.hint}>
                {failed} section(s) could not be read. Open Overview for details.
              </Text>
            ) : null}
            {uniqueFiles.length === 0 &&
            !queries.some((query) => query.isPending) &&
            failed === 0 ? (
              <Text style={styles.hint}>No changed files in this range.</Text>
            ) : null}
            {renderNodes(tree, 0)}
          </ScrollView>
          {unreadUpdates.length > 0 ? (
            <View style={styles.replies}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: updatesOpen }}
                style={styles.head}
                onPress={() => setUpdatesOpen((open) => !open)}
              >
                <Icon name={updatesOpen ? "ChevronDown" : "ChevronRight"} size={12} color={theme.colors.foregroundMuted} />
                <Icon name="GitCompare" size={13} color={theme.colors.accent} />
                <Text style={styles.headerText}>Unread updates ({unreadUpdates.length})</Text>
              </Pressable>
              {updatesOpen ? (
                <ScrollView style={styles.replyList}>
                  {unreadUpdates.map((update) => {
                    const count = update.hunks?.length ?? 0;
                    const detail = update.annotationId !== undefined ? "Review updated"
                      : update.removed ? "Removed from the diff"
                        : count === 0 ? "File updated" : `${count} changed ${count === 1 ? "hunk" : "hunks"}`;
                    return (
                      <View key={update.id} style={styles.replyRow}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Open update for ${update.path}`}
                          style={styles.replyLink}
                          onPress={() => onOpenUpdate(update)}
                        >
                          <Text style={styles.replyQuestion} numberOfLines={1}>{update.path}</Text>
                          <Text style={styles.replyDetail} numberOfLines={1}>{detail}</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Dismiss update for ${update.path}`}
                          style={styles.dismissReply}
                          onPress={() => onDismissUpdate(update.id)}
                        >
                          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>
          ) : null}
          {unreadReplies.length > 0 ? (
            <View style={styles.replies}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: repliesOpen }}
                style={styles.head}
                onPress={() => setRepliesOpen((open) => !open)}
              >
                <Icon
                  name={repliesOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Icon name="MessageSquare" size={13} color={theme.colors.accent} />
                <Text style={styles.headerText}>Unread replies ({unreadReplies.length})</Text>
              </Pressable>
              {repliesOpen ? (
                <ScrollView style={styles.replyList}>
                  {unreadReplies.map((reply) => {
                    const location =
                      reply.kind === "global"
                        ? "Global discussion"
                        : `${reply.path.split("/").at(-1)} · ${reply.lines}`;
                    return (
                      <View key={reply.id} style={styles.replyRow}>
                        <Pressable
                          accessibilityRole="button"
                          style={styles.replyLink}
                          onPress={() => onOpenReply(reply)}
                        >
                          <Text style={styles.replyQuestion} numberOfLines={1}>
                            {reply.question || reply.answer}
                          </Text>
                          {reply.question ? (
                            <Text style={styles.replyDetail} numberOfLines={1}>
                              {reply.answer}
                            </Text>
                          ) : null}
                          <Text style={styles.replyDetail} numberOfLines={1}>
                            {location}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Dismiss reply in ${location}`}
                          style={styles.dismissReply}
                          onPress={() => onDismissReply(reply.id)}
                        >
                          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </>
  );
}
