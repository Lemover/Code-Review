import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import {
  aiReviewSearchRpc,
  reviewSearchMaxQueryLength,
  reviewSearchPageSize,
  type AiReviewDocument,
  type ReviewSearchHit,
  type SectionGitTarget,
} from "../../shared/ai-review";
import { monospace } from "../diff-styles";
import { FontSizesContext } from "../fonts";
import { reviewSectionKey } from "./review-queries";

interface Props {
  review: AiReviewDocument;
  workspaceDirectory: string;
  gitOverrides: Readonly<Record<string, SectionGitTarget>>;
  hideWhitespace: boolean;
  refreshToken: number;
  selectedHit: ReviewSearchHit | undefined;
  onOpenHit: (hit: ReviewSearchHit) => void;
  onClose: () => void;
  theme: PluginTheme;
}

export function ReviewSearch({
  review, workspaceDirectory, gitOverrides, hideWhitespace, refreshToken,
  selectedHit, onOpenHit, onClose, theme,
}: Props): ReactElement {
  const fonts = useContext(FontSizesContext);
  const read = useRpc(aiReviewSearchRpc);
  const inputRef = useRef<TextInput>(null);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const sections = useMemo(() => review.sections.map((section) => ({
    section,
    gitOverride: gitOverrides[section.id],
  })), [review.sections, gitOverrides]);
  const sourceKey = useMemo(() => sections.map(({ section, gitOverride }) =>
    reviewSectionKey(section, gitOverride)), [sections]);
  const labels = useMemo(() => new Map(review.sections.map(({ id, label }) => [id, label])), [review.sections]);
  const entered = input.trim();
  const ready = query.length > 0 && entered === query;
  const results = useQuery({
    queryKey: ["ai-code-review", "search", workspaceDirectory, review.id, sourceKey, hideWhitespace, refreshToken, query, offset],
    queryFn: () => read({ workspaceDirectory, sections, query, hideWhitespace, offset }),
    enabled: ready,
    retry: false,
    gcTime: 60_000,
  });
  const page = ready ? results.data : undefined;

  useEffect(() => {
    if (page !== undefined && offset > 0 && offset >= page.lineCount) {
      setOffset(0);
    }
  }, [offset, page]);

  function submit() {
    if (entered.length === 0) return;
    if (entered === query && offset === 0) {
      if (!results.isFetching) void results.refetch();
      return;
    }
    setQuery(entered);
    setOffset(0);
  }

  const styles = useMemo(() => StyleSheet.create({
    panel: {
      flexShrink: 0, backgroundColor: theme.colors.surface1,
      borderBottomWidth: 1, borderColor: theme.colors.border,
    },
    controls: {
      flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6,
    },
    input: {
      flex: 1, minWidth: 0, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 4,
      borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0,
      fontSize: fonts.text, color: theme.colors.foreground,
    },
    button: {
      flexShrink: 0, alignItems: "center", justifyContent: "center", minHeight: 28, paddingHorizontal: 8,
      borderWidth: 1, borderRadius: 4, borderColor: theme.colors.border,
    },
    disabled: { opacity: 0.45 },
    buttonText: { color: theme.colors.accent, fontSize: fonts.small, fontWeight: "600" },
    status: { flex: 1, color: theme.colors.foregroundMuted, fontSize: fonts.small },
    result: {
      paddingHorizontal: 12, paddingVertical: 6, gap: 2,
      borderTopWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0,
    },
    current: { borderLeftWidth: 2, borderLeftColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
    path: { color: theme.colors.foreground, fontSize: fonts.small, fontWeight: "600" },
    snippet: { color: theme.colors.foreground, fontSize: fonts.small, fontFamily: monospace },
    match: { color: theme.colors.accent, fontWeight: "700" },
  }), [fonts, theme]);

  const help = !ready ? "Search added and removed lines across the review."
    : results.isFetching ? "Searching changes…"
    : results.isError ? "Could not search changes. Run the search again to retry."
    : page === undefined || page.lineCount === 0 ? "No matching changed lines."
    : `${offset + 1}–${offset + page.hits.length} of ${page.lineCount} matching lines in ${page.fileCount} ${page.fileCount === 1 ? "file" : "files"}`;

  return (
    <View style={styles.panel}>
      <View style={styles.controls}>
        <TextInput
          ref={inputRef}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          maxLength={reviewSearchMaxQueryLength}
          returnKeyType="search"
          submitBehavior="submit"
          accessibilityLabel="Search changed lines"
          placeholder="Search changed lines"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
          value={input}
          onChangeText={setInput}
          onSubmitEditing={submit}
          onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Escape") onClose(); }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Search review"
          disabled={entered.length === 0}
          style={[styles.button, entered.length === 0 && styles.disabled]}
          onPress={submit}
        >
          <Text style={styles.buttonText}>Search</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Close search" style={styles.button} onPress={onClose}>
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <View style={styles.controls}>
        <Text accessibilityLiveRegion="polite" style={styles.status}>{help}</Text>
        {page !== undefined && offset > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Previous search results" style={styles.button}
            onPress={() => setOffset(Math.max(0, offset - reviewSearchPageSize))}>
            <Icon name="ChevronLeft" size={14} color={theme.colors.accent} />
          </Pressable>
        ) : null}
        {page !== undefined && offset + page.hits.length < page.lineCount ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Next search results" style={styles.button}
            onPress={() => setOffset(offset + reviewSearchPageSize)}>
            <Icon name="ChevronRight" size={14} color={theme.colors.accent} />
          </Pressable>
        ) : null}
      </View>
      {page !== undefined && (page.skippedFiles > 0 || page.unavailableSections.length > 0) ? (
        <Text style={[styles.status, { paddingHorizontal: 12, paddingBottom: 6, flex: 0 }]}>
          {[
            page.skippedFiles === 1 ? "1 file had no readable text diff."
              : page.skippedFiles > 1 ? `${page.skippedFiles} files had no readable text diff.` : "",
            page.unavailableSections.length > 0
              ? `Could not read ${page.unavailableSections.map((id) => labels.get(id) ?? id).join(", ")}.` : "",
          ].filter(Boolean).join(" ")}
        </Text>
      ) : null}
      {page !== undefined && page.hits.length > 0 ? (
        <ScrollView key={`${query}:${offset}`} style={{ maxHeight: 218 }} keyboardShouldPersistTaps="handled">
          {page.hits.map((hit) => {
            const { sectionId, path, line, side, column, version } = hit;
            const isCurrent = selectedHit?.sectionId === sectionId && selectedHit.path === path &&
              selectedHit.version === version && selectedHit.line === line &&
              selectedHit.side === side && selectedHit.column === column;
            const label = labels.get(sectionId) ?? sectionId;
            return (
              <Pressable
                key={JSON.stringify([sectionId, path, side, line])}
                accessibilityRole="button"
                accessibilityLabel={`${path}, ${side} line ${line}, ${label}`}
                accessibilityState={{ selected: isCurrent }}
                style={[styles.result, isCurrent && styles.current]}
                onPress={() => {
                  inputRef.current?.blur();
                  onOpenHit(hit);
                }}
              >
                <Text style={styles.path} numberOfLines={1}>
                  {path}:{line}
                  {sections.length > 1 ? <Text style={styles.status}> · {label}</Text> : null}
                </Text>
                <Text style={styles.snippet} numberOfLines={2}>
                  <Text style={{ color: side === "old" ? theme.colors.statusDanger : theme.colors.statusSuccess }}>
                    {side === "old" ? "− " : "+ "}
                  </Text>
                  {hit.before}<Text style={styles.match}>{hit.match}</Text>{hit.after}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}
