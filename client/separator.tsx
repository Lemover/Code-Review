import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { GestureResponderEvent, GestureResponderHandlers } from "react-native";
import { StyleSheet, View } from "react-native";

import { useDoubleClick } from "./keyboard";
import { draggedSize } from "./resize";
import type { DragStart } from "./resize";
import { resizing, showResizeCursor } from "./web";

// The pixels either side of the separator's line that grab it too.
const grab = 6;

interface Resize {
  size: number;
  resizeHeight?: boolean;
  onResize: (wanted: number) => void;
  onResized: (wanted: number) => void;
}

// A drag of the separator, and the end of the cursor it shows meanwhile.
interface Drag extends DragStart {
  stop: () => void;
}

function useDrag({ size, resizeHeight, onResize, onResized }: Resize) {
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);
  const cursor: "row-resize" | "col-resize" = resizeHeight ? "row-resize" : "col-resize";
  const positionOf = ({ nativeEvent }: GestureResponderEvent) =>
    resizeHeight ? nativeEvent.pageY : nativeEvent.pageX;

  useEffect(() => () => drag.current?.stop(), []);

  function end(event: GestureResponderEvent): void {
    const start = drag.current;
    drag.current = null;
    start?.stop();
    setDragging(false);
    onResized(draggedSize(start, size, positionOf(event)));
  }

  const handlers: GestureResponderHandlers = {
    onStartShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    onResponderGrant: (event) => {
      drag.current = { position: positionOf(event), size, stop: resizing(cursor) };
      setDragging(true);
    },
    onResponderMove: (event) => {
      onResize(draggedSize(drag.current, size, positionOf(event)));
    },
    onResponderRelease: end,
    onResponderTerminate: end,
  };

  return { dragging, handlers, cursor };
}

// Whether the pointer is over the separator, and what hears it come and go.
function useHovered() {
  const [hovered, setHovered] = useState(false);

  return {
    hovered,
    hover: {
      onPointerEnter: () => {
        setHovered(true);
      },
      onPointerLeave: () => {
        setHovered(false);
      },
    },
  };
}

interface SeparatorProps extends Resize {
  accessibilityLabel?: string;
  onFit: () => void;
  theme: PluginTheme;
}

export function Separator({
  size,
  resizeHeight = false,
  accessibilityLabel = "File list width",
  onResize,
  onResized,
  onFit,
  theme,
}: SeparatorProps): ReactElement {
  const id = useId();
  const { dragging, handlers, cursor } = useDrag({ size, resizeHeight, onResize, onResized });
  const { hovered, hover } = useHovered();

  useDoubleClick(id, onFit);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        // The line it shows, with transparent pixels either side to grab it by, over the edges
        // either side of it and taking no room from them. The line is over the file list's last
        // pixel.
        vertical: {
          width: 2 * grab + 1,
          marginLeft: -(grab + 1),
          marginRight: -grab,
          zIndex: 1,
          alignItems: "center",
        },
        horizontal: {
          height: 2 * grab + 1,
          justifyContent: "center",
          zIndex: 1,
        },
        line: resizeHeight ? { height: 1 } : { flex: 1, width: 1 },
      }),
    [resizeHeight],
  );

  useEffect(() => {
    showResizeCursor(id, cursor);
  }, [id, cursor]);

  return (
    <View
      nativeID={id}
      role="separator"
      aria-orientation={resizeHeight ? "horizontal" : "vertical"}
      accessibilityLabel={accessibilityLabel}
      aria-valuenow={Math.round(size)}
      style={resizeHeight ? styles.horizontal : styles.vertical}
      {...hover}
      {...handlers}
    >
      <View style={[styles.line, { backgroundColor: dragging || hovered ? theme.colors.accent : theme.colors.border }]} />
    </View>
  );
}
