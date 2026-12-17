// The question sheet: a bottom sheet over the conversation that holds a question / permission menu.
// Pure state; the view only carries it out.

export interface SheetState {
  /** The menu the state was last told about ("" = none up). */
  menuId: string;
  /** What that menu asked (question + option labels), to tell a re-minted id from a new question. */
  content: string;
  collapsed: boolean;
  /** The caller's prompt generation when it was seen (see `sheetObserve`). */
  epoch: number;
}

export const noSheet: SheetState = { menuId: "", content: "", collapsed: false, epoch: 0 };

/**
 * One look at the pane's menu. `menuId` null = no menu up (the next one starts expanded).
 * It auto-expands only for a NEW question: another `menu_id` whose content differs. A poll that
 * mints a fresh id for the very same question (the id follows input and status generations) keeps
 * the user's choice, so a collapsed sheet is not thrown open while they read or type.
 */
export function sheetObserve(s: SheetState, menuId: string | null, content: string, epoch = 0): SheetState {
  if (menuId === null) return s.menuId === "" && !s.collapsed ? s : { ...noSheet, epoch };
  // a new prompt even when it reads the same: the pane left "waiting" or an answer went out since
  if (epoch !== s.epoch) return { menuId, content, collapsed: false, epoch };
  if (menuId === s.menuId) return s;
  if (s.menuId !== "" && content === s.content) return { ...s, menuId };
  return { menuId, content, collapsed: false, epoch };
}

export const sheetCollapse = (s: SheetState): SheetState => (s.collapsed ? s : { ...s, collapsed: true });
export const sheetExpand = (s: SheetState): SheetState => (s.collapsed ? { ...s, collapsed: false } : s);
export const sheetToggle = (s: SheetState): SheetState => (s.collapsed ? sheetExpand(s) : sheetCollapse(s));

/** What a drag or tap on the handle means: dy is the vertical travel in px (down is positive). */
export const DRAG_MIN_PX = 40;
export const TAP_MAX_PX = 6;
export function handleGesture(dy: number): "collapse" | "expand" | "toggle" | "none" {
  if (dy >= DRAG_MIN_PX) return "collapse";
  if (dy <= -DRAG_MIN_PX) return "expand";
  return Math.abs(dy) <= TAP_MAX_PX ? "toggle" : "none";
}

/** A long question is clamped to a few lines with a "more" button. */
export const CLAMP_CHARS = 180;
export const CLAMP_LINES = 3;
export const needsClamp = (lines: readonly string[]): boolean => lines.length > CLAMP_LINES || lines.join("\n").length > CLAMP_CHARS;
