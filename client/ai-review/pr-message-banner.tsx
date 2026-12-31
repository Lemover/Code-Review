import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactElement } from "react";
import { useContext, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { AiReviewDocument } from "../../shared/ai-review";
import { FontSizesContext } from "../fonts";
import { PrCommentList, type PrDiscussion } from "./pr-comments";

export function PrMessageBanner({
  review,
  discussions,
  onRequestTranslation,
  theme,
  scrollBody = false,
}: {
  review: AiReviewDocument;
  discussions: ReadonlyMap<string, PrDiscussion>;
  onRequestTranslation: (snapshotId: string, commentKeys: readonly string[]) => Promise<void>;
  theme: PluginTheme;
  scrollBody?: boolean;
}): ReactElement | null {
  const fonts = useContext(FontSizesContext);
  const [expanded, setExpanded] = useState(false);
  const [requesting, setRequesting] = useState<string | null>(null);
  const sources = useMemo(() => {
    const bySnapshot = new Map<string, string>();
    for (const { source } of review.sections) {
      if (source.kind === "pull-request") bySnapshot.set(source.snapshotId, source.url);
    }
    return [...bySnapshot];
  }, [review.sections]);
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
        label: { fontSize: fonts.small, fontWeight: "700", color: theme.colors.accent },
        preview: { flex: 1, fontSize: fonts.small, color: theme.colors.foregroundMuted },
        scroll: { maxHeight: 220 },
        body: { paddingHorizontal: 14, paddingBottom: 10, gap: 12 },
        message: { gap: 4 },
        title: { fontSize: fonts.text, fontWeight: "700", color: theme.colors.foreground },
        context: { fontSize: fonts.small, color: theme.colors.foregroundMuted },
        action: { alignSelf: "flex-start", paddingVertical: 4 },
        disabled: { opacity: 0.5 },
      }),
    [theme, fonts],
  );

  if (sources.length === 0) return null;

  const firstSnapshotId = sources[0]?.[0];
  const commentCount = sources.reduce((count, [id]) => count + (discussions.get(id)?.comments.length ?? 0), 0);
  const preview =
    sources.length === 1 && firstSnapshotId !== undefined
      ? review.prMessageTranslations?.[firstSnapshotId]?.title
      : undefined;
  const body = expanded ? (
    <View style={styles.body}>
      {sources.map(([snapshotId, url]) => {
        const translation = review.prMessageTranslations?.[snapshotId];
        const discussion = discussions.get(snapshotId);
        const comments = discussion?.comments ?? [];
        const missing = comments.filter(({ translationKey }) => review.prCommentTranslations?.[translationKey] === undefined);
        const prLabel = url.replace("https://github.com/", "").replace("/pull/", "#");
        return (
          <View key={snapshotId} style={styles.message}>
            {sources.length > 1 ? <Text style={styles.context}>{prLabel}</Text> : null}
            {translation !== undefined ? (
              <>
                <Text style={styles.title}>{translation.title}</Text>
                {translation.description.trim().length > 0 ? (
                  <Markdown>{translation.description}</Markdown>
                ) : null}
              </>
            ) : null}
            {translation === undefined || missing.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                disabled={requesting !== null}
                style={[styles.action, requesting !== null && styles.disabled]}
                onPress={() => {
                  setRequesting(snapshotId);
                  void onRequestTranslation(snapshotId, missing.map(({ translationKey }) => translationKey)).finally(() => setRequesting(null));
                }}
              >
                <Text style={styles.label}>
                  {requesting === snapshotId ? "Requesting translation…" :
                    translation === undefined ? "Request translation" : `Translate ${missing.length} GitHub comments`}
                </Text>
              </Pressable>
            ) : null}
            {discussion?.error !== undefined ? <Text style={styles.context}>{discussion.error}</Text> : null}
            <PrCommentList comments={comments.filter(({ path }) => path === undefined)}
              translations={review.prCommentTranslations} theme={theme} />
          </View>
        );
      })}
    </View>
  ) : null;

  return (
    <View style={styles.wrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.head}
        onPress={() => setExpanded((open) => !open)}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={14}
          color={theme.colors.accent}
        />
        <Text style={styles.label}>PR Message (Chinese)</Text>
        {commentCount > 0 ? <Text style={styles.context}>{commentCount} GitHub comments</Text> : null}
        {!expanded && preview !== undefined ? (
          <Text style={styles.preview} numberOfLines={1}>
            {preview}
          </Text>
        ) : null}
      </Pressable>
      {body !== null && scrollBody ? <ScrollView style={styles.scroll}>{body}</ScrollView> : body}
    </View>
  );
}
