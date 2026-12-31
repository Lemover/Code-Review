import type { PluginTheme, RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  processColor,
  type ScrollView as NativeScrollView,
} from "react-native";

import {
  aiReviewSectionDiffRpc,
  type AiReviewDocument,
  type FileStatus,
  type LineComment,
  type PrComment,
  type PrCommentTranslations,
  type ReviewAnnotation,
  type ReviewHunkLocation,
  type ReviewLineRange,
  type ReviewSearchHit,
  type ReviewSection,
  type SectionFileDiff,
  type SectionGitTarget,
} from "../../shared/ai-review";
import { watchRpc } from "../../shared/changes";
import type { diffRpc } from "../../shared/diff";
import type { TextRange } from "../changed-text";
import { pairingOf } from "../changed-words";
import { DiffLine } from "../diff-line";
import {
  githubDiffPaletteOf,
  monospace,
  useStyles,
  type GitHubDiffPalette,
} from "../diff-styles";
import type { FoundRange } from "../find";
import { FontSizesContext } from "../fonts";
import { createUniqueKeyId } from "../keyboard";
import { contextGaps, lineKey, numberLines } from "../lines";
import type { NumberedLine } from "../lines";
import { rowKey, rowsOf, sides } from "../side-by-side";
import { Subscribed } from "../subscribed";
import { tintOf } from "../tints";
import {
  scrollElementToTopInContainer,
  scrollToTop,
  stopScrollAnchoring,
  useFileViewed,
} from "../web";
import { useWindowFocus } from "../window-events";
import {
  AnnotationCard,
  InlineLineCommentComposer,
  LineCommentCard,
  ScrollContainerIdContext,
  ScrollContainerNodeContext,
} from "./annotation-card";
import { FileContextButton, FileContextGap, FullFileView, type FileLinesSource } from "./file-context";
import { noPrComments, PrCommentList } from "./pr-comments";
import {
  compareGitHubDiffPath,
  diffstatBlocksOf,
  formatBranchRangeLabel,
  hunkSpansOf,
  inferFileStatus,
  isAnnotationAwaitingReply,
  isLineCommentAwaitingReply,
  isLineInAnnotation,
  lineAnchorKey,
  matchAnnotationsToHunks,
  parseManualGitTargetInput,
  replacementAnnotationLayout,
  sourceBadgeLabel,
  sectionSourceCacheKey,
} from "./review-helpers";

import { useSectionCommits } from "./review-queries";

type Diff = RpcOutput<typeof diffRpc>;
type Hunk = Diff["hunks"][number];
type ConsolidateReplacement = (previous: ReviewAnnotation, next: ReviewAnnotation) => void;

const noRanges: readonly TextRange[] = [];
const noFound: readonly FoundRange[] = [];

export type DiffMode = "auto" | "split" | "inline";
export type ExplanationPlacement = "beside" | "inline";

interface CommentDraftAnchor {
  path: string;
  hunkIndex: number;
  side: "new" | "old";
  line: number;
}

export interface ScrollRequest {
  key: string;
  path: string;
  nonce: number;
  replyId?: string | undefined;
  updateHunk?: ReviewHunkLocation | null | undefined;
  searchHit?: ReviewSearchHit | undefined;
}

function diffAnchor(path: string, hunkIndex?: number): string {
  return `diff:${JSON.stringify([path, hunkIndex])}`;
}

function searchAnchor(hit: ReviewSearchHit): string {
  return `search:${JSON.stringify([hit.sectionId, hit.path, hit.side, hit.line])}`;
}

interface SearchLineSelection {
  hit: ReviewSearchHit;
  nonce: number;
  onLayout: (row: View | null, nonce: number) => void;
}

export interface SectionDiffViewProps {
  workspaceDirectory: string;
  review: AiReviewDocument;
  section: ReviewSection;
  prComments: readonly PrComment[];
  gitOverride?: SectionGitTarget | undefined;
  onChangeGitOverride: (next: SectionGitTarget | null) => void;
  hideWhitespace: boolean;
  diffMode: DiffMode;
  explanationPlacement: ExplanationPlacement;
  panelWidth: number;
  selectedCommitHash: string | null;
  commitHistory: boolean;
  commitLimit: number;
  onSelectCommitHash: (hash: string | null) => void;
  selectedFile: string | null;
  activeAnnotationId: string | null;
  onSelectAnnotation: (annotationId: string | null) => void;
  scrollRequest: ScrollRequest | null;
  draftTextOf: (annotationId: string) => string;
  commentDraftTextOf: (commentId: string) => string;
  savingDraftIds: ReadonlySet<string>;
  unreadAnnotationIds: ReadonlySet<string>;
  newAgentReplyAnnotationIds: ReadonlySet<string>;
  unreadCommentIds: ReadonlySet<string>;
  newAgentReplyCommentIds: ReadonlySet<string>;
  unreadDiffPaths: ReadonlySet<string>;
  onFilesDiffUpdated: (sectionId: string, paths: readonly string[]) => void;
  onClearFileUpdates: (sectionId: string, path: string) => void;
  onClearAnnotationUnread: (annotationId: string) => void;
  refreshToken: number;
  sending: boolean;
  onToggleResolved: (annotationId: string, resolved: boolean) => void;
  onChangeDraftText: (annotationId: string, text: string) => void;
  onSendImmediateReply: (annotationId: string) => Promise<void>;
  onDeleteReply: (annotationId: string, replyId: string) => Promise<void>;
  onConsolidateReplacement?: ConsolidateReplacement | undefined;
  onAddLineComment: (
    path: string,
    side: "new" | "old",
    line: number,
    body: string,
    sendNow: boolean,
  ) => Promise<void>;
  onEditLineComment: (commentId: string, body: string) => Promise<void>;
  onDeleteLineComment: (commentId: string) => Promise<void>;
  onSendLineCommentImmediate: (commentId: string) => Promise<void>;
  onToggleLineCommentResolved: (commentId: string, resolved: boolean) => void;
  onChangeCommentDraftText: (commentId: string, text: string) => void;
  onSendLineCommentFollowUp: (commentId: string) => Promise<void>;
  onDeleteLineCommentReply: (commentId: string, replyId: string) => Promise<void>;
  theme: PluginTheme;
}

function lineNumberOnSide(line: NumberedLine, side: "new" | "old"): number | undefined {
  return side === "old" ? line.oldNumber : line.newNumber;
}

function defaultSideAndLine(
  line: NumberedLine,
): { side: "new" | "old"; number: number } | undefined {
  if (line.newNumber !== undefined) {
    return { side: "new", number: line.newNumber };
  }

  if (line.oldNumber !== undefined) {
    return { side: "old", number: line.oldNumber };
  }

  return undefined;
}

export function FileStatusBadge({
  status,
  palette,
}: {
  status: FileStatus;
  palette: GitHubDiffPalette;
}): ReactElement {
  const label =
    status === "added"
      ? "新增文件"
      : status === "deleted"
        ? "删除文件"
        : status === "renamed"
          ? "重命名文件"
          : "修改文件";
  const color =
    status === "added"
      ? palette.addedText
      : status === "deleted"
        ? palette.removedText
        : status === "renamed"
          ? palette.renamedText
          : palette.modifiedText;

  return (
    <View
      accessibilityLabel={label}
      style={{
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: color,
        flexShrink: 0,
      }}
    />
  );
}

function DiffstatBar({
  added,
  removed,
  palette,
}: {
  added: number;
  removed: number;
  palette: GitHubDiffPalette;
}): ReactElement {
  const blocks = diffstatBlocksOf(added, removed, 5);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
      {blocks.map((block, idx) => (
        <View
          key={idx}
          style={{
            width: 7,
            height: 7,
            borderRadius: 1.5,
            backgroundColor:
              block === "added"
                ? palette.addedText
                : block === "removed"
                  ? palette.removedText
                  : palette.neutralBlock,
          }}
        />
      ))}
    </View>
  );
}

