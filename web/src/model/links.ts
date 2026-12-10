// Which of the pane's link buttons (start / stop a conversation) to show. Pure.
import { capAllows, startsWithBang, type Cap, type Pane } from "../protocol/messages";

export type BtnState = "hidden" | "disabled" | "enabled";

export function linkButtons(a: {
  pane: Pane | undefined;
  cap: Cap | null;
  ready: boolean;
  busy: boolean;
  text: string;
  unsupported: boolean;
}): { start: BtnState; stop: BtnState } {
  const links = a.pane?.links;
  if (!a.pane || !links || a.unsupported) return { start: "hidden", stop: "hidden" };
  const idle = a.ready && !a.busy;
  const start: BtnState =
    links.out > 0 && !links.active && a.pane.status !== "none" && capAllows(a.cap, "prompt")
      ? idle && a.text.trim() !== "" && !startsWithBang(a.text)
        ? "enabled"
        : "disabled"
      : "hidden";
  const stop: BtnState = links.active && capAllows(a.cap, "respond") ? (idle ? "enabled" : "disabled") : "hidden";
  return { start, stop };
}
