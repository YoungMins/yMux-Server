// Message builders and defensive parsers (PROTOCOL.md sections 3-6).
// Parsers never throw: anything of the wrong shape yields null / is dropped.
import { cleanBlock, cleanText } from "./clean";
import { b64uDecode, isUuid } from "./encoding";

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 256 * 1024;
export const MAX_PROMPT_CHARS = 16000;
/** The desktop refuses a command plaintext over 64 KiB (PROTOCOL.md 5.1). */
export const MAX_CMD_BYTES = 64 * 1024;
/** ...except a `file` part, whose plaintext may be 136 KiB (PROTOCOL.md 5.1). */
export const MAX_FILE_CMD_BYTES = 136 * 1024;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MENU_ID_RE =/^[A-Za-z0-9_-]{1,32}$/;
/** Highest option number the desktop will type (PROTOCOL.md 5.2). */
export const MAX_ANSWER_N = 9;
/** Longest text a `fill` carries (PROTOCOL.md 5.2). */
export const MAX_FILL_CHARS = 500;
/** Results of the `fill` op (`refused` only from the desktop's `!` rule). */
export const FILL_RESULTS = ["sent", "typed", "stale", "gone", "failed", "refused"] as const;
export type FillResult = (typeof FILL_RESULTS)[number];

/** A `fill` reply's result word, or null when the reply is not one of the allowed shapes. */
export function parseFillReply(data: unknown): FillResult | null {
  const r = parseResultData(data, FILL_RESULTS);
  return r === null ? null : (r as FillResult);
}

export type Cap = "view" | "respond" | "prompt";
export type PaneStatus = "working" | "waiting" | "done" | "idle" | "none";

const CAP_RANK: Record<Cap, number> = { view: 0, respond: 1, prompt: 2 };
const STATUSES: readonly string[] = ["working", "waiting", "done", "idle", "none"];

export function capAllows(cap: Cap | null | undefined, needed: Cap): boolean {
  return !!cap && CAP_RANK[cap] >= CAP_RANK[needed];
}

export interface Pane {
  pane: string;
  ws: string;
  title: string;
  kind: string;
  status: PaneStatus;
  since_ms: number;
  queued: number;
  /** Account profile the pane's agent runs under; absent when none (PROTOCOL.md 5.2). */
  account?: string;
  /** "#rrggbb" of that account; absent when none or not a valid colour. */
  accountColor?: string;
  /** Link conversations the pane is part of (PROTOCOL.md 5.2); absent from an older desktop. */
  links?: { out: number; active: boolean };
}
export interface MenuOption {
  n: number;
  label: string;
  selected: boolean;
  input: boolean;
}
export interface Peek {
  lines: string[];
  menu: MenuOption[];
  /** Names one appearance of one menu; "" when there is none. An answer must echo it. */
  menuId: string;
  question: string[];
  blocked: string | null;
  status: PaneStatus;
  /** Present only when the desktop sees a question form: which steps it would accept now (PROTOCOL.md 5.2). */
  form?: { next: boolean; back: boolean };
  /** True only when the desktop would accept a `fill` now (PROTOCOL.md 5.2); absent otherwise and from an older desktop. */
  fill?: true;
}

export type ChatRole = "user" | "assistant" | "tool";
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
/** A picture that is part of the conversation (descriptor only; the bytes come from `image`). */
export interface ImageRef {
  id: string;
  type: ImageType;
  size: number;
}
export interface ChatItem {
  id: string;
  role: ChatRole;
  text: string;
  /** Epoch ms; 0 when unknown. */
  ts: number;
  /** Present only when the desktop lists pictures for this item. */
  images?: ImageRef[];
}
/** One `chat` reply. `conv === ""` is the empty form (no conversation to show). */
export interface ChatPage {
  conv: string;
  agent: "claude" | "codex" | "agy" | "";
  items: ChatItem[];
  start: number;
  end: number;
  older: boolean;
  newer: boolean;
}