function HunkBlock({
  path,
  hunk,
  hunkIndex,
  searchLine,
  conflictRanges,
  sideBySide,
  showBeside,
  rightRailWidth,
  hunkAnnotations,
  hunkComments,
  byLine,
  activeAnnotationId,
  onSelectAnnotation,
  draftTextOf,
  commentDraftTextOf,
  savingDraftIds,
  unreadAnnotationIds,
  newAgentReplyAnnotationIds,
  unreadCommentIds,
  newAgentReplyCommentIds,
  onClearAnnotationUnread,
  commenting,
  onStartComment,
  onCancelComment,
  sending,
  onToggleResolved,
  onChangeDraftText,
  onSendImmediateReply,
  onDeleteReply,
  onConsolidateReplacement,
  onAddLineComment,
  onEditLineComment,
  onDeleteLineComment,
  onSendLineCommentImmediate,
  onToggleLineCommentResolved,
  onChangeCommentDraftText,
  onSendLineCommentFollowUp,
  onDeleteLineCommentReply,
  theme,
}: {
  path: string;
  hunk: Hunk;
  hunkIndex: number;
  searchLine?: SearchLineSelection | undefined;
  conflictRanges?: readonly ReviewLineRange[] | undefined;
  sideBySide: boolean;
  showBeside: boolean;
  rightRailWidth: number;
  hunkAnnotations: readonly ReviewAnnotation[];
  hunkComments: readonly LineComment[];
  byLine: ReadonlyMap<
    string,
    { annotations: ReviewAnnotation[]; lineComments: LineComment[] }
  >;
  activeAnnotationId: string | null;
  onSelectAnnotation: (id: string | null) => void;
  draftTextOf: (annotationId: string) => string;
  commentDraftTextOf: (commentId: string) => string;
  savingDraftIds: ReadonlySet<string>;
  unreadAnnotationIds: ReadonlySet<string>;
  newAgentReplyAnnotationIds: ReadonlySet<string>;
  unreadCommentIds: ReadonlySet<string>;
  newAgentReplyCommentIds: ReadonlySet<string>;
  onClearAnnotationUnread: (annotationId: string) => void;
  commenting: CommentDraftAnchor | null;
  onStartComment: (anchor: CommentDraftAnchor) => void;
  onCancelComment: () => void;
  sending: boolean;
  onToggleResolved: (annotationId: string, resolved: boolean) => void;
  onChangeDraftText: (annotationId: string, text: string) => void;
  onSendImmediateReply: (annotationId: string) => Promise<void>;
  onDeleteReply: (annotationId: string, replyId: string) => Promise<void>;
  onConsolidateReplacement?: ConsolidateReplacement | undefined;
  onAddLineComment: (
    path: string,
    side: "new" | "old",
    line: number,
    body: string,
    sendNow: boolean,
  ) => Promise<void>;
  onEditLineComment: (commentId: string, body: string) => Promise<void>;
  onDeleteLineComment: (commentId: string) => Promise<void>;
  onSendLineCommentImmediate: (commentId: string) => Promise<void>;
  onToggleLineCommentResolved: (commentId: string, resolved: boolean) => void;
  onChangeCommentDraftText: (commentId: string, text: string) => void;
  onSendLineCommentFollowUp: (commentId: string) => Promise<void>;
  onDeleteLineCommentReply: (commentId: string, replyId: string) => Promise<void>;
  theme: PluginTheme;
}): ReactElement {
  const diffStyles = useStyles(theme);
  const gh = useMemo(() => githubDiffPaletteOf(theme), [theme]);
  const fonts = useContext(FontSizesContext);
  const scrollContainerId = useContext(ScrollContainerIdContext);
  const searchRow = useRef<View>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const lines = useMemo(() => numberLines(hunk), [hunk]);
  const pairing = useMemo(() => pairingOf(lines), [lines]);
  const rows = useMemo(
    () => (sideBySide ? rowsOf(lines, pairing.partners) : undefined),
    [sideBySide, lines, pairing.partners],
  );
  const { annotationsByRow, previousById } = useMemo(
    () => replacementAnnotationLayout(lines, rows, hunkAnnotations, byLine),
    [lines, rows, hunkAnnotations, byLine],
  );
  const commentIds = useMemo(() => new Set(hunkComments.map(({ id }) => id)), [hunkComments]);

  const oldCount = useMemo(() => lines.filter((l) => l.kind !== "added").length, [lines]);
  const newCount = useMemo(() => lines.filter((l) => l.kind !== "removed").length, [lines]);
  const activeAnn = useMemo(
    () => hunkAnnotations.find((ann) => ann.id === activeAnnotationId),
    [hunkAnnotations, activeAnnotationId],
  );
  const hit = searchLine?.hit;
  const found: readonly FoundRange[] = hit === undefined ? noFound : [
    { start: hit.column, end: hit.column + hit.match.length, current: true },
  ];

  function isSearchLine(line: NumberedLine | undefined, side?: "old" | "new") {
    return hit !== undefined && line !== undefined &&
      (side === undefined || side === hit.side) && lineNumberOnSide(line, hit.side) === hit.line;
  }

  function searchRowProps(current: boolean) {
    if (!current || searchLine === undefined || scrollContainerId === null) return undefined;
    return {
      nativeID: `${scrollContainerId}__${searchAnchor(searchLine.hit)}`,
      ref: searchRow,
      onLayout: Platform.OS === "web" ? undefined : () => searchLine.onLayout(searchRow.current, searchLine.nonce),
    };
  }

  const styles = useMemo(
    () =>
      StyleSheet.create({
        wrap: {
          borderTopWidth: 1,
          borderColor: theme.colors.border,
        },
        hunkHeader: {
          paddingHorizontal: 12,
          paddingVertical: 4,
          backgroundColor: gh.hunkBg,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
        },
        hunkHeaderText: {
          fontFamily: monospace,
          fontSize: fonts.small,
          color: gh.hunkText,
        },
        pairedBody: {
          flexDirection: "row",
          alignItems: "stretch",
        },
        codeColumn: {
          flex: 1,
          minWidth: 0,
        },
        railColumn: {
          width: rightRailWidth,
          borderLeftWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          padding: 10,
          gap: 10,
        },
        railEmptyText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
          fontStyle: "italic",
        },
        annotatedRow: {
          borderLeftWidth: 2,
          borderLeftColor: tintOf(processColor(theme.colors.accent), 0.55) ?? theme.colors.accent,
        },
        activeAnnotatedRow: {
          borderLeftWidth: 3,
          borderLeftColor: theme.colors.accent,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.08) ?? "transparent",
        },
        inlineCardsWrap: {
          paddingHorizontal: 16,
          paddingVertical: 8,
          gap: 8,
          backgroundColor: theme.colors.surface0,
          borderTopWidth: 1,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
        },
        replacementCard: {
          borderWidth: 1,
          borderLeftWidth: 3,
          borderColor: theme.colors.border,
          borderLeftColor: theme.colors.accent,
          borderRadius: 8,
          overflow: "hidden",
        },
        combineButton: {
          alignSelf: "flex-start",
          paddingHorizontal: 10,
          paddingVertical: 6,
        },
        combineLabel: { fontSize: fonts.small, fontWeight: "600", color: theme.colors.accent },
        composerPad: {
          paddingHorizontal: 14,
          paddingVertical: 6,
          backgroundColor: theme.colors.surface0,
        },
      }),
    [theme, gh, fonts, rightRailWidth],
  );

  function lineHighlightStyle(line: NumberedLine, preferredSide?: "new" | "old") {
    const checkSide = (side: "new" | "old") => {
      const num = lineNumberOnSide(line, side);

      if (num === undefined) {
        return { covered: false, active: false };
      }

      const active = activeAnn !== undefined && isLineInAnnotation(activeAnn, side, num);
      const covered = hunkAnnotations.some((ann) => isLineInAnnotation(ann, side, num));

      return { covered, active };
    };

    const result =
      preferredSide !== undefined
        ? checkSide(preferredSide)
        : (() => {
            const n = checkSide("new");
            const o = checkSide("old");

            return { covered: n.covered || o.covered, active: n.active || o.active };
          })();

    if (result.active) {
      return styles.activeAnnotatedRow;
    }

    if (result.covered) {
      return styles.annotatedRow;
    }

    return undefined;
  }

  const conflictColor = tintOf(processColor(theme.colors.statusWarning), 0.2);
  function isConflictLine(line: NumberedLine, side?: ReviewLineRange["side"]): boolean {
    return conflictRanges?.some((range) => {
      if (side !== undefined && side !== range.side) return false;
      const number = lineNumberOnSide(line, range.side);
      return number !== undefined && number >= range.startLine && number <= range.endLine;
    }) === true;
  }

  function renderAnnotation(ann: ReviewAnnotation, embedded = false): ReactElement {
    return (
      <AnnotationCard
        key={ann.id}
        annotation={ann}
        embedded={embedded}
        highlighted={ann.id === activeAnnotationId}
        hasUnreadUpdate={unreadAnnotationIds.has(ann.id)}
        hasNewAgentReply={newAgentReplyAnnotationIds.has(ann.id)}
        awaitingReply={isAnnotationAwaitingReply(ann)}
        draftText={draftTextOf(ann.id)}
        savingDraft={savingDraftIds.has(ann.id)}
        sending={sending}
        onSelect={() => {
          onClearAnnotationUnread(ann.id);
          onSelectAnnotation(ann.id);
        }}
        onMarkRead={() => {
          onClearAnnotationUnread(ann.id);
        }}
        onToggleResolved={(resolved) => {
          onClearAnnotationUnread(ann.id);
          onToggleResolved(ann.id, resolved);
        }}
        onChangeDraftText={(text) => {
          onChangeDraftText(ann.id, text);
        }}
        onSendImmediateReply={() => onSendImmediateReply(ann.id)}
        onDeleteReply={(replyId) => onDeleteReply(ann.id, replyId)}
        theme={theme}
      />
    );
  }

  function renderAnnotationCards(
    annotations: readonly ReviewAnnotation[],
    comments: readonly LineComment[],
  ): ReactElement[] {
    const groupedPrevious = new Set(annotations.flatMap(({ id }) => {
      const previous = previousById.get(id);
      return previous !== undefined ? [previous.id] : [];
    }));
    return [
      ...annotations.flatMap((ann) => {
        if (groupedPrevious.has(ann.id)) return [];
        const previous = previousById.get(ann.id);
        if (previous === undefined) return [renderAnnotation(ann)];
        return [(
          <View key={ann.id} style={styles.replacementCard}>
            {renderAnnotation(previous, true)}
            {renderAnnotation(ann, true)}
            {onConsolidateReplacement === undefined ? null : (
              <Pressable accessibilityRole="button" disabled={sending} style={styles.combineButton}
                onPress={() => onConsolidateReplacement(previous, ann)}>
                <Text style={styles.combineLabel}>Combine explanations</Text>
              </Pressable>
            )}
          </View>
        )];
      }),
      ...comments.map((cmt) => (
        <LineCommentCard
          key={cmt.id}
          comment={cmt}
          hasUnreadUpdate={unreadCommentIds.has(cmt.id)}
          hasNewAgentReply={newAgentReplyCommentIds.has(cmt.id)}
          awaitingReply={isLineCommentAwaitingReply(cmt)}
          draftText={commentDraftTextOf(cmt.id)}
          savingDraft={savingDraftIds.has(`cmt:${cmt.id}`)}
          sending={sending}
          onToggleResolved={(resolved) => {
            onToggleLineCommentResolved(cmt.id, resolved);
          }}
          onChangeDraftText={(text) => {
            onChangeCommentDraftText(cmt.id, text);
          }}
          onSendFollowUpReply={() => onSendLineCommentFollowUp(cmt.id)}
          onDeleteReply={(replyId) => onDeleteLineCommentReply(cmt.id, replyId)}
          onEdit={(body) => onEditLineComment(cmt.id, body)}
          onDelete={() => onDeleteLineComment(cmt.id)}
          onSendImmediate={() => onSendLineCommentImmediate(cmt.id)}
          theme={theme}
        />
      )),
    ];
  }

  function renderInlineCards(row: number, key: string, oldNumber?: number, newNumber?: number): ReactElement | null {
    if (showBeside) return null;
    const annotations = annotationsByRow.get(row) ?? [];
    const comments = new Map<string, LineComment>();
    for (const [side, number] of [["new", newNumber], ["old", oldNumber]] as const) {
      if (number === undefined) continue;
      for (const comment of byLine.get(lineAnchorKey(side, number))?.lineComments ?? []) {
        if (commentIds.has(comment.id)) comments.set(comment.id, comment);
      }
    }
    return annotations.length === 0 && comments.size === 0 ? null : (
      <View key={`${key}:cards`} style={styles.inlineCardsWrap}>
        {renderAnnotationCards(annotations, [...comments.values()])}
      </View>
    );
  }

  function renderComposerIfAt(side: "new" | "old", lineNumber: number | undefined): ReactElement | null {
    if (
      commenting === null ||
      lineNumber === undefined ||
      commenting.path !== path ||
      commenting.hunkIndex !== hunkIndex ||
      commenting.side !== side ||
      commenting.line !== lineNumber
    ) {
      return null;
    }

    return (
      <View style={styles.composerPad}>
        <InlineLineCommentComposer
          path={path}
          side={side}
          line={lineNumber}
          sending={sending}
          onSaveDraft={async (body) => {
            await onAddLineComment(path, side, lineNumber, body, false);
            onCancelComment();
          }}
          onSendImmediate={async (body) => {
            await onAddLineComment(path, side, lineNumber, body, true);
            onCancelComment();
          }}
          onCancel={onCancelComment}
          theme={theme}
        />
      </View>
    );
  }

  const codeElements =
    rows !== undefined
      ? rows.flatMap((row, index) => {
          const rKey = rowKey(row);
          const oldLine = row.old?.line;
          const newLine = row.new?.line;
          const composerNode =
            renderComposerIfAt("new", newLine?.newNumber) ??
            renderComposerIfAt("old", oldLine?.oldNumber);
          const isMatchingRow = isSearchLine(oldLine, "old") || isSearchLine(newLine, "new");

          return [
            <View key={isMatchingRow ? `${rKey}:${searchLine?.nonce}` : rKey} style={diffStyles.line} {...searchRowProps(isMatchingRow)}>
              {sides.map((side) => {
                const shown = row[side];
                const num = shown === undefined ? undefined : lineNumberOnSide(shown.line, side);
                const cellHoverKey = `${rKey}:${side}`;
                const canComment = num !== undefined;

                return (
                  <View
                    key={side}
                    style={[
                      diffStyles.half,
                      diffStyles[side],
                      shown !== undefined ? lineHighlightStyle(shown.line, side) : undefined,
                    ]}
                  >
                    {shown === undefined ? (
                      <View style={diffStyles.filler} />
                    ) : (
                      <DiffLine
                        id={`air:${path}:${String(hunkIndex)}:${side}:${String(shown.index)}`}
                        line={shown.line}
                        selected={false}
                        side={side}
                        selectable
                        changes={pairing.changes[shown.index] ?? noRanges}
                        found={isSearchLine(shown.line, side) ? found : noFound}
                        pointer={{
                          onPointerEnter: () => {
                            setHoveredKey(cellHoverKey);
                          },
                          onPointerLeave: () => {
                            setHoveredKey((curr) => (curr === cellHoverKey ? null : curr));
                          },
                        }}
                        onComment={
                          canComment && hoveredKey === cellHoverKey
                            ? () => {
                                onStartComment({ path, hunkIndex, side, line: num });
                              }
                            : undefined
                        }
                        styles={diffStyles}
                        githubStyle
                        backgroundColor={isConflictLine(shown.line, side) ? conflictColor : undefined}
                      />
                    )}
                  </View>
                );
              })}
            </View>,
            ...(composerNode !== null ? [<View key={`${rKey}:cmp`}>{composerNode}</View>] : []),
            renderInlineCards(index, rKey, oldLine?.oldNumber, newLine?.newNumber),
          ];
        })
      : lines.flatMap((line, idx) => {
          const lKey = lineKey(line);
          const anchor = defaultSideAndLine(line);
          const cellHoverKey = `${lKey}:inline`;
          const composerNode =
            renderComposerIfAt("new", line.newNumber) ?? renderComposerIfAt("old", line.oldNumber);
          const isMatchingRow = isSearchLine(line);

          return [
            <View key={isMatchingRow ? `${lKey}:${searchLine?.nonce}` : lKey}
              style={lineHighlightStyle(line)} {...searchRowProps(isMatchingRow)}>
              <DiffLine
                id={`air:${path}:${String(hunkIndex)}:i:${String(idx)}`}
                line={line}
                selected={false}
                side={undefined}
                selectable
                changes={pairing.changes[idx] ?? noRanges}
                found={isMatchingRow ? found : noFound}
                pointer={{
                  onPointerEnter: () => {
                    setHoveredKey(cellHoverKey);
                  },
                  onPointerLeave: () => {
                    setHoveredKey((curr) => (curr === cellHoverKey ? null : curr));
                  },
                }}
                onComment={
                  anchor !== undefined && hoveredKey === cellHoverKey
                    ? () => {
                        onStartComment({
                          path,
                          hunkIndex,
                          side: anchor.side,
                          line: anchor.number,
                        });
                      }
                    : undefined
                }
                styles={diffStyles}
                githubStyle
                backgroundColor={isConflictLine(line) ? conflictColor : undefined}
              />
            </View>,
            ...(composerNode !== null ? [<View key={`${lKey}:cmp`}>{composerNode}</View>] : []),
            renderInlineCards(idx, lKey, line.oldNumber, line.newNumber),
          ];
        });

  const hasRightItems = hunkAnnotations.length > 0 || hunkComments.length > 0;
  const hasConflict = lines.some((line) => isConflictLine(line));

  return (
    <View style={styles.wrap}>
      <View style={[styles.hunkHeader, hasConflict && { backgroundColor: conflictColor }]}>
        <Text style={styles.hunkHeaderText}>
          @@ -{String(hunk.oldStart)},{String(oldCount)} +{String(hunk.newStart)},{String(newCount)}{" "}
          @@{hasConflict ? "  Rebase conflict" : ""}
        </Text>
      </View>
      {showBeside ? (
        <View style={styles.pairedBody}>
          <View style={styles.codeColumn}>{codeElements}</View>
          <View style={styles.railColumn}>
            {hasRightItems ? (
              renderAnnotationCards(hunkAnnotations, hunkComments)
            ) : (
              <Text style={styles.railEmptyText}>
                暂无 AI 解释（悬停代码行左侧可点气泡添加意见）
              </Text>
            )}
          </View>
        </View>
      ) : (
        <View style={styles.codeColumn}>{codeElements}</View>
      )}
    </View>
  );
}

