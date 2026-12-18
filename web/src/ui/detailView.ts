import { currentLang, t } from "../i18n";
import { composerAccess, composerMode, growLayout, reportTarget, shouldQueue } from "../model/chat";
import { linkButtons } from "../model/links";
import { clipMiddle, formatSize, isPicturePick, sentName } from "../model/fileChip";
import { keepFileIdAfter, runFileUpload, type FileOutcome } from "../model/fileUpload";
import { hashSliceable } from "../model/sha256";
import { afterPrompt, keepIdAfter, makePacer, newUploadId, promptCmd, runUpload, type UploadOutcome } from "../model/upload";
import {
  applyPage,
  groupRows,
  itemCount,
  jumpLatest,
  items as convItems,
  kick,
  markUnsupported,
  newConversation,
  withoutAskPill,
  fallsBackToScreen,
  isHardFailure,
  noteFailure,
  noteSoftFailure,
  nextRequest,
  requestRefresh,
  retryWaitMs,
  olderRequest,
  type ChatRequest,
} from "../model/conversation";
import { markNoChat, noChatNow, type NoChat } from "../model/chatSupport";
import { afterOlderReply, afterOlderSoftFailure, decide, idle, sent, tap, throttleMs, type Sched } from "../model/chatSchedule";
import { desktopName } from "../model/desktops";
import { fillDraftKey, fillField, fillPlaceholderText, formSteps, isMultiSelect, menuChoices, parseCheckbox, visibleChoices, type Choice } from "../model/menu";
import { connGate } from "../model/connGate";
import { mayFade, offersRetry, refillComposer, trackSend, type SendEvent, type Tracked } from "../model/sendState";
import { groupKey, itemKey, pruneOpen, runningToolId, toggleOpen, toolKeys } from "../model/toolRows";
import { formatSince } from "../model/panes";
import { PictureStore } from "../model/pictureStore";
import { scrollCorrection } from "../model/scrollKeep";
import { handleGesture, needsClamp, noSheet, sheetCollapse, sheetExpand, sheetObserve, sheetToggle, type SheetState } from "../model/questionSheet";
import { chatPollMs } from "../model/pollRate";
import { pinDecision } from "../model/pinDecision";
import { newBudget } from "../model/pictures";
import { paneKey, type PaneRef } from "../model/route";
import { isOnline } from "../net/remote";
import {
  capAllows,
  FILE_SIZE_MAX,
  LINK_RESULTS,
  MAX_FILL_CHARS,
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  parseChatData,
  parseFillReply,
  parsePeekData,
  parseResultData,
  startsWithBang,
  type Pane,
  type PaneStatus,
  type ChatItem,
  type Cmd,
  type Peek,
  type ReplyResult,
} from "../protocol/messages";
import { COULD_NOT_CONFIRM, DELIVERED_UNKNOWN, NOT_DELIVERED } from "../protocol/router";
import { prepareImage } from "./attachImage";
import { accountBadge, computerName, errorText, fileFailText, resultText, statusText, uploadFailText } from "./common";
import { h, setChildren } from "./dom";
import { icon } from "./icons";
import { renderMarkdown } from "./markdownDom";
import { createPictures } from "./pictures";
import type { Ctx, View } from "./view";

type Pref = "conversation" | "screen";
/** Desktops that answered `unknown_op` to `chat`: not asked again while this page lives. */
const noChat: NoChat = new Map();
/** The same for `image`: desktops that answered `unknown_op`, per session. */
const noImage: NoChat = new Map();
/** The same for `link`: desktops that answered `unknown_op`, per session. */
const noLink: NoChat = new Map();
/** The same for `file`: desktops that answered `unknown_op`, per session. */
const noFile: NoChat = new Map();
/** The same for `fill`: desktops that answered `unknown_op`, per session. */
const noFill: NoChat = new Map();
/** The typed answer waiting in the question field, per pane, kept while the page lives. */
const fillDrafts = new Map<string, string>();
/** The Conversation / Screen choice per pane, for the page session. */
const viewPref = new Map<string, Pref>();
/** After a prompt is sent, ask for the conversation again at these delays (ms). */
const KICK_MS = [0, 900, 2200];
const MAX_CATCH_UP = 12;
/** The server allows 5 chat commands per second per device; a view stays under that. */
const MAX_CHAT_PER_SEC = 4;
/** The picture command budget (model/pictures.ts decideImage) is one for the whole page, however many views come and go. */
const imageBudget = newBudget();