export type Cmd =
  | { op: "list" }
  | { op: "peek"; pane: string; lines: number }
  | { op: "chat"; pane: string; conv?: string; after?: number; before?: number }
  | { op: "image"; pane: string; conv: string; id: string; part: number }
  | { op: "answer"; pane: string; n: number; label: string; menu_id: string }
  | { op: "form"; pane: string; menu_id: string; action: "next" | "back" }
  | { op: "fill"; pane: string; menu_id: string; text: string }
  | { op: "interrupt"; pane: string }
  | { op: "prompt"; pane: string; text: string; queue: boolean; images?: string[]; files?: string[] }
  | { op: "link"; pane: string; action: "start"; text: string }
  | { op: "link"; pane: string; action: "stop" }
  | { op: "manager"; action: "start"; resume: boolean }
  | { op: "manager"; action: "stop" | "stop_all" }
  | { op: "upload"; upload: string; idx: number; size: number; sha256: string; data: string }
  | { op: "file"; file: string; idx: number; size: number; sha256: string; name: string; data: string }
  | { op: "file"; file: string; cancel: true };

/** Pictures attached to a prompt (PROTOCOL.md 5.2, `upload`): parts, limits and ids. */
/** Results of the `link` op (PROTOCOL.md 5.2). */
export const LINK_RESULTS = ["started", "stopped", "none", "busy", "gone", "failed", "refused"] as const;

/** Results of the `manager` op, per action (PROTOCOL.md 5.2). */
export const MANAGER_START_RESULTS = ["starting", "already", "off", "tracking", "no_root"] as const;
export const MANAGER_STOP_RESULTS = ["stopped", "none", "failed"] as const;
/** `stop_all` never answers `failed`. */
export const MANAGER_STOP_ALL_RESULTS = ["stopped", "none"] as const;

export const MANAGER_STATES = ["off", "starting", "on", "failed"] as const;
export const MANAGER_AGENTS = ["claude", "codex"] as const;
export const MANAGER_ERRORS = ["tracking", "agent_missing", "workspace_limit", "other"] as const;
/** The `manager` object of a `list` reply or a `panes` push (PROTOCOL.md 5.2); only a valid one is ever kept. */
export interface ManagerInfo {
  state: (typeof MANAGER_STATES)[number];
  /** The manager's pane; "" unless the desktop knows it (`on`, sometimes `starting`). */
  pane: string;
  agent: (typeof MANAGER_AGENTS)[number];
  allowed: boolean;
  /** Fixed word; "" unless `failed`. */
  error: (typeof MANAGER_ERRORS)[number] | "";
}

/**
 * Strict: an unknown state, agent or error word, a non-boolean `allowed`, a `pane` that is not a UUID
 * (or is set in `off` / `failed`) or an `error` outside `failed` makes the whole object null (ignored).
 * A `failed` with no error word counts as `other`.
 */
export function parseManager(v: unknown): ManagerInfo | null {
  const r = asRec(v);
  if (!r) return null;
  const state = MANAGER_STATES.find((s) => s === r.state);
  const agent = MANAGER_AGENTS.find((a) => a === r.agent);
  if (!state || !agent || typeof r.allowed !== "boolean") return null;
  const pane = r.pane === undefined || r.pane === "" ? "" : isUuid(r.pane) ? r.pane : null;
  if (pane === null || (pane !== "" && (state === "off" || state === "failed"))) return null;
  let error: ManagerInfo["error"] = "";
  if (r.error !== undefined && r.error !== "") {
    const e = MANAGER_ERRORS.find((x) => x === r.error);
    if (!e || state !== "failed") return null;
    error = e;
  } else if (state === "failed") error = "other";
  return { state, pane, agent, allowed: r.allowed, error };
}

export const UPLOAD_PART_BYTES = 32768;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_UPLOAD_PARTS = MAX_UPLOAD_BYTES / UPLOAD_PART_BYTES;
export const MAX_PROMPT_IMAGES = 4;
/** Files for a prompt (PROTOCOL.md 5.2, `file`): parts of 96 KiB, at most 200 MiB, at most 4 per prompt. */
export const FILE_PART_BYTES = 98304;
export const FILE_SIZE_MAX = 209_715_200;
export const FILE_PARTS_MAX = Math.ceil(FILE_SIZE_MAX / FILE_PART_BYTES);
export const MAX_PROMPT_FILES = 4;
export const FILE_NAME_MAX = 200;
/** b64u of one 96 KiB part: 131072 characters. */
const FILE_DATA_CHARS = Math.ceil((FILE_PART_BYTES * 4) / 3);
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const SHA256_RE = /^[A-Za-z0-9_-]{43}$/;
const B64U_RE = /^[A-Za-z0-9_-]+$/;
/** b64u of one part: 32768 bytes -> 43691 characters. */
const MAX_UPLOAD_DATA_CHARS = Math.ceil((UPLOAD_PART_BYTES * 4) / 3);