export function SectionAutoRefresh({
  directory,
  onChanged,
  checkInitial = false,
}: {
  directory: string;
  onChanged: () => void;
  checkInitial?: boolean;
}): ReactElement {
  const lastVersion = useRef<string | null>(null);
  const onChangedRef = useRef(onChanged);

  onChangedRef.current = onChanged;

  useEffect(() => {
    lastVersion.current = null;
  }, [directory]);

  return (
    <Subscribed
      contract={watchRpc}
      input={{ directory }}
      onEvent={(event) => {
        const snapshot = `${event.version}\0${event.commits}`;

        if (lastVersion.current === null && !checkInitial) {
          lastVersion.current = snapshot;

          return;
        }

        if (lastVersion.current !== snapshot) {
          lastVersion.current = snapshot;
          onChangedRef.current();
        }
      }}
    />
  );
}

function FileCard({
  file,
  readSource,
  searchLine,
  annotations,
  lineComments,
  prComments,
  prCommentTranslations,
  needsReview,
  conflictRanges,
  onlyMatchedAnnotations = false,
  sideBySide,
  showBeside,
  rightRailWidth,
  activeAnnotationId,
  onSelectAnnotation,
  draftTextOf,
  commentDraftTextOf,
  savingDraftIds,
  unreadAnnotationIds,
  newAgentReplyAnnotationIds,
  unreadCommentIds,
  newAgentReplyCommentIds,
  hasDiffUpdate,
  hasAnyUnread,
  defaultCollapsed = false,
  forceExpanded = false,
  expandForTarget,
  onExpandLargeFile,
  onFileViewed,
  onClearAnnotationUnread,
  onLayoutFile,
  onLayoutAnchor,
  commenting,
  onStartComment,
  onCancelComment,
  sending,
  onToggleResolved,
  onChangeDraftText,
  onSendImmediateReply,
  onDeleteReply,
  onConsolidateReplacement,
  onAddLineComment,
  onEditLineComment,
  onDeleteLineComment,
  onSendLineCommentImmediate,
  onToggleLineCommentResolved,
  onChangeCommentDraftText,
  onSendLineCommentFollowUp,
  onDeleteLineCommentReply,
  theme,
}: {
  file: SectionFileDiff;
  readSource: Omit<FileLinesSource, "path" | "version">;
  searchLine?: SearchLineSelection | undefined;
  annotations: readonly ReviewAnnotation[];
  lineComments: readonly LineComment[];
  prComments: readonly PrComment[];
  prCommentTranslations: PrCommentTranslations | undefined;
  needsReview: boolean;
  conflictRanges?: readonly ReviewLineRange[] | undefined;
  onlyMatchedAnnotations?: boolean | undefined;
  sideBySide: boolean;
  showBeside: boolean;
  rightRailWidth: number;
  activeAnnotationId: string | null;
  onSelectAnnotation: (id: string | null) => void;
  draftTextOf: (annotationId: string) => string;
  commentDraftTextOf: (commentId: string) => string;
  savingDraftIds: ReadonlySet<string>;
  unreadAnnotationIds: ReadonlySet<string>;
  newAgentReplyAnnotationIds: ReadonlySet<string>;
  unreadCommentIds: ReadonlySet<string>;
  newAgentReplyCommentIds: ReadonlySet<string>;
  hasDiffUpdate: boolean;
  hasAnyUnread: boolean;
  defaultCollapsed?: boolean | undefined;
  forceExpanded?: boolean | undefined;
  expandForTarget: boolean;
  onExpandLargeFile: (path: string) => void;
  onFileViewed: () => void;
  onClearAnnotationUnread: (annotationId: string) => void;
  onLayoutFile: (path: string, y: number) => void;
  onLayoutAnchor: (anchorKey: string, path: string, yInFile: number) => void;
  commenting: CommentDraftAnchor | null;
  onStartComment: (anchor: CommentDraftAnchor) => void;
  onCancelComment: () => void;
  sending: boolean;
  onToggleResolved: (annotationId: string, resolved: boolean) => void;
  onChangeDraftText: (annotationId: string, text: string) => void;
  onSendImmediateReply: (annotationId: string) => Promise<void>;
  onDeleteReply: (annotationId: string, replyId: string) => Promise<void>;
  onConsolidateReplacement?: ConsolidateReplacement | undefined;
  onAddLineComment: (
    path: string,
    side: "new" | "old",
    line: number,
    body: string,
    sendNow: boolean,
  ) => Promise<void>;
  onEditLineComment: (commentId: string, body: string) => Promise<void>;
  onDeleteLineComment: (commentId: string) => Promise<void>;
  onSendLineCommentImmediate: (commentId: string) => Promise<void>;
  onToggleLineCommentResolved: (commentId: string, resolved: boolean) => void;
  onChangeCommentDraftText: (commentId: string, text: string) => void;
  onSendLineCommentFollowUp: (commentId: string) => Promise<void>;
  onDeleteLineCommentReply: (commentId: string, replyId: string) => Promise<void>;
  theme: PluginTheme;
}): ReactElement {
  const fonts = useContext(FontSizesContext);
  const gh = useMemo(() => githubDiffPaletteOf(theme), [theme]);
  const scrollContainerId = useContext(ScrollContainerIdContext);
  const scrollContainerNode = useContext(ScrollContainerNodeContext);
  const [fileNode, setFileNode] = useState<unknown>(null);
  const [bottomNode, setBottomNode] = useState<unknown>(null);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [fullFile, setFullFile] = useState(false);
  const fileStatus = useMemo(() => inferFileStatus(file), [file]);

  useFileViewed(
    fileNode,
    bottomNode,
    scrollContainerNode,
    scrollContainerId,
    !collapsed && !fullFile && hasAnyUnread,
    onFileViewed,
    700,
  );

  const isError = "error" in file;
  const serverCollapsedKind = !isError ? file.collapsed : undefined;
  const { source } = readSource.section;
  const isStoredPatch = source.kind === "patch" && readSource.commitHash === undefined;
  const hasSuppliedText = isStoredPatch && source.fileContents?.some(
    ({ path }) => path.replaceAll("\\", "/").replace(/^\.\//u, "") === file.path,
  );
  const linesSource: FileLinesSource = { ...readSource, path: file.path, version: isError ? undefined : file.version };
  const linesKey = JSON.stringify([
    readSource.workspaceDirectory, readSource.section.id, readSource.commitHash, readSource.gitOverride,
    source.kind === "pull-request" ? source.codeRevision ?? source.snapshotId : readSource.section.revision,
    linesSource.version, readSource.hideWhitespace,
  ]);
  const canReadFullFile = isError ? source.kind === "pull-request" : file.version !== "empty" &&
    (file.kind === "text" || file.kind === "whitespace" || file.kind === "unchanged" || file.kind === "renamed" || file.kind === "mode");
  const hasTotalLines = (source.kind !== "pull-request" && !isStoredPatch) || fileStatus === "added";
  const gaps = !isError && canReadFullFile && fileStatus !== "deleted" &&
    (!isStoredPatch || hasSuppliedText) && file.collapsed === undefined
    ? contextGaps(file.hunks, hasTotalLines ? file.newLines : undefined, readSource.hideWhitespace === false)
    : [];

  useEffect(() => {
    if (expandForTarget || forceExpanded) {
      setCollapsed(false);
    }

    if (expandForTarget) setFullFile(false);

    if (expandForTarget && serverCollapsedKind !== undefined) {
      onExpandLargeFile(file.path);
    }
  }, [expandForTarget, forceExpanded, serverCollapsedKind, onExpandLargeFile, file.path]);
  const layout = useMemo(
    () =>
      isError
        ? matchAnnotationsToHunks(annotations, lineComments, [])
        : matchAnnotationsToHunks(annotations, lineComments, file.hunks),
    [isError, file, annotations, lineComments],
  );
  const prCommentsByHunk = useMemo(() => {
    const groups = new Map<number, PrComment[]>();
    // GitHub PR comment anchors use the aggregate PR diff's line numbers.
    const hunks = "error" in file || readSource.commitHash !== undefined ? [] : file.hunks;
    const spans = hunkSpansOf(hunks);
    for (const comment of prComments) {
      const { startLine, endLine, side } = comment;
      const span = comment.outdated !== true && startLine !== undefined && endLine !== undefined && side !== undefined
        ? spans.find(({ index, oldStart, oldEnd, newStart, newEnd }) =>
          startLine >= (side === "old" ? oldStart : newStart) && endLine <= (side === "old" ? oldEnd : newEnd) &&
          hunks[index]?.lines.some(({ kind }) => kind !== (side === "old" ? "added" : "removed")))
        : undefined;
      const index = span?.index ?? -1;
      const group = groups.get(index) ?? [];
      group.push(comment);
      groups.set(index, group);
    }
    return groups;
  }, [file, prComments, readSource.commitHash]);

  const matchedAnnotations = useMemo(() => {
    const list: ReviewAnnotation[] = [];

    for (const bucket of layout.byHunk.values()) {
      for (const ann of bucket.annotations) {
        list.push(ann);
      }
    }

    return list;
  }, [layout.byHunk]);

  const matchedComments = useMemo(() => {
    const list: LineComment[] = [];

    for (const bucket of layout.byHunk.values()) {
      for (const cmt of bucket.lineComments) {
        list.push(cmt);
      }
    }

    return list;
  }, [layout.byHunk]);

  const visibleAnnotations = onlyMatchedAnnotations ? matchedAnnotations : annotations;
  const visibleComments = onlyMatchedAnnotations ? matchedComments : lineComments;
  const fileAwaitingReply = useMemo(
    () =>
      visibleAnnotations.some((ann) => isAnnotationAwaitingReply(ann)) ||
      visibleComments.some((cmt) => isLineCommentAwaitingReply(cmt)),
    [visibleAnnotations, visibleComments],
  );
  const effectiveShowBeside = onlyMatchedAnnotations
    ? showBeside && (matchedAnnotations.length > 0 || matchedComments.length > 0)
    : showBeside;

  function renderGap(index: number) {
    const gap = gaps[index];
    return gap === undefined ? null : (
      <FileContextGap key={`${linesKey}:${index}`} gap={gap} source={linesSource} split={sideBySide}
        railWidth={effectiveShowBeside ? rightRailWidth : 0} theme={theme} />
    );
  }

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          marginBottom: 14,
          borderWidth: 1,
          borderRadius: 8,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderTopLeftRadius: 7,
          borderTopRightRadius: 7,
          borderBottomLeftRadius: collapsed ? 7 : 0,
          borderBottomRightRadius: collapsed ? 7 : 0,
          backgroundColor: theme.colors.surface1,
        },
        pathText: {
          fontFamily: monospace,
          fontSize: fonts.text,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        spacer: { flex: 1 },
        statRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
        },
        statAdded: {
          fontFamily: monospace,
          fontSize: fonts.small,
          fontWeight: "600",
          color: gh.addedText,
        },
        statRemoved: {
          fontFamily: monospace,
          fontSize: fonts.small,
          fontWeight: "600",
          color: gh.removedText,
        },
        annPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 10,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.14) ?? theme.colors.surface0,
        },
        annPillText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        diffUpdatedPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusSuccess), 0.18) ?? theme.colors.surface0,
        },
        diffUpdatedText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusSuccess,
        },
        awaitingPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusWarning), 0.2) ?? theme.colors.surface0,
        },
        awaitingPillText: {
          fontSize: fonts.small,
          fontWeight: "700",
          color: theme.colors.statusWarning,
        },
        fileNotesWrap: {
          padding: 10,
          gap: 8,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        unmatchedLabel: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
          marginBottom: 2,
        },
        notice: {
          padding: 12,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          fontSize: fonts.text,
          color: theme.colors.foregroundMuted,
        },
        collapsedNoticeRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          padding: 12,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        collapsedNoticeText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
          flexShrink: 1,
        },
        expandLargeBtn: {
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: tintOf(processColor(theme.colors.accent), 0.45) ?? theme.colors.border,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.1) ?? theme.colors.surface1,
        },
        expandLargeBtnText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        errorText: {
          padding: 12,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          fontSize: fonts.text,
          color: theme.colors.statusDanger,
        },
      }),
    [theme, gh, fonts, collapsed],
  );

  return (
    <View
      ref={setFileNode}
      nativeID={scrollContainerId === null ? undefined : `${scrollContainerId}__${diffAnchor(file.path)}`}
      style={styles.card}
      onLayout={({ nativeEvent: { layout: box } }) => {
        onLayoutFile(file.path, box.y);
      }}
    >
      <Pressable
        accessibilityRole="button"
        style={[styles.header, conflictRanges !== undefined &&
          { backgroundColor: tintOf(processColor(theme.colors.statusWarning), 0.18) }]}
        onPress={() => {
          if (!collapsed && hasAnyUnread) {
            onFileViewed();
          }

          setCollapsed((now) => !now);
        }}
      >
        <Icon
          name={collapsed ? "ChevronRight" : "ChevronDown"}
          size={15}
          color={theme.colors.foregroundMuted}
        />
        <FileStatusBadge status={fileStatus} palette={gh} />
        <Text style={styles.pathText} numberOfLines={1}>
          {!isError && file.renamedFrom !== undefined
            ? `${file.renamedFrom} → ${file.path}`
            : file.path}
        </Text>
        <View style={styles.spacer} />
        {conflictRanges !== undefined ? <Text style={styles.pathText}>Rebase conflict</Text> : null}
        {needsReview ? <Text style={styles.diffUpdatedText}>Needs review</Text> : null}
        {hasDiffUpdate ? (
          <Pressable
            accessibilityRole="button"
            style={styles.diffUpdatedPill}
            onPress={onFileViewed}
          >
            <Text style={styles.diffUpdatedText}>代码已更新 · 点击确认</Text>
          </Pressable>
        ) : null}
        {fileAwaitingReply ? (
          <View style={styles.awaitingPill}>
            <Text style={styles.awaitingPillText}>待回复</Text>
          </View>
        ) : null}
        {!isError ? (
          <View style={styles.statRow}>
            {file.added > 0 ? <Text style={styles.statAdded}>+{String(file.added)}</Text> : null}
            {file.removed > 0 ? (
              <Text style={styles.statRemoved}>-{String(file.removed)}</Text>
            ) : null}
            <DiffstatBar added={file.added} removed={file.removed} palette={gh} />
          </View>
        ) : null}
        {visibleAnnotations.length > 0 ? (
          <View style={styles.annPill}>
            <Icon name="MessageSquare" size={11} color={theme.colors.accent} />
            <Text style={styles.annPillText}>{String(visibleAnnotations.length)} 解释</Text>
          </View>
        ) : null}
      </Pressable>

      {collapsed ? null : (
        <>
          {canReadFullFile && !fullFile ? (
            <View style={{ alignItems: "flex-start", paddingHorizontal: 12, borderTopWidth: 1, borderColor: theme.colors.border }}>
              <FileContextButton label="View full file" icon="FileText" onPress={() => setFullFile(true)} theme={theme} />
            </View>
          ) : null}
          {prCommentsByHunk.has(-1) ? (
            <View style={styles.fileNotesWrap}>
              <PrCommentList
                comments={prCommentsByHunk.get(-1) ?? noPrComments}
                translations={prCommentTranslations}
                inCommitPreview={readSource.commitHash !== undefined}
                theme={theme}
              />
            </View>
          ) : null}
          {!onlyMatchedAnnotations && layout.fileLevel.length > 0 ? (
            <View
              style={styles.fileNotesWrap}
              onLayout={({ nativeEvent: { layout: box } }) => {
                for (const ann of layout.fileLevel) {
                  onLayoutAnchor(`ann:${ann.id}`, file.path, box.y);
                }
              }}
            >
              {layout.fileLevel.map((ann) => (
                <AnnotationCard
                  key={ann.id}
                  annotation={ann}
                  highlighted={ann.id === activeAnnotationId}
                  hasUnreadUpdate={unreadAnnotationIds.has(ann.id)}
                  hasNewAgentReply={newAgentReplyAnnotationIds.has(ann.id)}
                  awaitingReply={isAnnotationAwaitingReply(ann)}
                  draftText={draftTextOf(ann.id)}
                  savingDraft={savingDraftIds.has(ann.id)}
                  sending={sending}
                  onSelect={() => {
                    onClearAnnotationUnread(ann.id);
                    onSelectAnnotation(ann.id);
                  }}
                  onMarkRead={() => {
                    onClearAnnotationUnread(ann.id);
                  }}
                  onToggleResolved={(resolved) => {
                    onClearAnnotationUnread(ann.id);
                    onToggleResolved(ann.id, resolved);
                  }}
                  onChangeDraftText={(text) => {
                    onChangeDraftText(ann.id, text);
                  }}
                  onSendImmediateReply={() => onSendImmediateReply(ann.id)}
                  onDeleteReply={(replyId) => onDeleteReply(ann.id, replyId)}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}

          {canReadFullFile && fullFile ? (
            <FullFileView key={linesKey} source={linesSource} onClose={() => setFullFile(false)} theme={theme} />
          ) : isError ? (
            <Text style={styles.errorText}>读取 Diff 失败: {file.error}</Text>
          ) : file.collapsed !== undefined ? (
            <View style={styles.collapsedNoticeRow}>
              <Text style={styles.collapsedNoticeText}>
                {file.collapsed === "generated"
                  ? `生成文件 / 锁文件（+${String(file.added)} -${String(file.removed)}），已默认折叠以节省主机内存`
                  : `单文件改动较大（+${String(file.added)} -${String(file.removed)} 行），已默认折叠以节省主机内存`}
              </Text>
              <Pressable
                accessibilityRole="button"
                style={styles.expandLargeBtn}
                onPress={() => {
                  onExpandLargeFile(file.path);
                }}
              >
                <Text style={styles.expandLargeBtnText}>展开完整 Diff</Text>
              </Pressable>
            </View>
          ) : file.hunks.length === 0 ? (
            <Text style={styles.notice}>
              {file.kind === "whitespace"
                ? "仅空格/缩进改动（已按 ?w=1 忽略）"
                : file.kind === "binary"
                  ? "二进制文件改动"
                  : file.kind === "renamed"
                    ? "仅文件重命名（内容无变化）"
                    : file.kind === "mode"
                      ? `文件权限变更 (${file.mode?.old ?? ""} → ${file.mode?.new ?? ""})`
                      : "该文件当前无文本行改动"}
            </Text>
          ) : (
            file.hunks.map((hunk, hunkIndex) => {
              const bucket = layout.byHunk.get(hunkIndex);
              const anchor = diffAnchor(file.path, hunkIndex);

              return (
                <Fragment key={`${file.path}:hunk:${String(hunk.oldStart)}:${String(hunk.newStart)}:${String(hunkIndex)}`}>
                  {renderGap(hunkIndex)}
                  <View
                    nativeID={scrollContainerId === null ? undefined : `${scrollContainerId}__${anchor}`}
                    onLayout={({ nativeEvent: { layout: box } }) => {
                    onLayoutAnchor(anchor, file.path, box.y);
                    for (const ann of bucket?.annotations ?? []) {
                      onLayoutAnchor(`ann:${ann.id}`, file.path, box.y);
                    }

                    for (const cmt of bucket?.lineComments ?? []) {
                      onLayoutAnchor(`cmt:${cmt.id}`, file.path, box.y);
                    }
                  }}
                >
                  <HunkBlock
                    path={file.path}
                    hunk={hunk}
                    hunkIndex={hunkIndex}
                    conflictRanges={conflictRanges}
                    searchLine={searchLine?.hit.hunkIndex === hunkIndex && searchLine.hit.version === file.version
                      ? searchLine : undefined}
                    sideBySide={sideBySide}
                    showBeside={effectiveShowBeside}
                    rightRailWidth={rightRailWidth}
                    hunkAnnotations={bucket?.annotations ?? []}
                    hunkComments={bucket?.lineComments ?? []}
                    byLine={layout.byLine}
                    activeAnnotationId={activeAnnotationId}
                    onSelectAnnotation={onSelectAnnotation}
                    draftTextOf={draftTextOf}
                    commentDraftTextOf={commentDraftTextOf}
                    savingDraftIds={savingDraftIds}
                    unreadAnnotationIds={unreadAnnotationIds}
                    newAgentReplyAnnotationIds={newAgentReplyAnnotationIds}
                    unreadCommentIds={unreadCommentIds}
                    newAgentReplyCommentIds={newAgentReplyCommentIds}
                    onClearAnnotationUnread={onClearAnnotationUnread}
                    commenting={commenting}
                    onStartComment={onStartComment}
                    onCancelComment={onCancelComment}
                    sending={sending}
                    onToggleResolved={onToggleResolved}
                    onChangeDraftText={onChangeDraftText}
                    onSendImmediateReply={onSendImmediateReply}
                    onDeleteReply={onDeleteReply}
                    onConsolidateReplacement={onConsolidateReplacement}
                    onAddLineComment={onAddLineComment}
                    onEditLineComment={onEditLineComment}
                    onDeleteLineComment={onDeleteLineComment}
                    onSendLineCommentImmediate={onSendLineCommentImmediate}
                    onToggleLineCommentResolved={onToggleLineCommentResolved}
                    onChangeCommentDraftText={onChangeCommentDraftText}
                    onSendLineCommentFollowUp={onSendLineCommentFollowUp}
                    onDeleteLineCommentReply={onDeleteLineCommentReply}
                    theme={theme}
                  />
                  {prCommentsByHunk.has(hunkIndex) ? (
                    <View style={styles.fileNotesWrap}>
                      <PrCommentList comments={prCommentsByHunk.get(hunkIndex) ?? noPrComments} translations={prCommentTranslations} theme={theme} />
                    </View>
                  ) : null}
                  </View>
                </Fragment>
              );
            })
          )}
          {!isError && !fullFile ? renderGap(file.hunks.length) : null}

          {!onlyMatchedAnnotations &&
          (layout.unmatchedAnnotations.length > 0 || layout.unmatchedComments.length > 0) ? (
            <View
              style={styles.fileNotesWrap}
              onLayout={({ nativeEvent: { layout: box } }) => {
                for (const ann of layout.unmatchedAnnotations) {
                  onLayoutAnchor(`ann:${ann.id}`, file.path, box.y);
                }

                for (const cmt of layout.unmatchedComments) {
                  onLayoutAnchor(`cmt:${cmt.id}`, file.path, box.y);
                }
              }}
            >
              <Text style={styles.unmatchedLabel}>Earlier revision and context discussions</Text>
              {layout.unmatchedAnnotations.map((ann) => (
                <AnnotationCard
                  key={ann.id}
                  annotation={ann}
                  highlighted={ann.id === activeAnnotationId}
                  hasUnreadUpdate={unreadAnnotationIds.has(ann.id)}
                  hasNewAgentReply={newAgentReplyAnnotationIds.has(ann.id)}
                  awaitingReply={isAnnotationAwaitingReply(ann)}
                  draftText={draftTextOf(ann.id)}
                  savingDraft={savingDraftIds.has(ann.id)}
                  sending={sending}
                  onSelect={() => {
                    onClearAnnotationUnread(ann.id);
                    onSelectAnnotation(ann.id);
                  }}
                  onMarkRead={() => {
                    onClearAnnotationUnread(ann.id);
                  }}
                  onToggleResolved={(resolved) => {
                    onClearAnnotationUnread(ann.id);
                    onToggleResolved(ann.id, resolved);
                  }}
                  onChangeDraftText={(text) => {
                    onChangeDraftText(ann.id, text);
                  }}
                  onSendImmediateReply={() => onSendImmediateReply(ann.id)}
                  onDeleteReply={(replyId) => onDeleteReply(ann.id, replyId)}
                  theme={theme}
                />
              ))}
              {layout.unmatchedComments.map((cmt) => (
                <LineCommentCard
                  key={cmt.id}
                  comment={cmt}
                  hasUnreadUpdate={unreadCommentIds.has(cmt.id)}
                  hasNewAgentReply={newAgentReplyCommentIds.has(cmt.id)}
                  awaitingReply={isLineCommentAwaitingReply(cmt)}
                  draftText={commentDraftTextOf(cmt.id)}
                  savingDraft={savingDraftIds.has(`cmt:${cmt.id}`)}
                  sending={sending}
                  onToggleResolved={(resolved) => {
                    onToggleLineCommentResolved(cmt.id, resolved);
                  }}
                  onChangeDraftText={(text) => {
                    onChangeCommentDraftText(cmt.id, text);
                  }}
                  onSendFollowUpReply={() => onSendLineCommentFollowUp(cmt.id)}
                  onDeleteReply={(replyId) => onDeleteLineCommentReply(cmt.id, replyId)}
                  onEdit={(body) => onEditLineComment(cmt.id, body)}
                  onDelete={() => onDeleteLineComment(cmt.id)}
                  onSendImmediate={() => onSendLineCommentImmediate(cmt.id)}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}
          <View ref={setBottomNode} style={{ height: 1 }} />
        </>
      )}
    </View>
  );
}

export function SectionDiffView({
  workspaceDirectory,
  review,
  section,
  prComments,
  gitOverride,
  onChangeGitOverride,
  hideWhitespace,
  diffMode,
  explanationPlacement,
  panelWidth,
  selectedCommitHash,
  commitHistory,
  commitLimit,
  onSelectCommitHash: setSelectedCommitHash,
  selectedFile,
  activeAnnotationId,
  onSelectAnnotation,
  scrollRequest,
  draftTextOf,
  commentDraftTextOf,
  savingDraftIds,
  unreadAnnotationIds,
  newAgentReplyAnnotationIds,
  unreadCommentIds,
  newAgentReplyCommentIds,
  unreadDiffPaths,
  onFilesDiffUpdated,
  onClearFileUpdates,
  onClearAnnotationUnread,
  refreshToken,
  sending,
  onToggleResolved,
  onChangeDraftText,
  onSendImmediateReply,
  onDeleteReply,
  onConsolidateReplacement,
  onAddLineComment,
  onEditLineComment,
  onDeleteLineComment,
  onSendLineCommentImmediate,
  onToggleLineCommentResolved,
  onChangeCommentDraftText,
  onSendLineCommentFollowUp,
  onDeleteLineCommentReply,
  theme,
}: SectionDiffViewProps): ReactElement {
  const fonts = useContext(FontSizesContext);
  const gh = useMemo(() => githubDiffPaletteOf(theme), [theme]);
  const [mainScrollId] = useState(() => createUniqueKeyId("cr-scroll"));
  const [scrollContainerNode, setScrollContainerNode] = useState<unknown>(null);
  const readSectionDiff = useRpc(aiReviewSectionDiffRpc);
  const [expandedLargePaths, setExpandedLargePaths] = useState<readonly string[]>([]);
  const [expandAllQuietFiles, setExpandAllQuietFiles] = useState(false);
  const [editingGitBinding, setEditingGitBinding] = useState(false);
  const [gitBindingDraft, setGitBindingDraft] = useState("");
  const [commenting, setCommenting] = useState<CommentDraftAnchor | null>(null);
  const [pendingScroll, setPendingScroll] = useState<ScrollRequest | null>(null);

  const mainScrollRef = useRef<NativeScrollView>(null);
  const setMainScrollRef = useCallback((node: NativeScrollView | null) => {
    mainScrollRef.current = node;
    setScrollContainerNode(node);
  }, []);
  const fileOffsetsRef = useRef(new Map<string, number>());
  const anchorOffsetsRef = useRef(new Map<string, { path: string; yInFile: number }>());
  const fileVersionsBySectionRef = useRef(new Map<string, Map<string, string>>());
  const prevViewedSingleFileRef = useRef<{ sectionId: string; path: string } | null>(null);
  const clearFileUpdatesRef = useRef(onClearFileUpdates);
  const activeScrollRequest = useRef(scrollRequest);

  clearFileUpdatesRef.current = onClearFileUpdates;
  activeScrollRequest.current = scrollRequest;

  const layoutSearchLine = useCallback((row: View | null, nonce: number) => {
    if (Platform.OS === "web" || row === null) return;
    const scroller = mainScrollRef.current as (NativeScrollView & { getInnerViewRef?: () => View | null }) | null;
    const inner = scroller?.getInnerViewRef?.() ?? scroller?.getInnerViewNode();
    if (scroller === null || inner == null) return;
    row.measureLayout(inner, (_x, y) => {
      if (activeScrollRequest.current?.nonce !== nonce) return;
      scroller.scrollTo({ y: Math.max(0, y - 16), animated: false });
      setPendingScroll((target) => target?.nonce === nonce ? null : target);
    });
  }, []);

  const handleExpandLargeFile = useCallback((path: string) => {
    setExpandedLargePaths((curr) => (curr.includes(path) ? curr : [...curr, path]));
  }, []);

  // Reset per-section transient state and drop stale layout offset caches when switching sections.
  useEffect(() => {
    setExpandedLargePaths([]);
    setExpandAllQuietFiles(false);
    setEditingGitBinding(false);
    setCommenting(null);
    setPendingScroll(null);
    fileOffsetsRef.current.clear();
    anchorOffsetsRef.current.clear();
  }, [review.id, section.id]);

  useEffect(() => {
    fileVersionsBySectionRef.current.clear();
  }, [review.id, hideWhitespace]);

  // Clear file updates when leaving a single-file view. Reply rows track visibility separately.
  useEffect(() => {
    const prev = prevViewedSingleFileRef.current;

    if (prev !== null && (prev.sectionId !== section.id || prev.path !== selectedFile)) {
      onClearFileUpdates(prev.sectionId, prev.path);
    }

    prevViewedSingleFileRef.current =
      selectedFile !== null ? { sectionId: section.id, path: selectedFile } : null;
  }, [section.id, selectedFile, onClearFileUpdates]);

  useEffect(
    () => () => {
      const prev = prevViewedSingleFileRef.current;

      if (prev !== null) {
        clearFileUpdatesRef.current(prev.sectionId, prev.path);
        prevViewedSingleFileRef.current = null;
      }
    },
    [],
  );

  const sourceKey = useMemo(() => sectionSourceCacheKey(section.source), [section.source]);
  const filesWhitelistKey = useMemo(() => section.files?.join("\0") ?? "", [section.files]);
  const expandedPathsKey = useMemo(
    () => [...expandedLargePaths].toSorted().join("\0"),
    [expandedLargePaths],
  );

  const commitsQuery = useSectionCommits(
    workspaceDirectory,
    section,
    gitOverride,
    hideWhitespace,
    commitHistory,
    commitLimit,
  );

  const commits = commitsQuery.data?.commits ?? [];
  const totalCommits = commitsQuery.data?.totalCommits ?? commits.length;
  const selectedCommit = useMemo(
    () =>
      selectedCommitHash === null ? undefined : commits.find((c) => c.hash === selectedCommitHash),
    [commits, selectedCommitHash],
  );
  const selectedCommitIndex =
    selectedCommit !== undefined ? commits.findIndex((c) => c.hash === selectedCommit.hash) : -1;
  useEffect(() => {
    if ((section.source.kind === "pull-request" || review.rebaseConflicts !== undefined) && selectedCommitHash !== null &&
      commitsQuery.data !== undefined && commitsQuery.data.error === undefined && selectedCommit === undefined) {
      setSelectedCommitHash(null);
    }
  }, [section.source.kind, review.rebaseConflicts, selectedCommitHash, commitsQuery.data, selectedCommit, setSelectedCommitHash]);

  const diffQuery = useQuery({
    queryKey: [
      "ai-code-review",
      "section-diff",
      workspaceDirectory,
      section.id,
      section.directory,
      sourceKey,
      section.revision ?? null,
      filesWhitelistKey,
      section.git?.worktree ?? "",
      section.git?.branch ?? "",
      section.git?.baseBranch ?? "",
      gitOverride?.worktree ?? "",
      gitOverride?.branch ?? "",
      gitOverride?.baseBranch ?? "",
      selectedCommitHash,
      hideWhitespace,
      expandedPathsKey,
    ],
    queryFn: () =>
      readSectionDiff({
        workspaceDirectory,
        section,
        hideWhitespace,
        ...(selectedCommitHash !== null ? { commitHash: selectedCommitHash } : {}),
        ...(gitOverride !== undefined ? { gitOverride } : {}),
        ...(expandedLargePaths.length > 0 ? { expandPaths: [...expandedLargePaths] } : {}),
      }),
    gcTime: 60_000,
  });

  // Refresh in place when user clicks the top refresh button without creating new cache keys.
  const prevRefreshTokenRef = useRef(refreshToken);

  useEffect(() => {
    if (prevRefreshTokenRef.current === refreshToken) {
      return;
    }

    prevRefreshTokenRef.current = refreshToken;
    void diffQuery.refetch();
    void commitsQuery.refetch();
  }, [refreshToken, diffQuery, commitsQuery]);

  useEffect(() => {
    if (selectedCommitHash !== null) {
      return;
    }

    const files = diffQuery.data?.files;

    if (files === undefined) {
      return;
    }

    const sectionKey = `${review.id}:${section.id}`;
    const nextMap = new Map<string, string>();

    for (const file of files) {
      if (!("error" in file)) {
        nextMap.set(file.path, file.version);
      }
    }

    const prevMap = fileVersionsBySectionRef.current.get(sectionKey);

    if (prevMap === undefined) {
      fileVersionsBySectionRef.current.set(sectionKey, nextMap);

      return;
    }

    const changedPaths: string[] = [];

    for (const [path, version] of nextMap) {
      if (prevMap.get(path) !== version) {
        changedPaths.push(path);
      }
    }

    fileVersionsBySectionRef.current.set(sectionKey, nextMap);

    if (changedPaths.length > 0) {
      onFilesDiffUpdated(section.id, changedPaths);
    }
  }, [diffQuery.data?.files, review.id, section.id, selectedCommitHash, onFilesDiffUpdated]);

  const watchDirectory = commitsQuery.data?.resolvedDirectory ?? diffQuery.data?.resolvedDirectory;
  const canAutoWatch =
    section.source.kind !== "pull-request" &&
    (section.source.kind !== "patch" || gitOverride !== undefined || section.git !== undefined) &&
    watchDirectory !== undefined &&
    diffQuery.data?.error === undefined;
  const inGitPreview = gitOverride !== undefined || selectedCommitHash !== null;

  const refetchSilently = useCallback(() => {
    void diffQuery.refetch();
    void commitsQuery.refetch();
  }, [diffQuery, commitsQuery]);

  useWindowFocus(() => {
    if (canAutoWatch && inGitPreview) {
      refetchSilently();
    }
  });

  useEffect(() => {
    stopScrollAnchoring(mainScrollId);
  }, [mainScrollId, diffQuery.data]);

  const tryScrollToAnchor = useCallback(
    (target: ScrollRequest): boolean => {
      const replyKey =
        Platform.OS === "web" && target.replyId !== undefined ? `reply:${target.replyId}` : null;
      const fileAnchor = diffAnchor(target.path);
      let key = replyKey ?? target.key;
      if (target.searchHit !== undefined) {
        if (diffQuery.data === undefined || selectedCommitHash !== null) return false;
        const file = diffQuery.data.files.find(({ path }) => path === target.path);
        if (file !== undefined && !("error" in file)) {
          if (file.collapsed !== undefined) return false;
          if (file.version === target.searchHit.version) {
            return scrollElementToTopInContainer(`${mainScrollId}__${searchAnchor(target.searchHit)}`, 16, mainScrollId);
          }
        }
        if (diffQuery.isFetching) return false;
        key = fileAnchor;
      } else if (target.updateHunk !== undefined) {
        if (diffQuery.data === undefined) return false;
        const file = diffQuery.data.files.find(({ path }) => path === target.path);
        const location = target.updateHunk;
        key = fileAnchor;
        if (location !== null && file !== undefined && !("error" in file)) {
          if (file.collapsed !== undefined) return false;
          const { side, line } = location;
          const hunk = hunkSpansOf(file.hunks).find(({ index, oldStart, oldEnd, newStart, newEnd }) =>
            line >= (side === "old" ? oldStart : newStart) && line <= (side === "old" ? oldEnd : newEnd) &&
            file.hunks[index]?.lines.some(({ kind }) => kind !== (side === "old" ? "added" : "removed")),
          );
          if (hunk !== undefined) key = diffAnchor(target.path, hunk.index);
        }
      }
      if (scrollElementToTopInContainer(`${mainScrollId}__${key}`, 16, mainScrollId)) {
        return true;
      }
      if (replyKey !== null) return false;

      const fileY = fileOffsetsRef.current.get(target.path);
      const anchor = anchorOffsetsRef.current.get(key);

      const offset = key === fileAnchor ? 0 : anchor?.path === target.path ? anchor.yInFile : undefined;
      if (fileY === undefined || offset === undefined) {
        return false;
      }

      const y = fileY + offset;

      mainScrollRef.current?.scrollTo({ y: Math.max(0, y - 16), animated: false });

      return true;
    },
    [diffQuery.data, diffQuery.isFetching, selectedCommitHash, mainScrollId],
  );

  const handleLayoutFile = useCallback(
    (path: string, y: number) => {
      fileOffsetsRef.current.set(path, y);

      if (
        pendingScroll !== null &&
        pendingScroll.path === path &&
        tryScrollToAnchor(pendingScroll)
      ) {
        setPendingScroll(null);
      }
    },
    [pendingScroll, tryScrollToAnchor],
  );

  const handleLayoutAnchor = useCallback(
    (anchorKey: string, path: string, yInFile: number) => {
      anchorOffsetsRef.current.set(anchorKey, { path, yInFile });

      if (
        pendingScroll !== null &&
        (pendingScroll.key === anchorKey || (pendingScroll.updateHunk !== undefined && pendingScroll.path === path)) &&
        tryScrollToAnchor(pendingScroll)
      ) {
        setPendingScroll(null);
      }
    },
    [pendingScroll, tryScrollToAnchor],
  );

  useEffect(() => {
    if (pendingScroll === null) {
      return () => {};
    }

    if (tryScrollToAnchor(pendingScroll)) {
      setPendingScroll(null);

      return () => {};
    }

    // Retry briefly after React commits newly selected file / expanded FileCard DOM nodes.
    const t1 = setTimeout(() => {
      if (tryScrollToAnchor(pendingScroll)) {
        setPendingScroll(null);
      }
    }, 32);
    const t2 = setTimeout(() => {
      if (tryScrollToAnchor(pendingScroll)) {
        setPendingScroll(null);
      }
    }, 120);
    const t3 = setTimeout(() => {
      if (tryScrollToAnchor(pendingScroll)) {
        setPendingScroll(null);
      }
    }, 300);

    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [pendingScroll, selectedFile, diffQuery.data, tryScrollToAnchor]);

  useEffect(() => {
    setPendingScroll(scrollRequest);
  }, [scrollRequest]);

  useEffect(() => {
    if (scrollRequest === null) scrollToTop(mainScrollId);
  }, [selectedFile, selectedCommitHash, section.id, scrollRequest, mainScrollId]);

  const sectionAnnotations = useMemo(
    () => review.annotations.filter((ann) => ann.sectionId === section.id &&
      (!ann.archived || ann.replies.length > 0 || draftTextOf(ann.id).trim().length > 0)),
    [review.annotations, section.id, draftTextOf],
  );

  const sectionComments = useMemo(
    () => review.lineComments.filter((cmt) => cmt.sectionId === section.id),
    [review.lineComments, section.id],
  );

  const annotationsByFile = useMemo(() => {
    const map = new Map<string, ReviewAnnotation[]>();

    for (const ann of sectionAnnotations) {
      const list = map.get(ann.path) ?? [];

      list.push(ann);
      map.set(ann.path, list);
    }

    return map;
  }, [sectionAnnotations]);

  const commentsByFile = useMemo(() => {
    const map = new Map<string, LineComment[]>();

    for (const cmt of sectionComments) {
      const list = map.get(cmt.path) ?? [];

      list.push(cmt);
      map.set(cmt.path, list);
    }

    return map;
  }, [sectionComments]);

  const prCommentsByFile = useMemo(() => {
    const map = new Map<string, PrComment[]>();
    for (const comment of prComments) {
      if (comment.path === undefined) continue;
      const comments = map.get(comment.path) ?? [];
      comments.push(comment);
      map.set(comment.path, comments);
    }
    return map;
  }, [prComments]);
  const pendingFiles = useMemo(() => new Set(
    review.pendingChanges?.filter(({ sectionId }) => sectionId === section.id).map(({ path }) => path),
  ), [review.pendingChanges, section.id]);
  const conflictsByFile = useMemo(() => new Map(
    selectedCommitHash === null && gitOverride === undefined
      ? review.rebaseConflicts?.filter(({ sectionId }) => sectionId === section.id).map(({ path, ranges }) => [path, ranges] as const)
      : undefined,
  ), [review.rebaseConflicts, section.id, selectedCommitHash, gitOverride]);
  const selectedRemovedFile = review.fileUpdates?.find(({ sectionId, path, removed }) =>
    removed && sectionId === section.id && path === selectedFile)?.path;

  // Combine git-diff files with any annotated files (when filtering by a single commit, show
  // strictly the files touched by that commit).
  const allFiles = useMemo<SectionFileDiff[]>(() => {
    const raw = diffQuery.data?.files ?? [];

    if (selectedCommitHash !== null) {
      return raw;
    }

    const seen = new Set(raw.map((f) => f.path));
    const extra: SectionFileDiff[] = [];

    const discussedPaths = new Set([...annotationsByFile.keys(), ...commentsByFile.keys(), ...prCommentsByFile.keys(), ...pendingFiles, ...conflictsByFile.keys()]);
    if (selectedRemovedFile !== undefined) discussedPaths.add(selectedRemovedFile);
    for (const path of discussedPaths) {
      if (!seen.has(path)) {
        seen.add(path);
        extra.push({
          path,
          version: "empty",
          kind: "unchanged",
          added: 0,
          removed: 0,
          hunks: [],
          contents: [],
          newLines: 0,
        });
      }
    }

    return [...raw, ...extra].toSorted((a, b) => compareGitHubDiffPath(a.path, b.path));
  }, [diffQuery.data?.files, annotationsByFile, commentsByFile, prCommentsByFile, pendingFiles, conflictsByFile, selectedCommitHash, selectedRemovedFile]);

  // Only mark a file's discussion as unread in commit mode when it overlaps the displayed hunks.
  const commitMatched = useMemo(() => {
    if (selectedCommitHash === null) {
      return null;
    }

    const annIds = new Set<string>();
    const cmtIds = new Set<string>();

    for (const file of allFiles) {
      if ("error" in file) {
        continue;
      }

      const fileAnns = annotationsByFile.get(file.path) ?? [];
      const fileCmts = commentsByFile.get(file.path) ?? [];
      const layout = matchAnnotationsToHunks(fileAnns, fileCmts, file.hunks);

      for (const bucket of layout.byHunk.values()) {
        for (const ann of bucket.annotations) {
          annIds.add(ann.id);
        }

        for (const cmt of bucket.lineComments) {
          cmtIds.add(cmt.id);
        }
      }
    }

    return { annIds, cmtIds };
  }, [selectedCommitHash, allFiles, annotationsByFile, commentsByFile]);

  const displayedFiles = useMemo(() => {
    if (selectedFile === null) {
      return allFiles;
    }

    const match = allFiles.filter((f) => f.path === selectedFile);

    return match.length > 0 ? match : allFiles;
  }, [allFiles, selectedFile]);

  const diffFilesStats = useMemo(() => {
    const raw = diffQuery.data?.files;

    if (raw === undefined || raw.length === 0) {
      return null;
    }

    let files = 0;
    let added = 0;
    let removed = 0;

    for (const file of raw) {
      if ("error" in file) {
        continue;
      }

      files += 1;
      added += file.added;
      removed += file.removed;
    }

    return files > 0 ? { files, added, removed } : null;
  }, [diffQuery.data?.files]);

  const scaleStats = diffFilesStats;

  const mainWidth = panelWidth;
  const showBeside = explanationPlacement === "beside" && mainWidth >= 780;
  const rightRailWidth = mainWidth >= 1200 ? 380 : 320;
  const codeWidth = showBeside ? mainWidth - rightRailWidth : mainWidth;
  const sideBySide = diffMode === "split" ? true : diffMode === "inline" ? false : codeWidth >= 900;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: { flex: 1, flexDirection: "row", minHeight: 0 },
        guideStep: { fontSize: fonts.small, fontWeight: "700", color: theme.colors.accent },
        liveBadge: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 10,
          backgroundColor:
            tintOf(processColor(theme.colors.statusSuccess), 0.14) ?? theme.colors.surface0,
        },
        liveDot: {
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: theme.colors.statusSuccess,
        },
        liveText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.statusSuccess,
        },
        clearFilterLink: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        main: { flex: 1, minWidth: 0, minHeight: 0 },
        metaBar: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        dirBadge: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 5,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        dirText: {
          fontFamily: monospace,
          fontSize: fonts.small,
          color: theme.colors.foreground,
        },
        scaleBadge: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 5,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        scaleFiles: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        scaleAdded: {
          fontFamily: monospace,
          fontSize: fonts.small,
          fontWeight: "700",
          color: gh.addedText,
        },
        scaleRemoved: {
          fontFamily: monospace,
          fontSize: fonts.small,
          fontWeight: "700",
          color: gh.removedText,
        },
        sourceText: {
          fontSize: fonts.small,
          color: theme.colors.foregroundMuted,
        },
        scrollContent: {
          padding: 12,
          paddingBottom: 120,
        },
        summaryBox: {
          padding: 12,
          marginBottom: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        errorBox: {
          padding: 12,
          marginBottom: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
          backgroundColor:
            tintOf(processColor(theme.colors.statusDanger), 0.1) ?? theme.colors.surface1,
        },
        errorText: {
          fontSize: fonts.text,
          color: theme.colors.statusDanger,
        },
        emptyText: {
          padding: 20,
          fontSize: fonts.text,
          color: theme.colors.foregroundMuted,
        },
        bindRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        bindInput: {
          flex: 1,
          minWidth: 0,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          fontSize: fonts.small,
        },
        bindSaveBtn: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 5,
          backgroundColor: theme.colors.accent,
        },
        bindSaveText: {
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.surface0,
        },
        commitBanner: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 9,
          marginBottom: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: tintOf(processColor(theme.colors.accent), 0.4) ?? theme.colors.border,
          backgroundColor: tintOf(processColor(theme.colors.accent), 0.08) ?? theme.colors.surface1,
        },
        commitHashPill: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 4,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        commitHashText: {
          fontFamily: monospace,
          fontSize: fonts.small,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        commitSubjectText: {
          flex: 1,
          minWidth: 160,
          fontSize: fonts.text,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        commitNavBtn: {
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      }),
    [theme, gh, fonts],
  );

  function fileHasUnreadUpdate(path: string): boolean {
    if (selectedCommitHash === null && unreadDiffPaths.has(path)) {
      return true;
    }

    const anns = annotationsByFile.get(path) ?? [];
    const cmts = commentsByFile.get(path) ?? [];

    return (
      anns.some(
        (ann) =>
          unreadAnnotationIds.has(ann.id) &&
          (commitMatched === null || commitMatched.annIds.has(ann.id)),
      ) ||
      cmts.some(
        (cmt) =>
          unreadCommentIds.has(cmt.id) &&
          (commitMatched === null || commitMatched.cmtIds.has(cmt.id)),
      )
    );
  }

  const totalDisplayedHunkLines = useMemo(() => {
    let lines = 0;

    for (const file of displayedFiles) {
      if ("error" in file) {
        continue;
      }

      for (const hunk of file.hunks) {
        lines += hunk.lines.length;
      }
    }

    return lines;
  }, [displayedFiles]);

  // On large multi-file "all files" views, start unannotated files collapsed so thousands of
  // unused diff-line DOM nodes aren't mounted on the host until the user clicks them.
  const shouldAutoCollapseQuiet =
    selectedFile === null &&
    !expandAllQuietFiles &&
    (displayedFiles.length > 12 || totalDisplayedHunkLines > 1500);

  const quietCollapsedCount = useMemo(() => {
    if (!shouldAutoCollapseQuiet) {
      return 0;
    }

    let count = 0;

    for (const file of displayedFiles) {
      const hasAnns = (annotationsByFile.get(file.path)?.length ?? 0) > 0;
      const hasCmts = (commentsByFile.get(file.path)?.length ?? 0) > 0;
      const hasUnread = selectedCommitHash === null && unreadDiffPaths.has(file.path);

      if (!hasAnns && !hasCmts && !hasUnread) {
        count += 1;
      }
    }

    return count;
  }, [
    shouldAutoCollapseQuiet,
    displayedFiles,
    annotationsByFile,
    commentsByFile,
    selectedCommitHash,
    unreadDiffPaths,
  ]);

  const branchRangeLabel = formatBranchRangeLabel(
    commitsQuery.data?.baseRef,
    commitsQuery.data?.headRef,
    commitsQuery.data?.branch,
  );
  const showSourceBadge =
    selectedCommitHash === null &&
    section.source.kind !== "range" &&
    section.source.kind !== "commit";

  return (
    <View style={styles.root}>
      {canAutoWatch && inGitPreview && watchDirectory !== undefined ? (
        <SectionAutoRefresh directory={watchDirectory} onChanged={refetchSilently} />
      ) : null}

      <View style={styles.main}>
        <View style={styles.metaBar}>
          {branchRangeLabel !== null ? (
            <View style={styles.dirBadge}>
              <Icon name="GitBranch" size={12} color={theme.colors.accent} />
              <Text style={styles.dirText}>{branchRangeLabel}</Text>
            </View>
          ) : null}
          {scaleStats !== null ? (
            <View style={styles.scaleBadge}>
              <Text style={styles.scaleFiles}>{String(scaleStats.files)} 文件</Text>
              <Text style={styles.scaleAdded}>+{String(scaleStats.added)}</Text>
              <Text style={styles.scaleRemoved}>-{String(scaleStats.removed)}</Text>
              <DiffstatBar added={scaleStats.added} removed={scaleStats.removed} palette={gh} />
            </View>
          ) : null}
          {showSourceBadge ? (
            <Text style={styles.sourceText}>{sourceBadgeLabel(section.source)}</Text>
          ) : null}
          {(canAutoWatch || section.source.kind === "pull-request") && selectedCommitHash === null ? (
            <View style={styles.liveBadge}>
              <View style={styles.liveDot} />
              <Text style={styles.liveText}>Live diff</Text>
            </View>
          ) : null}

          <View style={{ flex: 1 }} />

          {selectedCommitHash !== null ? (
            <Pressable
              accessibilityRole="button"
              style={styles.commitNavBtn}
              onPress={() => setSelectedCommitHash(null)}
            >
              <Text style={styles.clearFilterLink}>Back to all changes</Text>
            </Pressable>
          ) : null}

          {section.source.kind !== "pull-request" ? (
            <Pressable
              accessibilityRole="button"
              style={styles.commitNavBtn}
              onPress={() => {
                if (!editingGitBinding) {
                  const curPath =
                    gitOverride?.worktree ?? section.git?.worktree ?? section.directory;
                  const curBase = gitOverride?.baseBranch ?? section.git?.baseBranch;
                  const curBranch = gitOverride?.branch ?? section.git?.branch;
                  const refSuffix =
                    curBase !== undefined && curBranch !== undefined
                      ? ` @ ${curBase}..${curBranch}`
                      : curBranch !== undefined
                        ? ` @ ${curBranch}`
                        : curBase !== undefined
                          ? ` @ ${curBase}..HEAD`
                          : "";

                  setGitBindingDraft(`${curPath}${refSuffix}`);
                }

                setEditingGitBinding((open) => !open);
              }}
            >
              <Text style={styles.sourceText}>
                {gitOverride !== undefined ? "已绑定分支" : "绑定分支/路径"}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {editingGitBinding ? (
          <View style={styles.bindRow}>
            <TextInput
              value={gitBindingDraft}
              onChangeText={setGitBindingDraft}
              onSubmitEditing={() => {
                const parsed = parseManualGitTargetInput(gitBindingDraft);

                if (parsed !== null) {
                  onChangeGitOverride({
                    worktree: parsed.worktree ?? parsed.directory,
                    ...(parsed.branch !== undefined ? { branch: parsed.branch } : {}),
                    ...(parsed.baseBranch !== undefined ? { baseBranch: parsed.baseBranch } : {}),
                  });
                  setEditingGitBinding(false);
                }
              }}
              placeholder="Path @ base..branch (e.g. worktrees/feature @ origin/main..feature/api)"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.bindInput}
            />
            <Pressable
              accessibilityRole="button"
              style={styles.bindSaveBtn}
              onPress={() => {
                const parsed = parseManualGitTargetInput(gitBindingDraft);

                if (parsed !== null) {
                  onChangeGitOverride({
                    worktree: parsed.worktree ?? parsed.directory,
                    ...(parsed.branch !== undefined ? { branch: parsed.branch } : {}),
                    ...(parsed.baseBranch !== undefined ? { baseBranch: parsed.baseBranch } : {}),
                  });
                  setEditingGitBinding(false);
                }
              }}
            >
              <Text style={styles.bindSaveText}>确定</Text>
            </Pressable>
            {gitOverride !== undefined ? (
              <Pressable
                accessibilityRole="button"
                style={styles.commitNavBtn}
                onPress={() => {
                  onChangeGitOverride(null);
                  setEditingGitBinding(false);
                }}
              >
                <Text style={styles.sourceText}>清除</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {diffQuery.isPending && diffQuery.data === undefined ? (
          <Loading />
        ) : (
          <ScrollView
            ref={setMainScrollRef}
            nativeID={mainScrollId}
            style={{ flex: 1 }}
            contentContainerStyle={styles.scrollContent}
          >
            <ScrollContainerIdContext value={mainScrollId}>
              <ScrollContainerNodeContext value={scrollContainerNode}>
                {selectedCommit !== undefined ? (
                  <View style={styles.commitBanner}>
                    <Text style={styles.guideStep}>
                      Commit #{String(selectedCommitIndex + 1)}/{String(totalCommits)}
                    </Text>
                    <Text style={styles.commitSubjectText} numberOfLines={2}>
                      {selectedCommit.subject}
                    </Text>
                    {selectedCommitIndex > 0 ? (
                      <Pressable
                        accessibilityRole="button"
                        style={styles.commitNavBtn}
                        onPress={() => {
                          const prev = commits[selectedCommitIndex - 1];

                          if (prev !== undefined) {
                            setSelectedCommitHash(prev.hash);
                          }
                        }}
                      >
                        <Text style={styles.sourceText}>上一条</Text>
                      </Pressable>
                    ) : null}
                    {selectedCommitIndex >= 0 && selectedCommitIndex < commits.length - 1 ? (
                      <Pressable
                        accessibilityRole="button"
                        style={styles.commitNavBtn}
                        onPress={() => {
                          const next = commits[selectedCommitIndex + 1];

                          if (next !== undefined) {
                            setSelectedCommitHash(next.hash);
                          }
                        }}
                      >
                        <Text style={styles.sourceText}>下一条</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : section.summary !== undefined && section.summary.trim().length > 0 ? (
                  <View style={styles.summaryBox}>
                    <Markdown>{section.summary}</Markdown>
                  </View>
                ) : null}

                {diffQuery.error !== null ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>
                      加载子目录 Diff 出错: {diffQuery.error.message}
                    </Text>
                  </View>
                ) : null}

                {diffQuery.data?.error !== undefined ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{diffQuery.data.error}</Text>
                  </View>
                ) : null}

                {quietCollapsedCount > 0 ? (
                  <View
                    style={[
                      styles.summaryBox,
                      { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 7 },
                    ]}
                  >
                    <Text style={[styles.sourceText, { flex: 1 }]}>
                      当前改动较大，已默认折叠 {String(quietCollapsedCount)}{" "}
                      个无意见文件以节省主机内存（点击文件名或在左栏选择即可展开）
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.commitNavBtn}
                      onPress={() => {
                        setExpandAllQuietFiles(true);
                      }}
                    >
                      <Text style={styles.clearFilterLink}>全部展开</Text>
                    </Pressable>
                  </View>
                ) : null}

                {displayedFiles.length === 0 ? (
                  <Text style={styles.emptyText}>该子目录在所选范围内暂无代码改动。</Text>
                ) : (
                  displayedFiles.map((file) => {
                    const fileAnns = annotationsByFile.get(file.path) ?? [];
                    const fileCmts = commentsByFile.get(file.path) ?? [];
                    const githubComments = prCommentsByFile.get(file.path) ?? noPrComments;
                    const needsReview = selectedCommitHash === null && pendingFiles.has(file.path);
                    const hasDiffUpdate =
                      selectedCommitHash === null && unreadDiffPaths.has(file.path);
                    const hasAnyUnread = fileHasUnreadUpdate(file.path);
                    const conflictRanges = conflictsByFile.get(file.path);
                    const isQuietFile =
                      fileAnns.length === 0 && fileCmts.length === 0 && githubComments.length === 0 && !hasDiffUpdate && !needsReview && conflictRanges === undefined;

                    return (
                      <FileCard
                        key={file.path}
                        file={file}
                        readSource={{ workspaceDirectory, section, hideWhitespace, gitOverride,
                          commitHash: selectedCommitHash ?? undefined }}
                        searchLine={selectedCommitHash === null && scrollRequest?.searchHit?.sectionId === section.id &&
                          scrollRequest.path === file.path
                          ? { hit: scrollRequest.searchHit, nonce: scrollRequest.nonce, onLayout: layoutSearchLine }
                          : undefined}
                        annotations={fileAnns}
                        lineComments={fileCmts}
                        prComments={githubComments}
                        prCommentTranslations={review.prCommentTranslations}
                        needsReview={needsReview}
                        conflictRanges={conflictRanges}
                        onlyMatchedAnnotations={selectedCommitHash !== null}
                        sideBySide={sideBySide}
                        showBeside={showBeside}
                        rightRailWidth={rightRailWidth}
                        activeAnnotationId={activeAnnotationId}
                        onSelectAnnotation={onSelectAnnotation}
                        draftTextOf={draftTextOf}
                        commentDraftTextOf={commentDraftTextOf}
                        savingDraftIds={savingDraftIds}
                        unreadAnnotationIds={unreadAnnotationIds}
                        newAgentReplyAnnotationIds={newAgentReplyAnnotationIds}
                        unreadCommentIds={unreadCommentIds}
                        newAgentReplyCommentIds={newAgentReplyCommentIds}
                        hasDiffUpdate={hasDiffUpdate}
                        hasAnyUnread={hasAnyUnread}
                        defaultCollapsed={shouldAutoCollapseQuiet && isQuietFile}
                        forceExpanded={expandAllQuietFiles || selectedFile === file.path}
                        expandForTarget={pendingScroll?.path === file.path}
                        onExpandLargeFile={handleExpandLargeFile}
                        onFileViewed={() => {
                          onClearFileUpdates(section.id, file.path);
                        }}
                        onClearAnnotationUnread={onClearAnnotationUnread}
                        onLayoutFile={handleLayoutFile}
                        onLayoutAnchor={handleLayoutAnchor}
                        commenting={commenting}
                        onStartComment={setCommenting}
                        onCancelComment={() => {
                          setCommenting(null);
                        }}
                        sending={sending}
                        onToggleResolved={onToggleResolved}
                        onChangeDraftText={onChangeDraftText}
                        onSendImmediateReply={onSendImmediateReply}
                        onDeleteReply={onDeleteReply}
                        onConsolidateReplacement={selectedCommitHash === null && gitOverride === undefined && !review.rebaseInProgress
                          ? onConsolidateReplacement : undefined}
                        onAddLineComment={onAddLineComment}
                        onEditLineComment={onEditLineComment}
                        onDeleteLineComment={onDeleteLineComment}
                        onSendLineCommentImmediate={onSendLineCommentImmediate}
                        onToggleLineCommentResolved={onToggleLineCommentResolved}
                        onChangeCommentDraftText={onChangeCommentDraftText}
                        onSendLineCommentFollowUp={onSendLineCommentFollowUp}
                        onDeleteLineCommentReply={onDeleteLineCommentReply}
                        theme={theme}
                      />
                    );
                  })
                )}
              </ScrollContainerNodeContext>
            </ScrollContainerIdContext>
          </ScrollView>
        )}
      </View>
    </View>
  );
}
