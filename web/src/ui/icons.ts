// Inline SVG icons built with DOM APIs (no data: URLs, no inline styles). Decorative: the button
// that holds one carries the accessible name.
const NS = "http://www.w3.org/2000/svg";

export type IconName = "settings" | "back" | "send" | "stop" | "check" | "attach" | "close" | "file" | "plus" | "chevron" | "down" | "camera" | "image";

type Shape = [tag: "path" | "circle" | "rect" | "line", attrs: Record<string, string>];

const SHAPES: Record<IconName, Shape[]> = {
  settings: [
    ["line", { x1: "4", y1: "7", x2: "20", y2: "7" }],
    ["line", { x1: "4", y1: "17", x2: "20", y2: "17" }],
    ["circle", { cx: "9", cy: "7", r: "2.5", class: "i-fill" }],
    ["circle", { cx: "15", cy: "17", r: "2.5", class: "i-fill" }],
  ],
  back: [["path", { d: "M15 5l-7 7 7 7" }]],
  send: [
    ["line", { x1: "12", y1: "19", x2: "12", y2: "6" }],
    ["path", { d: "M6.5 11.5L12 6l5.5 5.5" }],
  ],
  stop: [["rect", { x: "7", y: "7", width: "10", height: "10", rx: "2", class: "i-solid" }]],
  check: [["path", { d: "M6 12.5l4 4 8-9" }]],
  attach: [["path", { d: "M20 11.5l-7.8 7.8a4.5 4.5 0 01-6.4-6.4l8.2-8.2a3 3 0 014.3 4.3l-8.2 8.2a1.5 1.5 0 01-2.1-2.1l7.4-7.4" }]],
  file: [
    ["path", { d: "M7 3.5h7l4 4V20a.5.5 0 01-.5.5h-10A.5.5 0 017 20z" }],
    ["path", { d: "M14 3.5V8h4" }],
  ],
  plus: [
    ["line", { x1: "12", y1: "5", x2: "12", y2: "19" }],
    ["line", { x1: "5", y1: "12", x2: "19", y2: "12" }],
  ],
  chevron: [["path", { d: "M9 5l7 7-7 7" }]],
  down: [["path", { d: "M12 5v14M6 13l6 6 6-6" }]],
  camera: [
    ["path", { d: "M4 8h3l1.5-2.5h7L17 8h3a.5.5 0 01.5.5V19a.5.5 0 01-.5.5H4a.5.5 0 01-.5-.5V8.5A.5.5 0 014 8z" }],
    ["circle", { cx: "12", cy: "13.5", r: "3.5" }],
  ],
  image: [
    ["rect", { x: "4", y: "5", width: "16", height: "14", rx: "2" }],
    ["circle", { cx: "9", cy: "10", r: "1.5" }],
    ["path", { d: "M4.5 17l5-4.5 3.5 3 2.5-2 4 3.5" }],
  ],
  close: [
    ["line", { x1: "7", y1: "7", x2: "17", y2: "17" }],
    ["line", { x1: "17", y1: "7", x2: "7", y2: "17" }],
  ],
};

export function icon(name: IconName): SVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const [tag, attrs] of SHAPES[name]) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}