export type UploadReply =
  | { result: "more"; next: number }
  | { result: "done"; type: "image/jpeg" | "image/png"; width: number; height: number }
  | { result: "off" | "full" | "invalid" | "gone" };

/** The `data` of an `upload` reply; null for anything of the wrong shape. */
export function parseUploadReply(data: unknown): UploadReply | null {
  const r = asRec(data);
  if (!r || typeof r.result !== "string") return null;
  switch (r.result) {
    case "more":
      return typeof r.next === "number" && Number.isSafeInteger(r.next) && r.next >= 0 && r.next < MAX_UPLOAD_PARTS
        ? { result: "more", next: r.next }
        : null;
    case "done": {
      const ok = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
      return (r.type === "image/jpeg" || r.type === "image/png") && ok(r.width) && ok(r.height)
        ? { result: "done", type: r.type, width: r.width, height: r.height }
        : null;
    }
    case "off":
    case "full":
    case "invalid":
    case "gone":
      return { result: r.result };
    default:
      return null;
  }
}

export type FileReply =
  | { result: "more"; next: number }
  | { result: "done"; name: string; size: number }
  | { result: "off" | "full" | "invalid" | "gone" | "refused" };

/** The `data` of a `file` reply; null for anything of the wrong shape. */
export function parseFileReply(data: unknown): FileReply | null {
  const r = asRec(data);
  if (!r || typeof r.result !== "string") return null;
  switch (r.result) {
    case "more":
      return typeof r.next === "number" && Number.isSafeInteger(r.next) && r.next >= 0 && r.next <= FILE_PARTS_MAX
        ? { result: "more", next: r.next }
        : null;
    case "done":
      return typeof r.name === "string" &&
        typeof r.size === "number" &&
        Number.isSafeInteger(r.size) &&
        r.size >= 1 &&
        r.size <= FILE_SIZE_MAX
        ? { result: "done", name: str(r.name, 120), size: r.size }
        : null;
    case "off":
    case "full":
    case "invalid":
    case "gone":
    case "refused":
      return { result: r.result };
    default:
      return null;
  }
}

export type ReplyResult = { ok: true; data: unknown } | { ok: false; code: string };

/** Session and counter every desktop -> device body after `session` carries (5.1). */
export interface Envelope {
  session: string | null;
  n: number | null;
  /** The desktop's clock when it made the body (epoch ms); null when absent. */
  atMs: number | null;
}

/** What happened to the session this one revoked (PROTOCOL.md 5.1); null when absent or malformed. */
export interface Prev {
  session: string;
  seq: number;
}

export type Body =
  | { k: "session"; session: string; cap: Cap; name: string; open: string; nowMs: number | null; prev: Prev | null; app: string | undefined }
  | ({ k: "panes"; panes: Pane[]; manager: ManagerInfo | null } & Envelope)
  | ({ k: "reply"; re: number; result: ReplyResult; ref: string | null } & Envelope)
  | ({ k: "reopen" } & Envelope);

export type ServerFrame =
  | { t: "challenge"; nonce: string; server: string | undefined }
  | { t: "ready"; desktopId: string; desktopOnline: boolean; server: string | undefined }
  | { t: "error"; code: string }
  | { t: "pair_result"; ok: boolean }
  | { t: "pair_challenge"; body: string }
  | { t: "msg"; body: string }
  | { t: "desktop_online" }
  | { t: "desktop_offline" };

type Rec = Record<string, unknown>;

export function asRec(v: unknown): Rec | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null;
}
/** Display text: cleaned (5.2) and clipped. */
function str(v: unknown, max: number, fallback = ""): string {
  return typeof v === "string" ? cleanText(v.length > max ? v.slice(0, max) : v) : fallback;
}
/** Identifiers (session, nonce): clipped only, never altered, so equality stays exact. */
function ident(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}
function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}
function arr(v: unknown, max: number): unknown[] {
  return Array.isArray(v) ? v.slice(0, max) : [];
}