const POLL_MS = 2000;
const PEEK_LINES = 80;
const CONFIRM_MS = 3000;
const BUBBLE_MS = 4000;
const FADE_MS = 500;
const MAX_ROWS = 6;
const PROMPT_RESULTS = ["sent", "queued", "waiting", "blocked", "refused", "gone", "failed", "missing"];
/** The upload rate limit is per device, so one pacer serves every view of the page. */
const uploadPacer = makePacer(
  () => performance.now(),
  (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
);
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A picture waiting in the composer. `uploadId` is kept across retries of this picture; `done` is set only by a `done` answer of this desktop. */
interface Attachment {
  blob: Blob;
  url: string;
  bytes: Uint8Array;
  sha256: string;
  uploadId: string | null;
  done: Extract<UploadOutcome, { ok: true }> | null;
  failed: boolean;
  el: HTMLElement;
  pctEl: HTMLElement;
  xBtn: HTMLButtonElement;
}
/** A file waiting in the composer. `fileId` is kept across retries of this file; `done` is set only by a `done` answer of this desktop. */
interface FileAtt {
  file: File;
  name: string;
  /** b64u SHA-256; null while the file is being read ("preparing"). */
  sha256: string | null;
  fileId: string | null;
  done: Extract<FileOutcome, { ok: true }> | null;
  failed: boolean;
  dropped: boolean;
  el: HTMLElement;
  stateEl: HTMLElement;
  fillEl: HTMLElement;
  barEl: HTMLElement;
  xBtn: HTMLButtonElement;
}
const SETTLED_CODES: readonly string[] = [DELIVERED_UNKNOWN, NOT_DELIVERED, COULD_NOT_CONFIRM];

export function detailView(ctx: Ctx, ref: PaneRef): View {
  // Every command of this screen goes to the connection of THIS desktop and no other.
  const remote = ctx.fleet.get(ref.desktopId)?.remote;
  const paneId = ref.pane;
  const key = paneKey(ref);

  let peek: Peek | null = null;
  let inflight = false;
  let busy = false;
  let optionsSig = "";
  let stick = true;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let bubbleTimer: ReturnType<typeof setTimeout> | null = null;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;
  let confirming = false;
  let destroyed = false;
  let message = "";
  let placeholder = "";
  /** The running action is a send: its result belongs on the bubble, not in the note. */
  let bubbleOwned = false;
  /** The state of the latest send, tagged with its number: a late reply of an older send never touches it. */
  let sendTrack: Tracked | null = null;
  let sendSeq = 0;
  const sendState = (): Tracked["state"] | null => sendTrack?.state ?? null;
  let sentText = "";
  const retryBtn = h("button", { class: "bubble__retry", type: "button" }, t("action.retry"));
  retryBtn.hidden = true;

  const title = h("h1", { class: "topbar__title" });
  const subText = h("span", { class: "topbar__subtext" });
  const acct = h("span", { class: "topbar__acct" });
  const mgrBadge = h("span", { class: "mbadge" }, t("mgr.title"));
  mgrBadge.hidden = true;
  const sub = h("span", { class: "topbar__sub" }, subText, acct, mgrBadge);
  let acctSig = "";
  const connText = h("span", { class: "connbar__text" });
  const connRetry = h("button", { class: "connbar__btn", type: "button" }, t("action.retry"));
  const connBar = h("div", { class: "connbar", role: "status" }, connText, connRetry);
  connBar.hidden = true;
  const gone = h("p", { class: "notice" }, t("detail.gone"));
  const screen = h("pre", { class: "screen", tabindex: "0", "aria-label": t("detail.screen") });
  const hint = h("p", { class: "notice" }, t("detail.convUnavailable"));
  const tooOld = h("p", { class: "notice" }, t("detail.convTooOld"));
  tooOld.hidden = true;
  const loadingLine =h("p", { class: "chat__empty" }, t("detail.convLoading"));
  const noneLine = h("p", { class: "chat__empty" }, t("detail.convNone"));
  const olderBtn = h("button", { class: "chat__older", type: "button", onclick: () => loadOlder() }, t("detail.loadOlder"));
  const bubble = h("div", { class: "bubble", role: "status", "aria-live": "polite" });
  bubble.hidden = true;
  const msgs = h("div", { class: "chat__list" });
  const workingRow = h(
    "div",
    { class: "msg msg--assistant msg--working", role: "status" },
    h("span", { class: "dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")),
    h("span", { class: "muted" }, t("detail.working")),
  );
  const jumpBtn = h("button", { class: "chat__older", type: "button", onclick: () => jumpToLatest() }, t("detail.jumpLatest"));
  const newPill = h("button", { class: "newpill__btn", type: "button", onclick: () => toBottom(true) }, t("chat.newMessages"), " ", icon("down"));
  const newPillWrap = h("div", { class: "newpill" }, newPill);
  newPillWrap.hidden = true;
  const chat = h("div", { class: "chat" }, olderBtn, msgs, noneLine, workingRow, jumpBtn);
  const scroll = h("div", { class: "scroll conv__scroll" }, gone, hint, tooOld, loadingLine, screen, chat, bubble, newPillWrap);

  const btnConv = h("button", { class: "seg__btn", type: "button", onclick: () => setPref("conversation") }, t("detail.conversation"));
  const btnScreen = h("button", { class: "seg__btn", type: "button", onclick: () => setPref("screen") }, t("detail.screen"));
  const toggle = h("div", { class: "seg", role: "group", "aria-label": t("detail.viewSwitch") }, btnConv, btnScreen);

  let conv = newConversation(noChatNow(noChat, ref.desktopId, remote?.sessionId ?? null));
  let paneSig = "";
  let seenSession: string | null = remote?.sessionId ?? null;
  let inflightN = 0;
  let catchUp = 0;
  let loadingOlder = false;
  let anchor: { height: number; top: number } | null = null;
  let paintedRev = -1;
  /** Whether a spinner was allowed on the last tool row when the conversation was last drawn. */
  let paintedWorking = false;
  let shownIds = new Set<string>();
  let shownLastLen = 0;
  /** The next bottom pin follows new or growing items: scroll smoothly. */
  let smoothNext = false;
  /** Whether the question card was up when the conversation was last drawn (its pill is left out then). */
  let paintedCard = false;
  const kickTimers = new Set<ReturnType<typeof setTimeout>>();
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let wakePoll = false;
  let sched: Sched = idle;
  let shownConv = "";
  const sentAt: number[] = [];
  let openTools = new Set<string>();
  const cache = new Map<string, { sig: string; el: HTMLElement }>();

  // The question sheet: pinned question, scrolling options, pinned fill field and Back / Next.
  const sheetHandle = h("button", { class: "qsheet__handle", type: "button", "aria-expanded": "true", "aria-label": t("sheet.collapse") }, h("span", { "aria-hidden": "true" }));
  const sheetHead = h("div", { class: "qsheet__head" });
  const sheetOptions = h("div", { class: "qsheet__options" });
  const sheetSteps = h("div", { class: "qsheet__steps" });
  const sheetFoot = h("div", { class: "qsheet__foot" });
  const sheetPanel = h("div", { class: "qsheet__panel" }, sheetHead, sheetOptions, sheetFoot);
  const sheetBar = h("button", { class: "qsheet__bar", type: "button", "aria-expanded": "false" }, h("span", { class: "qsheet__dot", "aria-hidden": "true" }), h("span", null, t("sheet.waiting")));
  sheetBar.hidden = true;
  const questionBox = h("div", { class: "qsheet", role: "region", "aria-label": t("detail.question") }, sheetHandle, sheetPanel, sheetBar);
  questionBox.hidden = true;
  let sheetState: SheetState = noSheet;
  let sheetDragged = false;
  let announced = "";
  const sheetLive = h("div", { class: "sr-only", role: "status", "aria-live": "polite" });
  /** Moves when the pane left "waiting" or an answer went out: the next menu is a new prompt. */
  let sheetEpoch = 0;
  let lastStatus = "";
  const note = h("p", { class: "noteline", role: "status", "aria-live": "polite" });
  const accessLine = h("p", { class: "noteline noteline--solo" });
  const textarea = h("textarea", {
    class: "composer__input",
    id: `msg-${key}`,
    rows: "1",
    maxlength: "16000",
    "aria-label": t("detail.prompt"),
  });
  const action = h("button", { class: "roundbtn", type: "button" });
  const fileInput = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true, tabindex: "-1", "aria-hidden": "true" });
  // the camera: a phone opens its camera app for `capture`; the picture comes back as one file
  const cameraInput = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true, tabindex: "-1", "aria-hidden": "true" });
  // no `accept`: any file, videos included
  const anyInput = h("input", { type: "file", multiple: true, hidden: true, tabindex: "-1", "aria-hidden": "true" });
  // one "+" opens a small sheet: Photo, Camera (where the phone has one), File (where the desktop takes files)
  const sheetItem = (name: "image" | "camera" | "file", label: string, input: HTMLInputElement): HTMLButtonElement =>
    h(
      "button",
      {
        class: "addsheet__item",
        type: "button",
        role: "menuitem",
        onclick: () => {
          closeSheet();
          plusBtn.focus();
          if (!busy) input.click();
        },
      },
      icon(name),
      h("span", null, label),
    );
  const photoItem = sheetItem("image", t("attach.photo"), fileInput);
  const cameraItem = sheetItem("camera", t("attach.camera"), cameraInput);
  const fileItem = sheetItem("file", t("attach.file"), anyInput);
  const hasCamera = "capture" in cameraInput && (typeof matchMedia !== "function" || matchMedia("(pointer: coarse)").matches);
  cameraItem.hidden = !hasCamera;
  const sheet = h("div", { class: "addsheet", role: "menu", "aria-label": t("attach.add") }, photoItem, cameraItem, fileItem);
  sheet.hidden = true;
  const plusBtn = h(
    "button",
    { class: "roundbtn roundbtn--ghost", type: "button", "aria-label": t("attach.add"), "aria-haspopup": "menu", "aria-expanded": "false" },
    icon("plus"),
  );
  const form = h("form", { class: "composer" }, plusBtn, textarea, action, sheet, fileInput, cameraInput, anyInput);
  const sheetButtons = (): HTMLButtonElement[] => [photoItem, cameraItem, fileItem].filter((b) => !b.hidden);
  sheet.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
    const list = sheetButtons();
    if (list.length === 0) return;
    ev.preventDefault();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const step = ev.key === "ArrowDown" ? 1 : -1;
    list[(i + step + list.length) % list.length]!.focus();
  });
  function closeSheet(): void {
    sheet.hidden = true;
    plusBtn.setAttribute("aria-expanded", "false");
  }
  const strip = h("div", { class: "attach" });
  strip.hidden = true;
  const cancelBtn = h("button", { class: "attach__cancel", type: "button" }, t("up.cancel"));
  cancelBtn.hidden = true;
  const startLinkBtn = h("button", { class: "btn btn--quiet", type: "button" }, t("detail.linkStart"));
  const stopLinkBtn = h("button", { class: "btn btn--quiet", type: "button" }, t("detail.linkStop"));
  const linkbar = h("div", { class: "linkbar" }, startLinkBtn, stopLinkBtn);
  linkbar.hidden = true;
  const foot = h("div", { class: "conv__foot" }, strip, linkbar, form, accessLine, note);
  const atts: Attachment[] = [];
  const fileAtts: FileAtt[] = [];
  let addsRunning = 0;
  let uploading = false;
  let cancelRequested = false;

  const el = h(
    "div",
    { class: "pane-col conv" },
    h(
      "header",
      { class: "topbar" },
      h("a", { class: "iconbtn back", href: "#", "aria-label": t("nav.back") }, icon("back")),
      h("div", { class: "topbar__titles" }, title, sub),
      toggle,
    ),
    connBar,
    scroll,
    questionBox,
    sheetLive,
    foot,
  );

  const pane = (): Pane | undefined => remote?.state.panes?.find((p) => p.pane === paneId);
  const cap = (): "view" | "respond" | "prompt" | null => remote?.state.session?.cap ?? null;
  const ready = (): boolean => !!remote && remote.state.link === "online" && !!remote.state.session;
  const status = (): PaneStatus => pane()?.status ?? peek?.status ?? "none";
  const say = (text: string): void => {
    message = text;
    paintNote();
  };

  // Pictures of the conversation. Their commands are held back while a write is unsettled and
  // while the page is hidden; see model/pictures.ts decideImage for the rest of the budget.
  const pictureStore = new PictureStore({
    pane: paneId,
    budget: imageBudget,
    request: (cmd) => (remote ? remote.request(cmd) : Promise.resolve({ ok: false, code: "no_session" })),
    now: () => performance.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (tm) => clearTimeout(tm as ReturnType<typeof setTimeout>),
    canSend: () => !document.hidden && ready() && !!pane(),
    writeBusy: () => busy,
    makeUrl: (bytes, type) => URL.createObjectURL(new Blob([bytes as BlobPart], { type })),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    imageUnsupported: () => noChatNow(noImage, ref.desktopId, remote?.sessionId ?? null),
    markImageUnsupported: () => markNoChat(noImage, ref.desktopId, remote?.sessionId ?? null),
  });
  /** A tile changed height: keep the reader's place (at the bottom: stay there; a tile wholly above the view: take the shift back). */
  const onTileResize = (tile: HTMLElement, before: number, after: number): void => {
    const fix = scrollCorrection({ stick, before, after, tileTop: tile.getBoundingClientRect().top, viewTop: scroll.getBoundingClientRect().top });
    if (!fix) return;
    if ("to" in fix) scroll.scrollTop = scroll.scrollHeight;
    else scroll.scrollTop += fix.by;
  };
  const pictures = createPictures({ store: pictureStore, root: scroll, onResize: onTileResize });

  const reduceMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** While a smooth scroll to the bottom runs, a scroll event is not the reader leaving it. */
  let pinUntil = 0;
  let unseen = 0;
  const hidePill = (): void => {
    unseen = 0;
    newPillWrap.hidden = true;
  };
  function toBottom(smooth: boolean): void {
    stick = true;
    hidePill();
    if (smooth && !reduceMotion() && typeof scroll.scrollTo === "function") {
      pinUntil = performance.now() + 600;
      scroll.scrollTo({ top: scroll.scrollHeight, behavior: "smooth" });
    } else scroll.scrollTop = scroll.scrollHeight;
  }
  // the reader takes over: stop a running smooth pin so it does not pull them back down
  const cancelPin = (): void => {
    if (performance.now() >= pinUntil) return;
    pinUntil = 0;
    scroll.scrollTo?.({ top: scroll.scrollTop, behavior: "auto" });
  };
  scroll.addEventListener("touchstart", cancelPin, { passive: true });
  scroll.addEventListener("wheel", cancelPin, { passive: true });
  scroll.addEventListener("scroll", () => {
    const atBottom = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 24;
    if (!atBottom && performance.now() < pinUntil) return;
    stick = atBottom;
    if (atBottom) hidePill();
  });
  // the sheet overlays the bottom of the conversation: leave room for it, and stay at the bottom
  const syncSheetSpace = (): void => {
    el.style.setProperty("--sheet-h", questionBox.hidden ? "0px" : `${questionBox.offsetHeight}px`);
    el.style.setProperty("--foot-h", `${foot.offsetHeight}px`);
    if (stick) scroll.scrollTop = scroll.scrollHeight;
  };
  const sheetObserver = typeof ResizeObserver === "function" ? new ResizeObserver(syncSheetSpace) : null;
  sheetObserver?.observe(questionBox);
  sheetObserver?.observe(foot);
  if (!sheetObserver && typeof addEventListener === "function") addEventListener("resize", syncSheetSpace);

  const noteText = (): string => {
    if (startsWithBang(textarea.value)) return t("detail.bangWarn");
    if (message) return message;
    if (textarea.value.trim() !== "" && atts.length === 0 && shouldQueue(status())) return t("detail.queueNote");
    return "";
  };
  function paintNote(): void {
    const text = noteText();
    note.textContent = text;
    note.hidden = text === "";
  }

  const grow = (): void => {
    textarea.style.height = "auto";
    const cs = getComputedStyle(textarea);
    const px = (v: string): number => parseFloat(v) || 0;
    const border = px(cs.borderTopWidth) + px(cs.borderBottomWidth);
    const chrome = px(cs.paddingTop) + px(cs.paddingBottom) + border;
    // The box is border-box: scrollHeight leaves the borders out, so they are added back.
    const g = growLayout(textarea.scrollHeight + border, px(cs.lineHeight) || 22, chrome, MAX_ROWS);
    textarea.style.height = `${g.height}px`;
    textarea.style.overflowY = g.overflowY;
  };

  const paintAction = (): void => {
    const mode = composerMode(textarea.value, status(), cap(), ready() && !busy, atts.length + fileAtts.length > 0);
    const armed = mode === "stop" && confirming;
    const gate = connGate(remote ? remote.state : null);
    plusBtn.disabled = busy || !gate.composerEnabled;
    if (plusBtn.disabled) closeSheet();
    fileItem.hidden = noChatNow(noFile, ref.desktopId, remote?.sessionId ?? null);
    action.disabled = mode === "disabled";
    action.className = `roundbtn${mode === "stop" ? " roundbtn--stop" : ""}${armed ? " is-armed" : ""}`;
    action.dataset.mode = mode;
    action.setAttribute(
      "aria-label",
      mode === "stop" ? (armed ? t("detail.interruptConfirm") : t("detail.interrupt")) : t("detail.send"),
    );
    setChildren(action, icon(mode === "stop" ? "stop" : "send"));
  };

  // The type-your-own-answer field. Its elements live as long as the view, so a rebuild of the
  // options never loses the draft or the cursor.
  const fillInput = h("input", {
    class: "fillbox__input",
    type: "text",
    maxlength: String(MAX_FILL_CHARS),
    enterkeyhint: "send",
    autocomplete: "off",
    "aria-label": t("detail.fillPlaceholder"),
    placeholder: t("detail.fillPlaceholder"),
  });
  /** The draft slot of the question on screen; "" until the first peek arrives. */
  let draftKey = "";
  const fillBtn = h("button", { class: "optbtn optbtn--primary fillbox__send", type: "button" }, t("detail.fillSend"));
  const fillHint = h("p", { class: "muted fillbox__hint", role: "status" });
  const fillBox = h("div", { class: "fillbox" }, fillInput, fillBtn, fillHint);
  fillBox.hidden = true;
  sheetFoot.append(fillBox, sheetSteps);
  let fillCmd: Cmd | null = null;
  const currentFill = () =>
    noChatNow(noFill, ref.desktopId, remote?.sessionId ?? null) ? null : fillField(paneId, peek, cap(), busy, fillInput.value);
  const paintFill = (): void => {
    if (peek) {
      const k = fillDraftKey(key, peek.question);
      if (k !== draftKey) {
        draftKey = k;
        fillInput.value = fillDrafts.get(k) ?? "";
      }
    }
    const f = currentFill();
    fillBox.hidden = !f;
    fillCmd = f?.cmd ?? null;
    fillBtn.disabled = !f || f.disabled;
    const hintKey = f?.problem === "digit" ? "detail.fillDigit" : f?.problem === "bang" ? "detail.fillBang" : null;
    fillHint.hidden = hintKey === null;
    fillHint.textContent = hintKey ? t(hintKey) : "";
  };
  fillInput.addEventListener("input", () => {
    if (draftKey) fillDrafts.set(draftKey, fillInput.value);
    paintFill();
  });
  fillInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      if (fillCmd && !fillBtn.disabled) void sendFill(fillCmd);
    }
  });
  fillBtn.addEventListener("click", () => {
    if (fillCmd) void sendFill(fillCmd);
  });

  const paintOptions = (): void => {
    paintFill();
    const canRespond = capAllows(cap(), "respond");
    const choices = menuChoices(paneId, peek, canRespond, busy);
    const fillOn = currentFill() !== null;
    const multi = isMultiSelect(peek);
    // The signature includes the menu id: buttons are rebuilt (and rebound) whenever it changes.
    const steps = formSteps(paneId, peek, canRespond, busy);
    fillInput.placeholder = (fillOn && fillPlaceholderText(choices)) || t("detail.fillPlaceholder");
    const sig = JSON.stringify([choices.map((c) => c.option), peek?.menuId ?? "", canRespond, busy, peek?.question ?? [], peek?.form ?? null, fillOn, multi]);
    const q = peek?.question ?? [];
    const up = !(q.length === 0 && choices.length === 0);
    sheetState = sheetObserve(sheetState, up ? peek?.menuId || "-" : null, JSON.stringify([q, choices.map((c) => c.option.label)]), sheetEpoch);
    if (sheetState.menuId !== announced && up && !sheetState.collapsed) {
      announced = sheetState.menuId;
      sheetLive.textContent = "";
      sheetLive.textContent = t("sheet.waiting");
    } else if (!up) announced = "";
    if (sig === optionsSig) {
      applySheet();
      return;
    }
    optionsSig = sig;
    setChildren(sheetHead, ...(q.length ? questionHead(q) : []));
    setChildren(
      sheetOptions,
      ...visibleChoices(choices, fillOn).map((c) => {
        const o = c.option;
        // multi-select: a real check box (state from the terminal's `[ ]` / `[√]`) and the terminal
        // pointer as a ring; tapping sends the same `answer n` either way
        const box = multi ? parseCheckbox(o.label) : null;
        const btn = box
          ? h(
              "button",
              {
                class: `optbtn optbtn--check${o.selected ? " optbtn--pointer" : ""}`,
                type: "button",
                role: "checkbox",
                "aria-checked": String(box.checked),
                disabled: c.disabled,
                onclick: () => void answer(c),
              },
              h("span", { class: `cbox${box.checked ? " is-on" : ""}`, "aria-hidden": "true" }, box.checked ? icon("check") : null),
              h("span", { class: "optbtn__label" }, box.text),
            )
          : h(
              "button",
              {
                class: `optbtn${o.selected ? (multi ? " optbtn--pointer" : " optbtn--primary") : ""}`,
                type: "button",
                disabled: c.disabled,
                onclick: () => void answer(c),
              },
              `${o.n}. ${o.label}`,
            );
        return h(
          "div",
          { class: "option" },
          btn,
          c.note
            ? h(
                "span",
                { class: "muted" },
                t(c.note === "input" ? (multi ? "detail.fillMulti" : "detail.inputNote") : "detail.tooHighNote"),
              )
            : null,
        );
      }),
    );
    setChildren(sheetSteps, ...(steps ? formStepsRow(steps) : []));
    questionBox.hidden = !up;
    applySheet();
    const cardUp = !questionBox.hidden && !!peek && (peek.question.length > 0 || !!peek.form || peek.fill === true);
    if (paintedCard !== cardUp) {
      paintedRev = -1;
      if (!chat.hidden) paintChat();
    }
  };

  /** The question, pinned at the top of the sheet; a long one is clamped with "more". */
  const questionHead = (q: readonly string[]): HTMLElement[] => {
    const text = h("div", { class: "qsheet__q" }, ...q.map((line) => h("p", { class: "q" }, line)));
    const out: HTMLElement[] = [h("h2", { class: "qcard__label" }, t("detail.question")), text];
    if (needsClamp(q)) {
      text.classList.add("is-clamped");
      const more = h("button", { class: "qsheet__more", type: "button", "aria-expanded": "false" }, t("sheet.more"));
      more.addEventListener("click", () => {
        const on = text.classList.toggle("is-clamped");
        more.textContent = t(on ? "sheet.more" : "sheet.less");
        more.setAttribute("aria-expanded", String(!on));
      });
      out.push(more);
    }
    return out;
  };

  function applySheet(): void {
    const c = sheetState.collapsed;
    sheetPanel.hidden = c;
    sheetBar.hidden = !c;
    sheetHandle.hidden = c;
    sheetHandle.setAttribute("aria-expanded", String(!c));
    sheetHandle.setAttribute("aria-label", t(c ? "sheet.expand" : "sheet.collapse"));
    syncSheetSpace();
    questionBox.classList.toggle("is-collapsed", c);
  }
  const setSheet = (next: SheetState): void => {
    sheetState = next;
    applySheet();
    (next.collapsed ? sheetBar : sheetHandle).focus({ preventScroll: true });
  };
  sheetHandle.addEventListener("click", () => {
    if (sheetDragged) {
      sheetDragged = false;
      return;
    }
    setSheet(sheetToggle(sheetState));
  });
  sheetBar.addEventListener("click", () => setSheet(sheetExpand(sheetState)));
  {
    let startY: number | null = null;
    const drag = (el: HTMLElement): void => {
      el.addEventListener("pointerdown", (ev) => {
        sheetDragged = false; // a drag that hid its own button never gets a click to clear this
        startY = ev.clientY;
        el.setPointerCapture?.(ev.pointerId);
      });
      el.addEventListener("pointerup", (ev) => {
        if (startY === null) return;
        const g = handleGesture(ev.clientY - startY);
        startY = null;
        if (g === "collapse" || g === "expand") {
          sheetDragged = true;
          setSheet(g === "collapse" ? sheetCollapse(sheetState) : sheetExpand(sheetState));
        }
      });
      el.addEventListener("pointercancel", () => (startY = null));
    };
    drag(sheetHandle);
    drag(sheetBar);
  }

  /** The hint and the Back / Next buttons under a question form (only when `peek` reported `form`). */
  const formStepsRow = (s: NonNullable<ReturnType<typeof formSteps>>): HTMLElement[] => {
    const out: HTMLElement[] = [];
    if (s.hint) out.push(h("p", { class: "muted formhint" }, t(s.hint === "multi" ? "detail.formMulti" : "detail.formNone")));
    const btn = (label: string, cmd: Cmd | null, primary: boolean): HTMLElement | null =>
      cmd ? h("button", { class: `optbtn formstep${primary ? " optbtn--primary" : " formstep--ghost"}`, type: "button", disabled: s.disabled, onclick: () => void formStep(cmd) }, label) : null;
    const back = btn(t("detail.formBack"), s.back, false);
    const next = btn(t("detail.formNext"), s.next, true);
    if (back || next) out.push(h("div", { class: "formsteps" }, ...(back ? [back] : []), ...(next ? [next] : [])));
    return out;
  };

  const pref = (): Pref => viewPref.get(key) ?? "conversation";
  const wantsChat = (): boolean => pref() === "conversation" && !conv.unsupported;
  /** What fills the scroll area: the conversation, the terminal text, or a wait for the first reply. */
  const bodyMode = (): "chat" | "screen" | "loading" => {
    if (!wantsChat()) return "screen";
    if (conv.loaded) return conv.conv !== "" ? "chat" : "screen";
    return fallsBackToScreen(conv) ? "screen" : "loading";
  };

  const imagesSig = (it: ChatItem): string => (it.images ?? []).map((i) => `${i.id}:${i.type}:${i.size}`).join(",");
  const messageEl = (it: ChatItem): HTMLElement => {
    const sig = `${it.text}\u0000${imagesSig(it)}`;
    const hit = cache.get(it.id);
    if (hit && hit.sig === sig) return hit.el;
    // a message that is only pictures shows only the tiles
    const body = it.images?.length && it.text.trim() === "" ? null : renderMarkdown(it.text);
    const el = h("div", { class: `msg msg--${it.role}` }, body, pictures.tilesFor(it));
    cache.set(it.id, { sig, el });
    return el;
  };
  /** A collapsible row of at least 44 px: chevron + text, a spinner while it runs; open shows the whole line. */
  const toolRow = (text: string, key: string, running: boolean, body?: () => HTMLElement[]): HTMLElement => {
    const head = h("button", { class: "toolrow__head", type: "button", "aria-expanded": String(openTools.has(key)) });
    const row = h("div", { class: `toolrow${openTools.has(key) ? " is-open" : ""}` }, head);
    head.append(icon("chevron"), h("span", { class: "toolrow__text" }, text));
    if (running) head.append(h("span", { class: "dots dots--sm", role: "img", "aria-label": t("tool.running") }, h("i"), h("i"), h("i")));
    if (body) row.append(h("div", { class: "toolrow__body" }, ...body()));
    head.addEventListener("click", () => {
      openTools = toggleOpen(openTools, key);
      const on = openTools.has(key);
      row.classList.toggle("is-open", on);
      head.setAttribute("aria-expanded", String(on));
    });
    return row;
  };
  const toolEl = (list: ChatItem[], runningId: string | null): HTMLElement => {
    const named = list.filter((it) => it.text !== "");
    let chips: HTMLElement | null = null;
    if (named.length === 1) {
      chips = toolRow(named[0]!.text, itemKey(named[0]!.id), named[0]!.id === runningId);
    } else if (named.length > 1) {
      chips = toolRow(
        t("detail.toolCalls", { n: named.length }),
        groupKey(list[0]!.id),
        named.some((it) => it.id === runningId),
        () => named.map((it) => toolRow(it.text, itemKey(it.id), it.id === runningId)),
      );
    }
    // pictures a tool handed to the agent stay visible with the row collapsed: tiles below it
    const tiles = list.map((it) => pictures.tilesFor(it)).filter((x): x is HTMLElement => x !== null);
    if (tiles.length === 0 && chips) return chips;
    return h("div", { class: "msg-toolrow" }, chips, ...tiles);
  };
  const paintChat = (): void => {
    const working = status() === "working" && !conv.browsing;
    if (paintedRev !== conv.rev || paintedWorking !== working) {
      paintedRev = conv.rev;
      paintedWorking = working;
      paintedCard = !questionBox.hidden && !!peek && (peek.question.length > 0 || !!peek.form || peek.fill === true);
      const list = withoutAskPill(convItems(conv), paintedCard);
      const live = new Set(list.map((i) => i.id));
      if (shownConv !== conv.conv) {
        shownConv = conv.conv;
        cache.clear();
        shownIds = new Set();
        hidePill();
        openTools = new Set();
        pictureStore.setConv(conv.conv); // cancels downloads, revokes every picture, drops the tiles
      }
      for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
      const rows = groupRows(list);
      openTools = pruneOpen(openTools, toolKeys(rows));
      const runningId = runningToolId(rows, working);
      const fresh = shownIds.size > 0 && !anchor && !conv.browsing;
      const els = rows.map((r) => (r.kind === "msg" ? messageEl(r.item) : toolEl(r.items, runningId)));
      if (fresh) {
        rows.forEach((r, i) => {
          const first = r.kind === "msg" ? r.item.id : r.items[0]!.id;
          if (shownIds.has(first)) return;
          const e = els[i]!;
          e.classList.add("is-new");
          e.addEventListener("animationend", () => e.classList.remove("is-new"), { once: true });
        });
      }
      msgs.replaceChildren(...els);
      const lastText = list.length ? list[list.length - 1]!.text : "";
      const added = fresh ? list.filter((i) => !shownIds.has(i.id)).length : 0;
      const grew = fresh && added === 0 && lastText.length > shownLastLen && list.length > 0 && shownIds.has(list[list.length - 1]!.id);
      shownIds = live;
      shownLastLen = lastText.length;
      if (anchor) scroll.scrollTop = anchor.top + (scroll.scrollHeight - anchor.height);
      else if (fresh) {
        const d = pinDecision({ atBottom: stick, added, grew, unseen });
        unseen = d.unseen;
        if (d.pin) smoothNext = true;
        if (d.pill) newPillWrap.hidden = false;
      }
    }
    olderBtn.hidden = !conv.older;
    olderBtn.disabled = loadingOlder;
    jumpBtn.hidden = !conv.browsing;
    noneLine.hidden = itemCount(conv) > 0 || status() === "working";
    workingRow.hidden = status() !== "working" || conv.browsing;
  };

  const paintBody = (): void => {
    const mode = bodyMode();
    screen.hidden = mode !== "screen";
    chat.hidden = mode !== "chat";
    loadingLine.hidden = mode !== "loading";
    hint.hidden = !(pref() === "conversation" && conv.loaded && conv.conv === "" && !conv.unsupported);
    tooOld.hidden = !conv.unsupported;
    if (conv.unsupported) {
      const v = remote?.state.appVersion;
      const text = v ? `${t("detail.convTooOld")} (${t("ver.yMux", { v })})` : t("detail.convTooOld");
      if (tooOld.textContent !== text) tooOld.textContent = text;
    }
    const canToggle = !conv.unsupported && !(conv.loaded && conv.conv === "");
    toggle.hidden = !canToggle;
    for (const [b, p] of [
      [btnConv, "conversation"],
      [btnScreen, "screen"],
    ] as const) {
      b.setAttribute("aria-pressed", String(pref() === p));
      b.classList.toggle("is-on", pref() === p);
    }
    if (mode === "chat") paintChat();
    else {
      if (conv.loaded && conv.conv === "" && shownConv !== "") {
        // the conversation went away: its pictures and bubbles go with it
        shownConv = "";
        paintedRev = -1;
        cache.clear();
        openTools = new Set();
        pictureStore.setConv("");
      }
      const text = peek ? peek.lines.join("\n") : "";
      if (peek && text === "") screen.textContent = t("detail.empty");
      else if (screen.textContent !== text) screen.textContent = text;
    }
    if (stick && mode !== "loading") {
      const smooth = smoothNext;
      smoothNext = false;
      if (smooth) toBottom(true);
      else if (performance.now() >= pinUntil) scroll.scrollTop = scroll.scrollHeight;
    }
  };

  const setPref = (p: Pref): void => {
    viewPref.set(key, p);
    stick = true;
    hidePill();
    paint();
    void pollChat();
  };

  /** Asks the desktop for `req`; the reply is folded into `conv`. */
  async function sendChat(req: ChatRequest, older: boolean): Promise<void> {
    if (!remote) return;
    sentAt.push(performance.now());
    inflightN++;
    let ok = false;
    let softFailed = false;
    try {
      const r = await remote.request({ op: "chat", pane: paneId, ...req });
      if (destroyed) return;
      if (r.ok) {
        const page = parseChatData(r.data);
        if (page) {
          conv = applyPage(conv, req, page, Date.now());
          ok = true;
        } else {
          conv = noteFailure(conv, req);
        }
      } else if (r.code === "unknown_op") {
        markNoChat(noChat, ref.desktopId, remote.sessionId);
        conv = markUnsupported(conv);
      } else {
        // busy, a rate limit, a timeout: keep what is shown and ask the same thing again later;
        // only an unreadable page (internal) moves toward "ask the newest page"
        if (isHardFailure(r.code)) conv = noteFailure(conv, req);
        else {
          conv = noteSoftFailure(conv, Date.now());
          softFailed = true;
        }
      }
    } finally {
      inflightN--;
    }
    paint(); // uses `anchor`, so the chain's state is settled after it
    if (older && sched.active) {
      sched = ok ? afterOlderReply(sched, conv) : softFailed ? afterOlderSoftFailure(sched, conv.softFails) : idle;
      if (!sched.active) {
        endOlder();
        paint();
      }
    }
    // a long conversation comes in pages: fetch the next one at once
    const more = conv.newer && !conv.browsing && wantsChat() && catchUp < MAX_CATCH_UP;
    catchUp = more ? catchUp + 1 : 0;
    pump(more);
  }

  /** The one place that decides what goes out next (model/chatSchedule.ts); it runs whenever something settles. */
  function pump(pollWanted: boolean): void {
    if (destroyed) return;
    // a new session: ask the newest page once more, so pictures switched on or off on the computer show up
    const sid = remote?.sessionId ?? null;
    if (sid !== null && sid !== seenSession) {
      if (seenSession !== null) {
        conv = requestRefresh(conv);
        pollWanted = true;
      }
      seenSession = sid;
    }
    // a new session of this desktop (it may have been updated): ask `chat` again
    if (conv.unsupported && !noChatNow(noChat, ref.desktopId, remote?.sessionId ?? null)) {
      conv = { ...newConversation(false), rev: conv.rev + 1 };
      paintedRev = -1;
      pollWanted = true;
      paint();
    }
    if (document.hidden || !wantsChat() || !remote || !ready() || !pane()) {
      if (sched.active) {
        endOlder();
        paint();
      }
      return;
    }
    const pollReq = pollWanted ? nextRequest(conv, Date.now()) : null;
    const d = decide(sched, {
      inflight: inflightN > 0,
      throttleMs: throttleMs(sentAt, performance.now(), MAX_CHAT_PER_SEC),
      pollWanted: pollReq !== null,
      backoffMs: retryWaitMs(conv, Date.now()),
    });
    if (d.do === "wait") {
      wakePoll ||= pollWanted;
      if (!wakeTimer) {
        wakeTimer = setTimeout(() => {
          wakeTimer = null;
          const p = wakePoll;
          wakePoll = false;
          pump(p);
        }, d.ms);
      }
    } else if (d.do === "older") {
      const req = olderRequest(conv);
      if (!req) {
        endOlder();
        paint();
        return;
      }
      anchor ??= { height: scroll.scrollHeight, top: scroll.scrollTop };
      sched = sent(sched);
      void sendChat(req, true);
    } else if (d.do === "poll" && pollReq) {
      void sendChat(pollReq, false);
    }
  }

  const pollChat = (): void => pump(true);

  /** The older chain is over, whichever way: nothing pending, button free, scroll anchor dropped. */
  function endOlder(): void {
    sched = idle;
    loadingOlder = false;
    anchor = null;
  }

  function loadOlder(): void {
    if (sched.active || !olderRequest(conv)) return;
    stick = false;
    sched = tap(sched);
    loadingOlder = true;
    paintChat();
    pump(false);
  }

  function jumpToLatest(): void {
    endOlder();
    conv = jumpLatest(conv);
    stick = true;
    hidePill();
    paint();
    // at once, even with an older request in flight: its late reply is ignored (conv.resync)
    if (remote && ready() && pane() && wantsChat() && !document.hidden) void sendChat({}, false);
    else pollChat();
  }

  const paint = (): void => {
    const p = pane();
    // the agent started, finished or changed: an empty conversation may have appeared
    const st = status();
    if (lastStatus === "waiting" && st !== "waiting") sheetEpoch++;
    lastStatus = st;
    const sig = `${st}|${p?.kind ?? ""}`;
    if (sig !== paneSig) {
      if (paneSig !== "") conv = kick(conv);
      paneSig = sig;
    }
    title.textContent = p?.title || t("list.untitled");
    const name = remote ? computerName(desktopName(remote.state.session?.name, ctx.fleet.get(ref.desktopId)?.pairing.desktopName ?? "")) : "";
    const since = p && p.since_ms > 0 ? ` ${formatSince(p.since_ms, Date.now(), currentLang())}` : "";
    subText.textContent = [`${statusText(status())}${since}`, name].filter((s) => s !== "").join(" · ");
    const m = remote?.state.manager;
    mgrBadge.hidden = !(m && m.pane === paneId && (m.state === "on" || m.state === "starting"));
    const aSig = `${p?.account ?? ""}|${p?.accountColor ?? ""}`;
    if (aSig !== acctSig) {
      acctSig = aSig;
      acct.replaceChildren(...(p ? [accountBadge(p)] : []).filter((b): b is HTMLElement => b !== null));
    }
    // offline: a pinned banner (with Retry) and a composer that says why it is off
    const gate = connGate(remote ? remote.state : null);
    const bannerText = remote ? (gate.banner ? t(gate.banner) : "") : t("detail.gone");
    if (connText.textContent !== bannerText) connText.textContent = bannerText;
    connBar.hidden = bannerText === "";
    connRetry.hidden = !gate.canRetry;
    const ph = !gate.composerEnabled && bannerText ? bannerText : t("detail.placeholder", { name: p?.kind || p?.title || t("list.untitled") });
    if (ph !== placeholder) {
      placeholder = ph;
      textarea.placeholder = ph;
    }
    // read-only, not disabled: a brief reconnect must not drop the keyboard or an IME composition
    textarea.readOnly = !gate.composerEnabled;
    textarea.setAttribute("aria-disabled", String(!gate.composerEnabled));
    gone.hidden = !(remote?.state.panes && !p);

    paintBody();

    const access = composerAccess(cap());
    form.hidden = !(access === "full" || access === null);
    accessLine.hidden = access === "full" || access === null;
    accessLine.textContent = access === "answer" ? t("detail.answerOnly") : access === "view" ? t("detail.viewOnly") : "";
    paintAttach();
    paintAction();
    paintLinks();
    paintOptions();
    paintNote();
  };

  async function pollNow(): Promise<void> {
    void pollChat();
    await pollPeek();
  }

  async function pollPeek(): Promise<void> {
    if (destroyed || inflight || document.hidden || !remote || !ready() || !pane()) return;
    inflight = true;
    try {
      const r = await remote.request({ op: "peek", pane: paneId, lines: PEEK_LINES });
      if (destroyed) return;
      if (r.ok) {
        const p = parsePeekData(r.data);
        if (p) peek = p;
      } else if (!peek && r.code !== "session_changed") {
        // A poll that could not be settled is just "no answer"; the write-outcome words are not for it.
        say(errorText(SETTLED_CODES.includes(r.code) ? "timeout" : r.code));
      }
    } finally {
      inflight = false;
    }
    paint();
  }

  /**
   * The state of a running or finished action, shown ONCE: on the sent bubble while that bubble
   * is the action's own and visible, else in the note. `final` starts the bubble's fade.
   */
  function report(text: string, final: boolean): void {
    if (reportTarget(bubbleOwned, !bubble.hidden) === "bubble") {
      const s = bubble.querySelector(".bubble__state");
      if (s) s.textContent = text;
      if (final && mayFade(sendState())) settleBubble();
      message = "";
      paintNote();
    } else {
      say(text);
    }
  }

  async function act(run: (progress: (text: string) => void) => Promise<string>, ownsBubble = false): Promise<void> {
    if (busy) return;
    busy = true;
    bubbleOwned = ownsBubble;
    report(t("res.sending"), false);
    paint();
    try {
      report(await run((text) => report(text, false)), true);
    } finally {
      busy = false;
      bubbleOwned = false;
      paint();
      pictureStore.wake(); // pictures waited for the write to settle
    }
    void pollNow();
  }

  const answer = (c: Choice): Promise<void> =>
    act(async (progress) => {
      if (!c.cmd || !remote) return t("res.failed");
      const parse = (r: ReplyResult): string => resultText(r, r.ok ? parseResultData(r.data, ["sent", "stale", "gone", "failed"]) : null);
      const r = await remote.request(c.cmd, { onUnconfirmed: () => progress(t("res.unconfirmed")), onLate: (l) => report(parse(l), true) });
      sheetEpoch++; // whatever follows is a new prompt, even if it reads the same
      return parse(r);
    });

  const formStep = (cmd: Cmd): Promise<void> =>
    act(async (progress) => {
      if (!remote) return t("res.failed");
      const parse = (r: ReplyResult): string => resultText(r, r.ok ? parseResultData(r.data, ["sent", "stale", "gone", "failed"]) : null);
      const r = await remote.request(cmd, { onUnconfirmed: () => progress(t("res.unconfirmed")), onLate: (l) => report(parse(l), true) });
      // the screen changes a moment after the key: look again soon
      if (r.ok && parseResultData(r.data, ["sent"]) === "sent") {
        const tm = setTimeout(() => {
          kickTimers.delete(tm);
          if (!destroyed) void pollPeek();
        }, 300);
        kickTimers.add(tm);
      }
      return parse(r);
    });

  const sendFill = (cmd: Cmd): Promise<void> =>
    act(async (progress) => {
      if (!remote) return t("res.failed");
      const sentKey = draftKey;
      const parse = (r: ReplyResult): string => {
        if (!r.ok) {
          if (r.code === "unknown_op") {
            markNoChat(noFill, ref.desktopId, remote.sessionId);
            return t("detail.fillOld");
          }
          return resultText(r, null);
        }
        switch (parseFillReply(r.data)) {
          case "sent":
            return t("res.sent");
          case "typed":
            return t("detail.fillTyped");
          case "stale":
            return t("detail.fillStale");
          case "failed":
            return t("detail.fillFailed");
          case "refused":
            return t("res.refused");
          case "gone":
            return t("res.gone");
          default:
            return t("res.failed");
        }
      };
      const r = await remote.request(cmd, { onUnconfirmed: () => progress(t("res.unconfirmed")), onLate: (l) => report(parse(l), true) });
      const result = r.ok ? parseFillReply(r.data) : null;
      if (result === "sent") {
        fillDrafts.delete(sentKey);
        if (draftKey === sentKey) fillInput.value = "";
      }
      // the screen changes a moment after the keys: look again soon
      if (result === "sent" || result === "stale") {
        const tm = setTimeout(() => {
          kickTimers.delete(tm);
          if (!destroyed) void pollPeek();
        }, 300);
        kickTimers.add(tm);
      }
      return parse(r);
    });

  const showBubble = (text: string, state: string): void => {
    if (bubbleTimer) clearTimeout(bubbleTimer);
    if (fadeTimer) clearTimeout(fadeTimer);
    bubble.hidden = false;
    bubble.classList.remove("bubble--fade");
    setChildren(
      bubble,
      h("span", { class: "bubble__text" }, text.length > 400 ? `${text.slice(0, 400)}…` : text),
      h("span", { class: "bubble__row" }, h("span", { class: "bubble__state" }, state), retryBtn),
    );
    stick = true;
    scroll.scrollTop = scroll.scrollHeight;
  };
  /** The sent message's own state (sending / sent / queued / unsure / failed) from the prompt's result codes. */
  const setSend = (id: number, ev: SendEvent): void => {
    sendTrack = trackSend(sendTrack, id, ev);
    bubble.dataset.state = sendState() ?? "";
    retryBtn.hidden = !offersRetry(sendState());
  };
  // Retry never sends again by itself: it puts the text back in the composer for the user to send.
  retryBtn.addEventListener("click", () => {
    // typing is never overwritten and the failed text is never dropped: it is added to what is there
    textarea.value = refillComposer(textarea.value, sentText);
    grow();
    if (bubbleTimer) clearTimeout(bubbleTimer);
    bubble.hidden = true;
    sendTrack = null;
    paintAction();
    paintNote();
    textarea.focus();
  });
  /** The result is final: let the bubble fade out after a few seconds. */
  const settleBubble = (): void => {
    if (bubbleTimer) clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => {
      bubble.classList.add("bubble--fade");
      fadeTimer = setTimeout(() => {
        bubble.hidden = true;
      }, FADE_MS);
    }, BUBBLE_MS);
  };

  const resetConfirm = (): void => {
    confirming = false;
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = null;
    if (!destroyed) {
      paintAction();
      if (message === t("detail.interruptConfirm")) say("");
    }
  };

  function paintAttach(): void {
    strip.hidden = atts.length + fileAtts.length === 0 || form.hidden;
    strip.replaceChildren(...atts.map((a) => a.el), ...fileAtts.map((a) => a.el), cancelBtn);
    cancelBtn.hidden = !uploading;
    for (const a of atts) {
      a.xBtn.disabled = busy;
      a.el.classList.toggle("is-failed", a.failed);
      a.pctEl.hidden = !uploading || a.done !== null;
    }
    for (const a of fileAtts) {
      a.xBtn.disabled = busy;
      a.el.classList.toggle("is-failed", a.failed);
      a.el.classList.toggle("is-done", a.done !== null);
      a.barEl.hidden = !uploading || a.done !== null || a.sha256 === null;
    }
  }

  function dropAttachment(a: Attachment): void {
    URL.revokeObjectURL(a.url);
    atts.splice(atts.indexOf(a), 1);
  }

  function clearAttachments(): void {
    for (const a of atts) URL.revokeObjectURL(a.url);
    atts.length = 0;
    for (const a of fileAtts) a.dropped = true;
    fileAtts.length = 0;
  }

  function dropFile(a: FileAtt): void {
    a.dropped = true;
    const i = fileAtts.indexOf(a);
    if (i >= 0) fileAtts.splice(i, 1);
  }

  /** The picked files: pictures take the picture path, everything else is read (hashed) here and uploaded as a file on send. */
  async function addPicked(picked: File[]): Promise<void> {
    const pictures = picked.filter(isPicturePick);
    if (pictures.length) await addFiles(pictures);
    for (const f of picked) {
      if (isPicturePick(f)) continue;
      if (destroyed) return;
      if (noChatNow(noFile, ref.desktopId, remote?.sessionId ?? null)) {
        say(t("file.old"));
        break;
      }
      if (fileAtts.length >= MAX_PROMPT_FILES) {
        say(t("file.max"));
        break;
      }
      if (f.size < 1) {
        say(t("file.bad"));
        continue;
      }
      if (f.size > FILE_SIZE_MAX) {
        say(t("file.tooBig"));
        continue;
      }
      const stateEl = h("span", { class: "fchip__state" }, t("file.preparing", { name: "" }).replace(/\s*…$/, "…"));
      const fillEl = h("div", { class: "fchip__fill" });
      const barEl = h("div", { class: "fchip__bar", role: "presentation" }, fillEl);
      barEl.hidden = true;
      const xBtn = h("button", { class: "fchip__x", type: "button", "aria-label": t("file.remove") }, icon("close"));
      const a: FileAtt = {
        file: f,
        name: sentName(f.name),
        sha256: null,
        fileId: null,
        done: null,
        failed: false,
        dropped: false,
        el: h("div", { class: "fchip" }, h("span", { class: "fchip__name", title: sentName(f.name) }, clipMiddle(sentName(f.name))), h("span", { class: "fchip__size" }, formatSize(f.size)), stateEl, xBtn, barEl),
        stateEl,
        fillEl,
        barEl,
        xBtn,
      };
      xBtn.addEventListener("click", () => {
        if (busy) return;
        dropFile(a);
        paintAttach();
        paintAction();
        paintNote();
      });
      fileAtts.push(a);
      message = t("file.keepsMetadata");
      addsRunning++;
      paintAttach();
      paintAction();
      paintNote();
      // read in 4 MiB slices (never the whole file at once); the hash must be known before part 0 goes out
      stateEl.textContent = t("file.preparing", { name: clipMiddle(f.name, 20) });
      let sha: string | null = null;
      try {
        sha = await hashSliceable(f, () => a.dropped || destroyed, (done, total) => {
          stateEl.textContent = `${t("file.preparing", { name: clipMiddle(f.name, 20) })} ${Math.floor((done * 100) / total)}%`;
        });
      } catch {
        sha = null;
      }
      addsRunning--;
      if (destroyed) return;
      if (sha === null) {
        if (!a.dropped) {
          dropFile(a);
          say(t("file.bad"));
        }
      } else {
        a.sha256 = sha;
        stateEl.textContent = "";
      }
      paintAttach();
      paintAction();
      paintNote();
    }
  }

  /** Decodes, scales and shows the picked pictures; one that cannot be used gets a message and is not attached. */
  async function addFiles(files: File[]): Promise<void> {
    for (const f of files) {
      if (destroyed) return;
      if (atts.length + addsRunning >= MAX_PROMPT_IMAGES) {
        say(t("detail.attachMax"));
        break;
      }
      addsRunning++;
      paintAction();
      const p = await prepareImage(f);
      addsRunning--;
      if (destroyed) return;
      if (!p.ok) {
        say(t(p.why === "big" ? "detail.attachBig" : "detail.attachBad"));
        continue;
      }
      const url = URL.createObjectURL(p.blob);
      const pctEl = h("span", { class: "thumb__pct" });
      pctEl.hidden = true;
      const xBtn = h("button", { class: "thumb__x", type: "button", "aria-label": t("detail.attachRemove") }, icon("close"));
      const a: Attachment = {
        blob: p.blob,
        url,
        bytes: p.bytes,
        sha256: p.sha256,
        uploadId: null,
        done: null,
        failed: false,
        el: h("div", { class: "thumb" }, h("img", { class: "thumb__img", alt: "", src: url }), pctEl, xBtn),
        pctEl,
        xBtn,
      };
      xBtn.addEventListener("click", () => {
        if (busy) return;
        dropAttachment(a);
        paintAttach();
        paintAction();
        paintNote();
      });
      atts.push(a);
      message = "";
      paintAttach();
    }
    paintAction();
    paintNote();
  }

  /**
   * Uploads every picture that has no `done` answer of this desktop yet, one after the other.
   * Returns the first failure (the prompt is then not sent), or null when all are done.
   */
  async function uploadAll(list: Attachment[], progress: (text: string) => void): Promise<Extract<UploadOutcome, { ok: false }> | null> {
    if (!remote) return { ok: false, reason: "error", code: "no_session" };
    uploading = true;
    cancelRequested = false;
    paintAttach();
    const total = list.length;
    try {
      for (const [n, a] of list.entries()) {
        if (a.done && a.uploadId) continue;
        a.failed = false;
        a.done = null;
        // a retry of the same picture names the same id, so the desktop resumes from `next`
        a.uploadId ??= newUploadId();
        const id = a.uploadId;
        const out = await runUpload(
          { id, bytes: a.bytes, sha256: a.sha256 },
          {
            request: (cmd) => remote.request(cmd),
            pace: uploadPacer,
            sleep: sleepMs,
            cancelled: () => cancelRequested || destroyed,
            onProgress: (sent, parts) => {
              const pct = Math.floor((sent * 100) / parts);
              a.pctEl.textContent = `${pct}%`;
              progress(t("up.progress", { pct: Math.floor((n * 100 + pct) / total) }));
            },
          },
        );
        if (!out.ok) {
          if (!keepIdAfter(out)) a.uploadId = null;
          a.failed = out.reason !== "cancelled";
          return out;
        }
        a.done = out;
      }
      return null;
    } finally {
      uploading = false;
      paintAttach();
    }
  }

  /**
   * Uploads every file that has no `done` answer of this desktop yet, one after the other.
   * Returns the first failure (the prompt is then not sent), or null when all are done.
   */
  async function uploadFiles(list: FileAtt[], progress: (text: string) => void): Promise<Extract<FileOutcome, { ok: false }> | null> {
    if (!remote) return { ok: false, reason: "error", code: "no_session" };
    uploading = true;
    cancelRequested = false;
    paintAttach();
    // a phone stops a page in the background: keep the screen on while a big file goes up
    let lock: { release: () => Promise<void> } | null = null;
    if (list.some((a) => a.file.size > 8 * 1024 * 1024) && "wakeLock" in navigator) {
      try {
        lock = await navigator.wakeLock.request("screen");
      } catch {
        lock = null;
      }
    }
    try {
      for (const [n, a] of list.entries()) {
        if (a.done && a.fileId) continue;
        if (a.sha256 === null) return { ok: false, reason: "error", code: "not_ready" };
        a.failed = false;
        a.done = null;
        // a retry of the same file names the same id, so the desktop resumes from `next`
        a.fileId ??= newUploadId();
        const sha256 = a.sha256;
        const out = await runFileUpload(
          { id: a.fileId, file: a.file, name: a.name, sha256 },
          {
            request: (cmd) => remote.request(cmd),
            pace: uploadPacer,
            sleep: sleepMs,
            cancelled: () => cancelRequested || destroyed,
            onProgress: (sent, parts) => {
              const pct = Math.floor((sent * 100) / parts);
              a.fillEl.style.width = `${pct}%`;
              a.stateEl.textContent = `${pct}%`;
              progress(t("file.progress", { name: clipMiddle(a.name, 20), pct: Math.floor((n * 100 + pct) / list.length) }));
            },
          },
        );
        if (!out.ok) {
          if (out.reason === "unsupported") markNoChat(noFile, ref.desktopId, remote.sessionId ?? null);
          if (!keepFileIdAfter(out)) a.fileId = null;
          // a file the desktop refused or dropped is not retried by the next send: its chip goes
          if (out.reason === "refused" || out.reason === "invalid") dropFile(a);
          a.failed = out.reason !== "cancelled";
          return out;
        }
        a.done = out;
        a.stateEl.textContent = "";
      }
      return null;
    } finally {
      uploading = false;
      void lock?.release().catch(() => undefined);
      paintAttach();
    }
  }

  const send = (): void => {
    const text = textarea.value;
    const images = atts.slice();
    const files = fileAtts.slice();
    const hasImages = images.length > 0;
    const hasAttach = hasImages || files.length > 0;
    if ((!text.trim() && !hasAttach) || addsRunning > 0 || !remote || composerMode(text, status(), cap(), ready() && !busy, hasAttach) !== "send") return;
    const queue = shouldQueue(status());
    showBubble(text || t("detail.attach"), t("res.sending"));
    sentText = text;
    const id = ++sendSeq;
    setSend(id, { kind: "start" });
    // stopped before the prompt went out: the message failed with this line
    const stopped = (line: string): string => {
      setSend(id, { kind: "stopped" });
      return line;
    };
    void act(async (progress) => {
      if (hasImages) {
        const fail = await uploadAll(images, progress);
        if (fail) return stopped(uploadFailText(fail));
        if (!images.every((a) => a.done !== null && a.uploadId !== null)) return stopped(t("res.failed"));
      }
      if (files.length > 0) {
        const fail = await uploadFiles(files, progress);
        if (fail) return stopped(fileFailText(fail));
        if (!files.every((a) => a.done !== null && a.fileId !== null)) return stopped(t("res.failed"));
      }
      const ids = images.flatMap((a) => (a.uploadId ? [a.uploadId] : []));
      const fileIds = files.flatMap((a) => (a.fileId ? [a.fileId] : []));
      const r = await remote.request(promptCmd(paneId, text, queue, ids, fileIds), {
        onUnconfirmed: () => progress(t("res.unconfirmed")),
        onLate: (l) => {
          if (id !== sendSeq) return; // a newer send owns the bubble now
          setSend(id, { kind: "reply", r: l, result: l.ok ? parseResultData(l.data, PROMPT_RESULTS) : null });
          report(resultText(l, l.ok ? parseResultData(l.data, PROMPT_RESULTS) : null), true);
        },
      });
      const result = r.ok ? parseResultData(r.data, PROMPT_RESULTS) : null;
      setSend(id, { kind: "reply", r, result });
      const fate = afterPrompt(r, result);
      if (fate.ids === "forget") {
        // an upload id is single use: the next send uploads the pictures and files again
        for (const a of images) {
          a.uploadId = null;
          a.done = null;
        }
        for (const a of files) {
          a.fileId = null;
          a.done = null;
        }
      }
      if (fate.consumed) {
        textarea.value = "";
        grow();
        clearAttachments();
      }
      return resultText(r, result);
    }, true).then(kickChat);
  };

  anyInput.addEventListener("change", () => {
    const picked = [...(anyInput.files ?? [])];
    anyInput.value = "";
    void addPicked(picked);
  });
  fileInput.addEventListener("change", () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    void addFiles(files);
  });
  cancelBtn.addEventListener("click", () => {
    cancelRequested = true;
  });
  connRetry.addEventListener("click", () => remote?.reconnectNow());
  plusBtn.addEventListener("click", () => {
    if (busy || plusBtn.disabled) return;
    sheet.hidden = !sheet.hidden;
    plusBtn.setAttribute("aria-expanded", String(!sheet.hidden));
    if (!sheet.hidden) sheetButtons()[0]?.focus();
  });
  const onDocPointer = (ev: Event): void => {
    if (!sheet.hidden && ev.target instanceof Node && !sheet.contains(ev.target) && !plusBtn.contains(ev.target)) closeSheet();
  };
  const onDocKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape" && !sheet.hidden) {
      closeSheet();
      plusBtn.focus();
    } else if (ev.key === "Escape" && !questionBox.hidden && !sheetState.collapsed && !ev.defaultPrevented && !(ev.target instanceof HTMLTextAreaElement)) {
      // collapses the sheet; answers nothing
      setSheet(sheetCollapse(sheetState));
    }
  };
  document.addEventListener("pointerdown", onDocPointer);
  document.addEventListener("keydown", onDocKey);
  cameraInput.addEventListener("change", () => {
    const files = [...(cameraInput.files ?? [])];
    cameraInput.value = "";
    void addFiles(files);
  });

  /** The sent prompt shows up in the transcript a moment later: ask a few times, soon. */
  function kickChat(): void {
    if (destroyed) return;
    conv = kick(conv);
    for (const ms of KICK_MS) {
      const tm = setTimeout(() => {
        kickTimers.delete(tm);
        void pollChat();
      }, ms);
      kickTimers.add(tm);
    }
  }

  function paintLinks(): void {
    const b = linkButtons({
      pane: pane(),
      cap: cap(),
      ready: ready(),
      busy,
      text: textarea.value,
      unsupported: noChatNow(noLink, ref.desktopId, remote?.sessionId ?? null),
    });
    startLinkBtn.hidden = b.start === "hidden";
    startLinkBtn.disabled = b.start === "disabled";
    stopLinkBtn.hidden = b.stop === "hidden";
    stopLinkBtn.disabled = b.stop === "disabled";
    linkbar.hidden = startLinkBtn.hidden && stopLinkBtn.hidden;
  }

  const link = (action: "start" | "stop"): void => {
    if (!remote) return;
    const text = textarea.value;
    if (action === "start" && (!text.trim() || startsWithBang(text))) return;
    const cmd = action === "start" ? ({ op: "link", pane: paneId, action, text } as const) : ({ op: "link", pane: paneId, action } as const);
    void act(async (progress) => {
      const parse = (r: ReplyResult): string => {
        if (!r.ok && r.code === "unknown_op") {
          markNoChat(noLink, ref.desktopId, remote.sessionId);
          return t("detail.linkTooOld");
        }
        return resultText(r, r.ok ? parseResultData(r.data, LINK_RESULTS) : null);
      };
      const r = await remote.request(cmd, { onUnconfirmed: () => progress(t("res.unconfirmed")), onLate: (l) => report(parse(l), true) });
      if (r.ok && action === "start" && parseResultData(r.data, LINK_RESULTS) === "started") {
        textarea.value = "";
        grow();
      }
      return parse(r);
    });
  };
  startLinkBtn.addEventListener("click", () => link("start"));
  stopLinkBtn.addEventListener("click", () => link("stop"));

  const stop = (): void => {
    if (!remote) return;
    if (!confirming) {
      confirming = true;
      paintAction();
      say(t("detail.interruptConfirm"));
      confirmTimer = setTimeout(resetConfirm, CONFIRM_MS);
      return;
    }
    resetConfirm();
    void act(async (progress) => {
      const parse = (r: ReplyResult): string => resultText(r, r.ok ? parseResultData(r.data, ["sent", "gone", "failed"]) : null);
      const r = await remote.request(
        { op: "interrupt", pane: paneId },
        { onUnconfirmed: () => progress(t("res.unconfirmed")), onLate: (l) => report(parse(l), true) },
      );
      return parse(r);
    });
  };

  action.addEventListener("click", () => {
    if (action.dataset.mode === "stop") stop();
    else send();
  });
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    send();
  });
  textarea.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      send();
    }
  });
  textarea.addEventListener("input", () => {
    message = "";
    grow();
    paintAction();
    paintLinks();
    paintNote();
  });

  paint();
  const unsub = ctx.fleet.subscribe(() => {
    paint();
    void pollNow();
    pictureStore.wake();
  });
  void pollNow();
  // the chat polls once a second while the agent works, every two otherwise (backs off on busy);
  // the screen / status poll keeps its own two-second beat
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let peekTimer: ReturnType<typeof setTimeout> | null = null;
  // neither loop runs while the page is hidden; onVisible restarts them
  const loop = (): void => {
    pollTimer = null;
    if (destroyed || document.hidden) return;
    void pollChat();
    pollTimer = setTimeout(loop, chatPollMs({ status: status(), softFails: conv.softFails, hidden: false }));
  };
  const peekLoop = (): void => {
    peekTimer = null;
    if (destroyed || document.hidden) return;
    void pollPeek();
    peekTimer = setTimeout(peekLoop, POLL_MS);
  };
  pollTimer = setTimeout(loop, POLL_MS);
  peekTimer = setTimeout(peekLoop, POLL_MS);
  const sinceTimer = setInterval(() => {
    if (!remote || !isOnline(remote.state)) return;
    paint();
    pictureStore.wake();
  }, 1000);
  const onVisible = (): void => {
    if (!document.hidden) {
      void pollNow();
      pictureStore.wake();
      if (!pollTimer) pollTimer = setTimeout(loop, chatPollMs({ status: status(), softFails: conv.softFails, hidden: false }));
      if (!peekTimer) peekTimer = setTimeout(peekLoop, POLL_MS);
    }
  };
  document.addEventListener("visibilitychange", onVisible);

  return {
    el,
    destroy: () => {
      destroyed = true;
      cancelRequested = true;
      clearAttachments();
      pictures.dispose(); // closes the viewer, then the store revokes every object URL
      pictureStore.dispose();
      unsub();
      if (pollTimer) clearTimeout(pollTimer);
      sheetObserver?.disconnect();
      removeEventListener("resize", syncSheetSpace);
      if (peekTimer) clearTimeout(peekTimer);
      clearInterval(sinceTimer);
      for (const tm of [confirmTimer, bubbleTimer, fadeTimer, wakeTimer, ...kickTimers]) if (tm) clearTimeout(tm);
      kickTimers.clear();
      wakeTimer = null;
      openTools = new Set();
      cache.clear();
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("pointerdown", onDocPointer);
      document.removeEventListener("keydown", onDocKey);
    },
  };
}