const VERSION_RE = /^[0-9A-Za-z.+-]{1,32}$/;
/** A version string the server or the desktop app announced (display only): at most 32 of `[0-9A-Za-z.+-]`, else undefined. */
export const parseVersion = (v: unknown): string | undefined => (typeof v === "string" && VERSION_RE.test(v) ? v : undefined);

export function parseJson(text: unknown): unknown {
  if (typeof text !== "string" || text.length > MAX_FRAME) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---- server frames ------------------------------------------------------

const NONCE_RE = /^[A-Za-z0-9_-]{1,256}$/;

export function parseServerFrame(text: unknown): ServerFrame | null {
  const r = asRec(parseJson(text));
  if (!r || typeof r.t !== "string") return null;
  switch (r.t) {
    case "challenge":
      return typeof r.nonce === "string" && NONCE_RE.test(r.nonce)
        ? { t: "challenge", nonce: r.nonce, server: parseVersion(r.server) }
        : null;
    case "ready":
      return { t: "ready", desktopId: str(r.desktop_id, 64), desktopOnline: r.desktop_online === true, server: parseVersion(r.server) };
    case "error":
      return { t: "error", code: str(r.code, 64, "error") };
    case "pair_result":
      return { t: "pair_result", ok: r.ok === true };
    case "pair_challenge":
      return typeof r.body === "string" ? { t: "pair_challenge", body: r.body } : null;
    case "msg":
      return typeof r.body === "string" ? { t: "msg", body: r.body } : null;
    case "desktop_online":
      return { t: "desktop_online" };
    case "desktop_offline":
      return { t: "desktop_offline" };
    default:
      return null;
  }
}

// ---- desktop bodies -----------------------------------------------------

export function parseStatus(v: unknown): PaneStatus {
  return typeof v === "string" && STATUSES.includes(v) ? (v as PaneStatus) : "none";
}

export function parsePane(v: unknown): Pane | null {
  const r = asRec(v);
  if (!r || !isUuid(r.pane)) return null;
  const account = str(r.account, 120).trim();
  const pane: Pane = {
    pane: r.pane,
    ws: str(r.ws, 200),
    title: str(r.title, 200),
    kind: str(r.kind, 40),
    status: parseStatus(r.status),
    since_ms: Math.max(0, num(r.since_ms)),
    queued: Math.max(0, num(r.queued)),
  };
  if (account) {
    pane.account = account;
    if (typeof r.account_color === "string" && COLOR_RE.test(r.account_color)) pane.accountColor = r.account_color;
  }
  const links = asRec(r.links);
  if (links && typeof links.out === "number" && Number.isSafeInteger(links.out) && links.out >= 0 && typeof links.active === "boolean") {
    pane.links = { out: Math.min(links.out, 999), active: links.active };
  }
  return pane;
}

export function parsePanes(v: unknown): Pane[] {
  const out: Pane[] = [];
  const seen = new Set<string>();
  for (const x of arr(v, 500)) {
    const p = parsePane(x);
    if (p && !seen.has(p.pane)) {
      seen.add(p.pane);
      out.push(p);
    }
  }
  return out;
}

export function parseMenuOption(v: unknown): MenuOption | null {
  const r = asRec(v);
  if (!r || typeof r.n !== "number" || !Number.isInteger(r.n)) return null;
  return { n: r.n, label: str(r.label, 400), selected: r.selected === true, input: r.input === true };
}

function strList(v: unknown, maxItems: number, maxLen: number): string[] {
  return arr(v, maxItems)
    .filter((x): x is string => typeof x === "string")
    .map((s) => cleanText(s.slice(0, maxLen)));
}

/** True when the first non-blank character is `!` (the desktop refuses such a prompt). */
export function startsWithBang(text: string): boolean {
  return text.trimStart().startsWith("!");
}

/** The `manager` object of a `list` reply; null when absent (an older desktop) or invalid. */
export function parseListManager(data: unknown): ManagerInfo | null {
  const r = asRec(data);
  return r ? parseManager(r.manager) : null;
}

export function parseListData(data: unknown): Pane[] | null {
  const r = asRec(data);
  return r && Array.isArray(r.panes) ? parsePanes(r.panes) : null;
}

export function parsePeekData(data: unknown): Peek | null {
  const r = asRec(data);
  if (!r || !Array.isArray(r.lines)) return null;
  const menu: MenuOption[] = [];
  for (const x of arr(r.menu, 50)) {
    const o = parseMenuOption(x);
    if (o) menu.push(o);
  }
  const form = asRec(r.form);
  return {
    lines: strList(r.lines, 400, 2000),
    menu,
    menuId: typeof r.menu_id === "string" && MENU_ID_RE.test(r.menu_id) ? r.menu_id : "",
    question: strList(r.question, 50, 2000),
    blocked: typeof r.blocked === "string" ? str(r.blocked, 80) : null,
    status: parseStatus(r.status),
    ...(form && typeof form.next === "boolean" && typeof form.back === "boolean" ? { form: { next: form.next, back: form.back } } : {}),
    ...(r.fill === true ? { fill: true as const } : {}),
  };
}

const CONV_RE = /^[A-Za-z0-9_-]{1,32}$/;
const ITEM_ID_RE = /^[0-9.]{1,40}$/;
export const MAX_CHAT_ITEMS = 40;
export const MAX_CHAT_TEXT = 8000;
export const MAX_TOOL_TEXT = 200;
const ROLES: readonly string[] = ["user", "assistant", "tool"];
const EMPTY_PAGE: ChatPage = { conv: "", agent: "", items: [], start: 0, end: 0, older: false, newer: false };

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Every part but the last holds exactly this many bytes of the file (PROTOCOL.md 5.2). */
export const IMAGE_PART_BYTES = 98304;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_PARTS = 256;
export const MAX_ITEM_IMAGES = 8;
const isImageType = (v: unknown): v is ImageType => typeof v === "string" && (IMAGE_TYPES as readonly string[]).includes(v);
const isImageSize = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_IMAGE_BYTES;

function parseImageRefs(v: unknown): ImageRef[] {
  const out: ImageRef[] = [];
  if (!Array.isArray(v)) return out;
  for (const x of v.slice(0, MAX_ITEM_IMAGES * 4)) {
    const r = asRec(x);
    if (!r || typeof r.id !== "string" || !ITEM_ID_RE.test(r.id) || !isImageType(r.type) || !isImageSize(r.size)) continue;
    if (out.some((o) => o.id === r.id)) continue;
    out.push({ id: r.id, type: r.type, size: r.size });
    if (out.length === MAX_ITEM_IMAGES) break;
  }
  return out;
}

function parseChatItem(v: unknown): ChatItem | null {
  const r = asRec(v);
  if (!r || typeof r.id !== "string" || !ITEM_ID_RE.test(r.id)) return null;
  if (typeof r.role !== "string" || !ROLES.includes(r.role) || typeof r.text !== "string") return null;
  const role = r.role as ChatRole;
  const text =
    role === "tool"
      ? cleanText(r.text.slice(0, MAX_TOOL_TEXT * 4)).slice(0, MAX_TOOL_TEXT)
      : cleanBlock(r.text.slice(0, MAX_CHAT_TEXT * 2)).slice(0, MAX_CHAT_TEXT);
  const ts = typeof r.ts_ms === "number" && Number.isSafeInteger(r.ts_ms) && r.ts_ms > 0 ? r.ts_ms : 0;
  const images = parseImageRefs(r.images);
  return images.length ? { id: r.id, role, text, ts, images } : { id: r.id, role, text, ts };
}

/** One part of one picture, checked against the shape rules of PROTOCOL.md 5.2. */
export interface ImagePart {
  conv: string;
  id: string;
  type: ImageType;
  size: number;
  part: number;
  parts: number;
  bytes: Uint8Array;
}

/** An `image` reply: the part, "gone", or null when it is malformed in any way. Never throws. */
export function parseImagePart(data: unknown): ImagePart | "gone" | null {
  const r = asRec(data);
  if (!r) return null;
  if (r.result === "gone") return "gone";
  if (typeof r.conv !== "string" || !CONV_RE.test(r.conv)) return null;
  if (typeof r.id !== "string" || !ITEM_ID_RE.test(r.id)) return null;
  if (!isImageType(r.type) || !isImageSize(r.size)) return null;
  const parts = Math.ceil(r.size / IMAGE_PART_BYTES);
  if (r.parts !== parts || parts > MAX_IMAGE_PARTS) return null;
  if (typeof r.part !== "number" || !Number.isSafeInteger(r.part) || r.part < 0 || r.part >= parts) return null;
  // 4 chars per 3 bytes: refuse an oversized string before decoding it
  if (typeof r.data !== "string" || r.data.length > Math.ceil((IMAGE_PART_BYTES * 4) / 3) + 4) return null;
  const bytes = b64uDecode(r.data);
  if (!bytes) return null;
  const want = r.part === parts - 1 ? r.size - IMAGE_PART_BYTES * (parts - 1) : IMAGE_PART_BYTES;
  if (bytes.length !== want) return null;
  return { conv: r.conv, id: r.id, type: r.type, size: r.size, part: r.part, parts, bytes };
}

/** A `chat` reply (PROTOCOL.md 5.2); null when it is malformed. Never throws. */
export function parseChatData(data: unknown): ChatPage | null {
  const r = asRec(data);
  if (!r || typeof r.conv !== "string") return null;
  if (r.conv === "") return { ...EMPTY_PAGE };
  if (!CONV_RE.test(r.conv)) return null;
  if (!Array.isArray(r.items) || r.items.length > MAX_CHAT_ITEMS) return null;
  if (!isPos(r.start) || !isPos(r.end) || r.start > r.end) return null;
  const items: ChatItem[] = [];
  const seen = new Set<string>();
  for (const x of r.items) {
    const it = parseChatItem(x);
    if (it && !seen.has(it.id)) {
      seen.add(it.id);
      items.push(it);
    }
  }
  return {
    conv: r.conv,
    agent: r.agent === "claude" || r.agent === "codex" || r.agent === "agy" ? r.agent : "",
    items,
    start: r.start,
    end: r.end,
    older: r.older === true,
    newer: r.newer === true,
  };
}

/** `data.result` when it is one of the allowed words, else null. */
export function parseResultData(data: unknown, allowed: readonly string[]): string | null {
  const r = asRec(data);
  return r && typeof r.result === "string" && allowed.includes(r.result) ? r.result : null;
}

function envelope(r: Rec): Envelope {
  return {
    session: ident(r.session, 200),
    n: typeof r.n === "number" && Number.isSafeInteger(r.n) ? r.n : null,
    atMs: typeof r.at_ms === "number" && Number.isFinite(r.at_ms) ? r.at_ms : null,
  };
}

function parsePrev(v: unknown): Prev | null {
  const r = asRec(v);
  if (!r) return null;
  const session = ident(r.session, 200);
  if (session === null || typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq < 0) return null;
  return { session, seq: r.seq };
}

/** `ref` of a `re:0` reply: b64u of 16 bytes. */
const REF_RE = /^[A-Za-z0-9_-]{22}$/;

export function parseBody(text: unknown): Body | null {
  const r = asRec(parseJson(text));
  if (!r || typeof r.k !== "string") return null;
  switch (r.k) {
    case "session": {
      const session = ident(r.session, 200);
      if (!session) return null;
      const cap: Cap = r.cap === "respond" || r.cap === "prompt" ? r.cap : "view";
      const nowMs = typeof r.now_ms === "number" && Number.isFinite(r.now_ms) ? r.now_ms : null;
      return {
        k: "session",
        session,
        cap,
        name: str(r.name, 120),
        open: ident(r.open, 200) ?? "",
        nowMs,
        prev: parsePrev(r.prev),
        app: parseVersion(r.app),
      };
    }
    case "panes":
      return Array.isArray(r.panes) ? { k: "panes", panes: parsePanes(r.panes), manager: parseManager(r.manager), ...envelope(r) } : null;
    case "reopen":
      return { k: "reopen", ...envelope(r) };
    case "reply": {
      if (typeof r.re !== "number" || !Number.isInteger(r.re) || r.re < 0) return null;
      if (typeof r.ok !== "boolean") return null;
      return {
        k: "reply",
        re: r.re,
        result: r.ok ? { ok: true, data: r.data } : { ok: false, code: str(r.code, 64, "failed") },
        ref: typeof r.ref === "string" && REF_RE.test(r.ref) ? r.ref : null,
        ...envelope(r),
      };
    }
    default:
      return null;
  }
}

// ---- builders -----------------------------------------------------------

/** Returns an error code when the command must not be sent, else null. */
export function validateCmd(cmd: Cmd): string | null {
  switch (cmd.op) {
    case "list":
      return null;
    case "peek":
      return isUuid(cmd.pane) && Number.isInteger(cmd.lines) && cmd.lines >= 1 && cmd.lines <= 200
        ? null
        : "bad_request";
    case "chat": {
      if (!isUuid(cmd.pane)) return "bad_request";
      const hasAfter = cmd.after !== undefined;
      const hasBefore = cmd.before !== undefined;
      if (cmd.conv === undefined) return hasAfter || hasBefore ? "bad_request" : null;
      if (!CONV_RE.test(cmd.conv) || (hasAfter && hasBefore)) return "bad_request";
      if (hasAfter && !isPos(cmd.after)) return "bad_request";
      if (hasBefore && !isPos(cmd.before)) return "bad_request";
      return null;
    }
    case "image":
      return isUuid(cmd.pane) &&
        typeof cmd.conv === "string" &&
        CONV_RE.test(cmd.conv) &&
        typeof cmd.id === "string" &&
        ITEM_ID_RE.test(cmd.id) &&
        Number.isInteger(cmd.part) &&
        cmd.part >= 0 &&
        cmd.part < MAX_IMAGE_PARTS
        ? null
        : "bad_request";
    case "answer":
      return isUuid(cmd.pane) &&
        Number.isInteger(cmd.n) &&
        cmd.n >= 1 &&
        cmd.n <= MAX_ANSWER_N &&
        typeof cmd.label === "string" &&
        typeof cmd.menu_id === "string" &&
        MENU_ID_RE.test(cmd.menu_id)
        ? null
        : "bad_request";
    case "form":
      return isUuid(cmd.pane) && typeof cmd.menu_id === "string" && MENU_ID_RE.test(cmd.menu_id) && (cmd.action === "next" || cmd.action === "back")
        ? null
        : "bad_request";
    case "fill":
      return isUuid(cmd.pane) &&
        typeof cmd.menu_id === "string" &&
        MENU_ID_RE.test(cmd.menu_id) &&
        typeof cmd.text === "string" &&
        cmd.text.trim().length >= 1 &&
        cmd.text.length <= MAX_FILL_CHARS
        ? null
        : "bad_request";
    case "interrupt":
      return isUuid(cmd.pane) ? null : "bad_request";
    case "prompt": {
      const images = cmd.images;
      if (images !== undefined) {
        if (!Array.isArray(images) || images.length > MAX_PROMPT_IMAGES) return "bad_request";
        if (!images.every((id) => typeof id === "string" && UPLOAD_ID_RE.test(id)) || new Set(images).size !== images.length) return "bad_request";
      }
      const files = cmd.files;
      if (files !== undefined) {
        if (!Array.isArray(files) || files.length > MAX_PROMPT_FILES) return "bad_request";
        if (!files.every((id) => typeof id === "string" && UPLOAD_ID_RE.test(id)) || new Set(files).size !== files.length) return "bad_request";
      }
      const attached = (images !== undefined && images.length > 0) || (files !== undefined && files.length > 0);
      return isUuid(cmd.pane) &&
        typeof cmd.text === "string" &&
        (cmd.text.length >= 1 || attached) &&
        cmd.text.length <= MAX_PROMPT_CHARS &&
        typeof cmd.queue === "boolean"
        ? null
        : "bad_request";
    }
    case "link":
      if (!isUuid(cmd.pane)) return "bad_request";
      if (cmd.action === "stop") return "text" in cmd ? "bad_request" : null;
      return cmd.action === "start" &&
        typeof cmd.text === "string" &&
        cmd.text.trim().length >= 1 &&
        cmd.text.length <= MAX_PROMPT_CHARS
        ? null
        : "bad_request";
    case "manager":
      if (cmd.action === "start") return typeof cmd.resume === "boolean" && Object.keys(cmd).length === 3 ? null : "bad_request";
      return (cmd.action === "stop" || cmd.action === "stop_all") && Object.keys(cmd).length === 2 ? null : "bad_request";
    case "upload":
      return typeof cmd.upload === "string" &&
        UPLOAD_ID_RE.test(cmd.upload) &&
        Number.isInteger(cmd.idx) &&
        cmd.idx >= 0 &&
        cmd.idx < MAX_UPLOAD_PARTS &&
        Number.isInteger(cmd.size) &&
        cmd.size >= 1 &&
        cmd.size <= MAX_UPLOAD_BYTES &&
        cmd.idx < Math.ceil(cmd.size / UPLOAD_PART_BYTES) &&
        typeof cmd.sha256 === "string" &&
        SHA256_RE.test(cmd.sha256) &&
        typeof cmd.data === "string" &&
        cmd.data.length >= 1 &&
        cmd.data.length <= MAX_UPLOAD_DATA_CHARS &&
        B64U_RE.test(cmd.data)
        ? null
        : "bad_request";
    case "file": {
      if (typeof cmd.file !== "string" || !UPLOAD_ID_RE.test(cmd.file)) return "bad_request";
      if ("cancel" in cmd) return cmd.cancel === true && Object.keys(cmd).length === 3 ? null : "bad_request";
      return Number.isInteger(cmd.idx) &&
        cmd.idx >= 0 &&
        cmd.idx < FILE_PARTS_MAX &&
        Number.isInteger(cmd.size) &&
        cmd.size >= 1 &&
        cmd.size <= FILE_SIZE_MAX &&
        cmd.idx < Math.ceil(cmd.size / FILE_PART_BYTES) &&
        typeof cmd.sha256 === "string" &&
        SHA256_RE.test(cmd.sha256) &&
        typeof cmd.name === "string" &&
        [...cmd.name].length >= 1 &&
        [...cmd.name].length <= FILE_NAME_MAX &&
        // eslint-disable-next-line no-control-regex
        !/[\u0000-\u001f\u007f-\u009f]/.test(cmd.name) &&
        typeof cmd.data === "string" &&
        cmd.data.length >= 1 &&
        cmd.data.length <= FILE_DATA_CHARS &&
        B64U_RE.test(cmd.data)
        ? null
        : "bad_request";
    }
    default:
      return "bad_request";
  }
}

export interface CmdContext {
  desktopId: string;
  deviceId: string;
  session: string;
}

/** The command plaintext (sealed before it is sent): field order as in PROTOCOL.md 5.1. */
export function buildCmdBody(ctx: CmdContext, seq: number, tsMs: number, cmd: Cmd): string {
  return JSON.stringify({
    k: "cmd",
    desktop_id: ctx.desktopId,
    device_id: ctx.deviceId,
    session: ctx.session,
    seq,
    ts_ms: Math.trunc(tsMs),
    cmd,
  });
}

/** The session-opening plaintext (5.1); `nonce` is b64u of 16 random bytes. */
export const buildOpenBody = (desktopId: string, deviceId: string, nonce: string): string =>
  JSON.stringify({ k: "open", desktop_id: desktopId, device_id: deviceId, nonce });

/** True when the body tells the device to open a new session (`reopen`, `bad_session`, `expired`). */
export function needsReopen(b: Body): boolean {
  if (b.k === "reopen") return true;
  return b.k === "reply" && !b.result.ok && (b.result.code === "bad_session" || b.result.code === "expired");
}

export const cmdFrame = (body: string, sig: string): string => JSON.stringify({ t: "cmd", body, sig });

export const deviceHello = (deviceId: string, sig: string): string =>
  JSON.stringify({ t: "hello", role: "device", v: PROTOCOL_VERSION, device_id: deviceId, sig });

export const pairRequestFrame = (p: {
  desktopId: string;
  deviceId: string;
  pubkey: string;
  ek: string;
  name: string;
  proof: string;
  sig: string;
}): string =>
  JSON.stringify({
    t: "pair_request",
    v: PROTOCOL_VERSION,
    desktop_id: p.desktopId,
    device_id: p.deviceId,
    pubkey: p.pubkey,
    ek: p.ek,
    name: p.name,
    proof: p.proof,
    sig: p.sig,
  });

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export const pushSubscribeFrame = (sub: PushSub): string => JSON.stringify({ t: "push_subscribe", sub });
export const pushUnsubscribeFrame = (): string => JSON.stringify({ t: "push_unsubscribe" });

/** Normalises PushSubscription.toJSON() output; null when unusable (endpoints must be https). */
export function toPushSub(v: unknown): PushSub | null {
  const r = asRec(v);
  const keys = asRec(r?.keys);
  if (!r || !keys) return null;
  const { endpoint } = r;
  if (typeof endpoint !== "string" || !endpoint.startsWith("https://")) return null;
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}
