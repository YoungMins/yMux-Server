# yMux remote protocol, version 1

Three parties:

- **desktop**: a running yMux. Opens an outbound WebSocket to the server. The only party that decides whether a command runs.
- **device**: the PWA served by the server, on a phone or browser.
- **server**: this project. Authenticates connections, relays frames, sends Web Push. It never runs a command, cannot read what it relays, and stores no pane content.

Everything is JSON text frames over WebSocket (`wss`). Unknown fields are ignored; unknown `t` / `op` values are answered with an error and never crash a party. Maximum frame: 256 KiB.

## 1. Encodings

- `b64u`: base64url without padding.
- Keys: ECDSA P-256. Public key = raw uncompressed SEC1 point (65 bytes) as `b64u` (WebCrypto `exportKey("raw")`).
- Signature: ECDSA P-256 with SHA-256, IEEE P1363 form (`r || s`, 64 bytes) as `b64u` (what WebCrypto `sign` returns). Verifiers accept both low-S and high-S.
- Ids (`desktop_id`, `device_id`, pane ids): lowercase UUID strings.
- Signed and MACed strings are UTF-8 bytes of exactly the string given below, no trailing newline.
- `origin`: the server's public URL reduced to `scheme://host[:port]`, lowercase, default ports omitted (what a browser's `location.origin` gives).
- **Key agreement keys**: ECDH P-256, public keys as raw uncompressed SEC1 points in `b64u`. `dk` is the desktop's, made fresh for every pairing window and carried in the QR; `ek` is the device's, made for one pairing and sent in `pair_request`. Private halves never leave their owner (the device's is non-extractable).
- **Link key** (one per paired device, known to the desktop and that device only): `K = HKDF-SHA256(ikm = ECDH(ek, dk) shared secret (the 32-byte x coordinate), salt = code, info = "ymux-remote-v1|link|<desktop_id>|<device_id>|<pubkey>|<ek>|<dk>")`, 32 bytes, used as an AES-256-GCM key. `code` is the 16 raw pairing-code bytes (section 4). Knowing the code and everything the server sees is not enough to compute `K`.
- **Sealed body**: `b64u(nonce || ciphertext || tag)` with a fresh random 12-byte nonce, AES-256-GCM under `K`, plaintext = a JSON document, additional data = `ymux-remote-v1|p2d|<desktop_id>|<device_id>` for device → desktop and `ymux-remote-v1|d2p|<desktop_id>|<device_id>` for desktop → device. A body that does not open is dropped.
- **Check number**: 6 random decimal digits chosen by the desktop for one pairing request (uniform, from the OS random source), sent to the device only inside a sealed body. It is not derived from anything an attacker can choose.

## 2. Endpoints

| Path | Who | Notes |
|---|---|---|
| `GET /` and static files | browser | the PWA |
| `GET /healthz` | anyone | `200 ok` |
| `GET /api/info` | anyone | `{"v":1,"server":"<semver>","vapid":"<b64u public key>"}` |
| `GET /ws/desktop` | desktop | must NOT carry an `Origin` header |
| `GET /ws/device` | device | `Origin` must equal the server's public URL origin |
| `GET /ws/pair` | unpaired device | same `Origin` rule |

## 3. Connection handshake

On every WebSocket the server speaks first:

```json
{"t":"challenge","nonce":"<b64u, 32 random bytes>","v":1,"server":"<server version>","origin":"https://ymux.example.com"}
```

The client answers within 10 s or is closed.

### 3.1 Desktop

```json
{"t":"hello","role":"desktop","v":1,"desktop_id":"…","pubkey":"…","name":"My PC",
 "setup_token":"…","sig":"…"}
```

- The desktop first compares the challenge's `origin` with the origin of the address the user configured. If they differ it closes without signing and reports `origin_mismatch` to the user (the server's `YMUX_SERVER_PUBLIC_URL` and the address typed into yMux must name the same origin).
- `sig` signs `ymux-remote-v1|desktop|<desktop_id>|<origin>|<nonce>`, with the desktop's configured origin. The server verifies with its own origin, so a challenge passed through from another server does not verify.
- `setup_token` is sent only until the server has accepted this desktop once; after that it is omitted. The desktop forgets the stored token when the server address changes.
- Unknown `desktop_id`: `setup_token` must equal the server's setup token (constant-time compare); the server then stores `desktop_id → pubkey`. Known `desktop_id`: the stored pubkey must equal `pubkey` and `setup_token` is ignored.
- Reply: `{"t":"ready","devices":["<device_id>",…],"server":"<server version>"}` (device ids the server has for this desktop) or `{"t":"error","code":"…"}` then close. Codes: `bad_token`, `bad_sig`, `key_mismatch`, `version`, `limit`.
- One live connection per desktop: a new authenticated connection replaces the old one.
- A device id in `ready.devices` that the desktop does not know gets a `device_remove` from the desktop. A device the desktop's config still holds but cannot use during this run (its link key could not be read from the secret store) is not unknown: it gets no `device_remove`.

### 3.2 Device

```json
{"t":"hello","role":"device","v":1,"device_id":"…","sig":"…"}
```

- `sig` signs `ymux-remote-v1|device|<device_id>|<nonce>` with the device key the server stored at pairing.
- Reply: `{"t":"ready","desktop_id":"…","desktop_online":true,"server":"<server version>"}` or `{"t":"error","code":"unknown_device"|"bad_sig"|"version"}` then close.
- One live connection per device: a new authenticated connection replaces the old one.
- The server then tells the desktop `{"t":"device_online","device_id":"…","conn":"<b64u 8 random bytes>"}` (and `device_offline` with the same fields when it leaves). When a desktop connects, it gets one `device_online` per already-connected device. The device gets `{"t":"desktop_online"}` / `{"t":"desktop_offline"}`. These four are hints for display only; no authorisation depends on them.

## 4. Pairing

The pairing code never reaches the server, and the link key cannot be computed from the code.

1. Desktop creates `code` = 16 random bytes and a fresh ECDH key pair (`dk`), and sends `{"t":"pair_open","ttl_s":120}`. The server opens a pairing window for that desktop (max 120 s, at most 5 requests in a window). `{"t":"pair_close"}` ends it early.
2. Desktop shows a QR for `<public_url>/#pair=<desktop_id>.<b64u code>.<dk>`. The fragment is never sent in an HTTP request. The link is shown as a QR only, not as text.
3. The PWA generates its signing key pair, its `ek` key pair (both private halves non-extractable) and a `device_id`, derives the link key (section 1), connects `/ws/pair`, receives the challenge, and sends:

```json
{"t":"pair_request","v":1,"desktop_id":"…","device_id":"…","pubkey":"…","ek":"…","name":"iPhone",
 "proof":"<b64u HMAC-SHA256(key = code, msg = \"ymux-remote-v1|pair|<desktop_id>|<device_id>|<pubkey>|<ek>\")>",
 "sig":"<signs ymux-remote-v1|pair|<device_id>|<nonce>>"}
```

4. The server checks the window, the request budget and `sig` (against the `pubkey` in the request), then forwards to the desktop: `{"t":"pair_request","device_id":"…","pubkey":"…","ek":"…","name":"…","proof":"…"}`. No window: `{"t":"error","code":"no_pairing"}`. The `name` is chosen by whoever sends the request, so the server cleans it before it is forwarded or stored (the **device name rule**): every Unicode digit and all punctuation and symbols are removed except `.` `-` `_` `'` (letters, combining marks and spaces stay), whitespace is collapsed, at most 40 characters are kept, and a name with nothing left becomes `Unnamed device`. The desktop applies the same rule again, and so does the PWA when it proposes a default name. A device name therefore can never carry a number or a quote or dash that could frame a fake instruction.
5. The desktop verifies `proof` with its `code` (constant time). On mismatch it answers `pair_result` with `ok:false` and shows nothing. On match it derives the link key, picks a check number and sends `{"t":"pair_challenge","device_id":"…","body":"<sealed {\"k\":\"pair_check\",\"check\":\"123456\"}>"}` (desktop to device sealing); the server forwards `{"t":"pair_challenge","body":"…"}` to that pairing socket. Only the device that holds the matching `ek` private key can open it. The PWA shows the 6 digits.
6. The desktop shows the user the device name, in a labelled field of its own ("chosen by the device, not verified") and never inside a sentence, and asks them to TYPE the number shown on the yMux pairing page on their phone, and to pick a capability. The instruction says: never a number from this window, a notification or a message; if the phone is not showing a number, press Reject. The number is never displayed on the desktop. Three wrong entries, a rejection or the window ending refuse the request. If a SECOND request with a valid proof arrives for the same code from a different device id or key, the desktop refuses both, closes the window and tells the user that two devices used the code. On a correct number the desktop stores the device's public key and link key and answers:

```json
{"t":"pair_result","device_id":"…","ok":true,"pubkey":"…","name":"…"}
```

7. On `ok:true` the server stores the device under that desktop (max 16 devices per desktop; the stored key is the one from the original `pair_request`, and a missing or different `pubkey` in the result turns it into `ok:false`), closes the window, and tells the PWA `{"t":"pair_result","ok":true}`. On `ok:false` the PWA gets `{"t":"pair_result","ok":false}`. The PWA then connects `/ws/device`. It treats the pairing as provisional and keeps any earlier pairing with that desktop until it has received a valid sealed `session` (section 5.1) under the new link key; a `pair_result` alone proves nothing.

Removing a device: desktop sends `{"t":"device_remove","device_id":"…"}`; the server deletes it, drops its push subscription and closes its connection. The desktop deletes the device's public key and link key.

## 5. Relay

Once both are `ready`:

- Device → server: `{"t":"cmd","body":"<sealed body>","sig":"…"}`. Server forwards to the device's desktop as `{"t":"cmd","device_id":"…","conn":"…","body":"…","sig":"…"}`. If the desktop is offline: `{"t":"error","code":"desktop_offline"}`.
- Desktop → server: `{"t":"msg","to":"<device_id>","body":"<sealed body>"}`. Server forwards `{"t":"msg","body":"…"}` to that device.

`body` is always a sealed body (section 1): the server cannot read or forge it. `sig` signs `ymux-remote-v1|cmd|` followed by the body string exactly as sent. The desktop verifies `sig` against the public key IT stored for the server-supplied `device_id`, then opens the body with that device's link key. A frame for an unknown device, with a bad signature, or that does not open is dropped and logged (rate-limited); when the device is known the desktop also answers `{"k":"reply","re":0,"ok":false,"code":"bad_sig","ref":"<b64u of the first 16 bytes of SHA-256(sig string)>"}` (sealed; at most 20 such replies per device per minute).

### 5.1 Sessions, freshness and replay

The device opens a session after `ready`, after `desktop_online`, and whenever it is told to (`reopen`, or a `bad_session` reply). Plaintext:

```json
{"k":"open","desktop_id":"…","device_id":"…","nonce":"<b64u 16 random bytes>"}
```

The desktop answers (sealed):

```json
{"k":"session","open":"<that nonce>","session":"<b64u 16 random bytes>","cap":"view"|"respond"|"prompt","name":"My PC","now_ms":<desktop clock, epoch ms>,"prev":{"session":"<the session this one revoked, or empty>","seq":<last seq accepted in it, or 0>},"v":1,"app":"<desktop app version>"}
```

Versions are for display only. `server` in `ready` and `app` in `session` are optional, at most 32 chars of `[0-9A-Za-z.+-]` (anything else is shown as unknown), and nothing may be decided from them: what a peer can do is found out by asking (`unknown_op`).

- Issuing a session revokes every other session of that device. A device has at most one valid session.
- The device accepts a `session` only if `open` equals the nonce of its most recent `open` AND it arrives within 10 s of sending that `open` (otherwise it sends a new `open`). It records `now_ms - <its own clock>` as the clock offset, so the offset is wrong by at most those 10 s.
- `prev` tells the device what happened to commands whose outcome it does not know: a command sent in `prev.session` with `seq` at most `prev.seq` was accepted by the desktop; one with a higher `seq` was not and, because that session is now revoked, never will be. This is exact because the desktop accepts a command only when its `seq` is the last accepted one plus one (the first of a session is 1, see below): every `seq` up to `prev.seq` was accepted, with no gap.
- Every later desktop → device plaintext carries `"session":"…"`, `"n":<int>` and `"at_ms":<desktop clock>`. `n` starts at 1 and strictly increases within the session. The device drops a body whose session is not current, whose `n` is not greater than the last accepted one, or whose `at_ms` is more than 30 000 ms behind its estimate of the desktop clock.
- A failure reply with `"re":0` may carry `"session":""` and no `n`. The device acts on it only when its `ref` (section 5) matches the signature of a command it has in flight, and then only by treating that command's outcome as unknown.
- **Unknown outcomes.** When a command gets no trustworthy reply (timeout, a matching `re:0`, the socket dropping, a plaintext server frame such as `desktop_offline`), the device does not report failure. It sends a new `open`; from the answering `session.prev` it learns whether the command was accepted, and reports "not delivered" or "delivered, result unknown" accordingly. Until then the outcome is shown as unconfirmed. A `replay` reply for a write means the command was accepted earlier (a relay forwarded the frame twice): the device treats it as delivered, result unknown, never re-sends it, and still lets the genuine reply for that `seq` replace that outcome; for a read it ignores the `replay` and keeps waiting.
- When a device's capability changes, or the desktop wants a fresh session, it sends `{"k":"reopen", …}` in the current session and revokes it; the device sends a new `open`.

A command plaintext is:

```json
{"k":"cmd","desktop_id":"…","device_id":"…","session":"…","seq":1,"ts_ms":<desktop-clock estimate, epoch ms>,"cmd":{"op":"…",…}}
```

`ts_ms` is the device's clock plus the recorded offset. The desktop runs a command only if ALL hold:

1. the frame passed the signature and opening described in section 5;
2. `desktop_id` is this desktop and `device_id` equals the server-supplied one;
3. `session` is that device's current session, and `seq` is exactly the last accepted `seq` of that session plus one (the first command of a session has `seq` 1);
4. `ts_ms` is within 30 000 ms of the desktop's clock;
5. the device's capability allows `op`;
6. the plaintext is at most 64 KiB (136 KiB for `file`) and well-formed.

A failed check is answered `{"k":"reply","re":<seq or 0>,"ok":false,"code":"…"}` (`bad_session`, `replay`, `expired`, `forbidden`, `bad_request`) and logged. Nothing else happens. `seq` is consumed as soon as checks 1–3 pass. A `re:0` reply is matched to a command only through its `ref` (above), and then only makes that command's outcome unknown.

**Consecutive seqs.** A `seq` at most the last accepted one is `replay`. A `seq` greater than the last accepted one plus one means the relay dropped or reordered a command: the desktop revokes that device's session, answers `bad_session` (with `re` 0 and the `ref` of the frame), does not consume the number, and writes one aggregated audit line. The phone then opens a new session and learns from `prev` exactly which commands ran. A phone therefore numbers its commands 1, 2, 3, … with no number skipped (a number taken for a frame that never left is given back), sends them strictly in that order, and treats a plaintext `rate_limited` or `busy` frame from the server, which means a frame was dropped, like any other unknown outcome: it opens a new session, asks reads again in it, and settles writes only from `prev`.

### 5.2 Capabilities

`view` < `respond` < `prompt`. Each includes the ones before it.

| op | needs | request fields | reply `data` |
|---|---|---|---|
| `list` | view | — | `{"panes":[Pane…]}` |
| `peek` | view | `pane`, `lines` (1–200, default 80) | `{"lines":[…],"menu":[MenuOption…],"menu_id":"…","question":[…],"blocked":null\|"<kind>","status":"…"}`, optionally with `"form":{"next":<bool>,"back":<bool>}` and `"fill":true` |
| `chat` | view | `pane`; optionally `conv` with ONE of `after` or `before` (integers, 0 to 2^53-1) | `{"conv":"…","agent":"claude"\|"codex"\|"agy","items":[ChatItem…],"start":<int>,"end":<int>,"older":<bool>,"newer":<bool>}`, or `{"conv":""}` when the pane has no conversation to show |
| `image` | view | `pane`, `conv`, `id`, `part` (0 to 255) | `{"conv":"…","id":"…","type":"image/png"\|"image/jpeg"\|"image/gif"\|"image/webp","size":<bytes>,"part":<int>,"parts":<int>,"data":"<b64u of that part>"}`, or `{"result":"gone"}` |
| `answer` | respond | `pane`, `n` (1–9), `label`, `menu_id` | `{"result":"sent"\|"stale"\|"gone"\|"failed"}` |
| `form` | respond | `pane`, `menu_id`, `action` (`next` or `back`) | `{"result":"sent"\|"stale"\|"gone"\|"failed"}` |
| `fill` | prompt | `pane`, `menu_id`, `text` (1–500 chars) | `{"result":"sent"\|"typed"\|"stale"\|"gone"\|"failed"\|"refused"}` |
| `interrupt` | respond | `pane` | `{"result":"sent"\|"gone"\|"failed"}` |
| `upload` | prompt | `upload`, `idx` (0–255), `size` (1–8 388 608), `sha256`, `data` | `{"result":"more","next":<int>}`, `{"result":"done","type":"image/jpeg"\|"image/png","width":<int>,"height":<int>}`, or `{"result":"off"\|"full"\|"invalid"\|"gone"}` |
| `file` | prompt | `file`, `idx` (0–2133), `size` (1–209 715 200), `sha256`, `name`, `data`; or `file`, `cancel:true` | `{"result":"more","next":<int>}`, `{"result":"done","name":"…","size":<int>}`, or `{"result":"off"\|"full"\|"invalid"\|"gone"\|"refused"}` |
| `prompt` | prompt | `pane`, `text` (0–16000 chars), `queue` (bool), optionally `images` (0–4 upload ids) and `files` (0–4 file ids) | `{"result":"sent"\|"queued"\|"waiting"\|"blocked"\|"refused"\|"missing"\|"gone"\|"failed"}` |
| `link` | respond (`start`: prompt) | `pane`, `action` (`start` with `text`, 1–16000 chars, or `stop`) | `{"result":"started"\|"stopped"\|"none"\|"busy"\|"gone"\|"failed"\|"refused"}` |

- `Pane`: `{"pane":"<uuid>","ws":"<workspace label>","title":"…","kind":"claude"|"codex"|…|"","status":"working"|"waiting"|"done"|"idle"|"none","since_ms":<epoch ms or 0>,"queued":<int>,"account":"<label>","account_color":"#rrggbb","links":{"out":<int>,"active":<bool>}}`. `links` is optional and additive: `out` (0–999) counts the pane's enabled outgoing links and `active` says the pane is in a running link conversation; it is absent from an older desktop, and a device then shows no link controls. `account` and `account_color` are optional and additive (an old device ignores them, an old desktop never sends them). `account` is the display name of the ymux account profile (a per-pane `CLAUDE_CONFIG_DIR` / `CODEX_HOME` login) the pane's agent runs under, cleaned and clipped like `title` (at most 120 chars); absent or `""` when the pane has no agent, the agent does not use accounts, or no profile applies. `account_color` is present only as a valid `#rrggbb` (a device drops anything else) and only with a non-empty `account`.
- `MenuOption`: `{"n":1,"label":"…","selected":true,"input":false}`.
- `lines` are logical lines: terminal rows that are a soft-wrapped continuation are joined to the row before, so redaction sees a whole line.
- `menu_id` names one appearance of one menu on that pane (`""` when there is no menu; at most 32 chars of `[A-Za-z0-9_-]`). The desktop app binds each id to (a) the text of the whole menu block: the options and every row above them back to the first run of two blank rows, at most 60 rows; (b) the pane's input generation, a counter that advances on EVERY write to that pane's terminal from any source (local keys, paste, the prompt queue, another device, the Office view) and on every automatic answer; and (c) the agent's own status generation. `answer` types the option number only when `menu_id` is the pane's current one, all three still have the values the id was minted for, AND an option with that `n` and `label` is on screen (`stale` otherwise). An id is retired the moment it is used. Options numbered above 9 and options with `input:true` cannot be answered remotely (`failed`).
- **`form` in `peek`.** Present only when the desktop sees an agent's question form (options with check boxes, or a row of question tabs). `next` and `back` say whether a `form` command with that action would be accepted now. An older desktop never sends it; a device then shows no step buttons. The final submit stays a numbered option (for example `1. Submit answers`), shown as a normal option and sent with `answer`. `list` carries no form flags.
- **`form`** moves such a form one step: `next` goes to the following question (from the last one, to its submit step), `back` to the previous one. It never ticks, chooses or submits. It is accepted only when `menu_id` is the pane's current one with its three bindings unchanged (as for `answer`), a form offering that action is still on screen, and the form's pointer is not on a free-text row (`Type something`). It answers `failed` when the pointer is on a free-text row or the action is not offered, and `stale` for every other doubt. The id is retired before the key goes out. The desktop types exactly one key, the terminal's Right arrow (`next`) or Left arrow (`back`); there is still no op for raw keys. `timeout` means delivered, result unknown, as for `answer`. An older desktop answers `unknown_op`, and a device then shows no step buttons.
- **`fill` in `peek`.** `"fill":true` is present only when the desktop would accept a `fill` now: a single-select question whose last option is the agent's empty free-text row (`Type something`). It is never present as `false`; a device treats anything but exactly `true` as absent, and shows no text field without it, without a non-empty `menu_id`, or without the `prompt` capability. An older desktop never sends it. It is independent of `form`.
- **`fill`** types the device's own answer into that free-text row and submits it. `text` is 1–500 chars; the desktop turns tab, CR and LF into spaces, drops other control and format characters, trims, and answers `bad_request` for a blank result. It needs capability `prompt` (free text is as powerful as a prompt). It is accepted only when `menu_id` is the pane's current one with its three bindings unchanged (as for `answer`); the id is retired before anything is typed. Results: `sent` (typed and submitted), `typed` (typed but not submitted: the text is on the PC's screen and must be finished there), `stale` (the screen changed; nothing was typed), `failed` (refused before any key: not a single-select free-text question, a text starting with a digit, a multi-select question, a pane that is not Claude Code, or a leftover typed text still in the row), `gone` (no such pane), `refused` (the first non-blank character is `!`; answered by the desktop without asking its page, like `prompt`). `timeout` means delivered, result unknown. An older desktop answers `unknown_op`, and a device then hides the field. The numbered `Type something` option stays `input:true` and cannot be answered with `answer`.
- `answer` is also `failed` when the menu's pointer is on an agent's free-text row (`Type something`), because the digit would land in that text.
- `chat` returns the conversation of the agent in that pane, read by the desktop from the agent's own transcript file (it is not taken from the screen). It is additive: a desktop that does not know it answers `unknown_op`, and a device then shows the screen text from `peek` instead.
  - `ChatItem`: `{"id":"…","role":"user"|"assistant"|"tool","text":"…","ts_ms":<epoch ms or 0>}`. `id` is unique within one `conv` and stable across requests (at most 40 chars of `[0-9.]`). `user` and `assistant` texts are the message as written, usually Markdown, and keep their newlines and tabs. A `tool` text is one line naming a tool call (for example `Bash: cargo test`), at most 200 chars. Tool output, the agent's private reasoning and sub-agent conversations are never included.
  - **Images.** A `ChatItem` may carry `"images":[{"id":"…","type":"image/png","size":<bytes>}]` (at most 8 per item; `id` at most 40 chars of `[0-9.]`, unique within the `conv`; `type` one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`; `size` is the decoded size). These are the pictures that are part of the conversation itself: ones attached to a user message and ones a tool handed to the agent (a picture file it opened, a screenshot it took). The second kind arrives as an item of role `tool` whose `text` names the tool call or is empty; the tool's text output is still never included. A second kind is a picture file the item's own text names (an absolute path, or one relative to the agent's working directory, ending in `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp`): the desktop lists it, with the same descriptor, only when the file is inside the pane's working directory, the system temp folder or the desktop's pasted-images folder, is a regular file of at most 8 MiB and its signature is one of the four types. Such ids are `<offset>.<1000+n>`; a device treats every id as opaque. Items carry descriptors only, never picture data. A desktop sends `images` only when its user switched picture sharing on (it is off by default: a picture cannot be redacted); otherwise the field is absent and the rest of the item is unchanged. A device that does not know the field ignores it.
  - `image` fetches one picture in parts: `{"op":"image","pane":…,"conv":…,"id":…,"part":k}`. Every part but the last holds exactly 96 KiB (98 304 bytes) of the file, `parts` is the count and `size` the whole size; the device asks parts in any order, checks `conv`, `id`, `size`, `type` and `parts` are the same in every part, and puts them together only when it has all of them and their lengths add up to `size`. A picture is at most 8 MiB; a larger one is not listed in `images` at all. `{"result":"gone"}` means it cannot be had: sharing is off, the conversation or the id is not the current one, `part` is out of range, or the data is not one of the four formats (the desktop checks the file signature, not the declared type; the device checks it again before showing anything, and never shows another format, SVG included). A read error is `internal`. More than 12 `image` commands from one device within a second are answered `busy`. Under heavy use of very large entries a `chat` or `image` command may also be answered `busy` (retry after a moment; a part already fetched is unaffected); a poll that asks only for what is new after `end` is not, unless what is new is itself such an entry.
  - `conv` names one conversation file (at most 32 chars of `[A-Za-z0-9_-]`). `start` and `end` are positions in it: opaque to the device except that they order items and are echoed back. Without `after`/`before` the reply holds the newest items. `{"conv":c,"after":e}` asks for items after position `e` (the `end` of an earlier reply), oldest first; `{"conv":c,"before":s}` asks for the items just before position `s` (the `start` of an earlier reply). `older` says items exist before `start`; `newer` says the reply stopped before the end of the conversation and asking again with `after` = `end` returns more. Items are always in conversation order.
  - If `conv` in the request is not the pane's current conversation, or a position lies outside it, the desktop ignores `after`/`before` and answers with the newest items of the current conversation; a device that sees a different `conv` discards what it showed for that pane. A reply that honoured `after: e` has `start` equal to `e`, and one that honoured `before: s` has `end` equal to `s`; any other reply is a newest page, and the device replaces what it showed with it. `conv` changes when the file is replaced by another one, not only when the pane starts another conversation.
  - Positions move even when a reply has no items (a stretch of the file may hold nothing that is shown): the device keeps `start` and `end` from every reply it accepts, and asks again from them.
  - Limits: at most 40 items per reply; each text at most 8000 chars (a longer one is cut and ends with `…`); the texts of one reply total at most 64 KiB of UTF-8 (the desktop returns fewer items to fit and moves `start` or `end` accordingly). A reply always makes progress: for `after`, `end` is greater than the position asked unless nothing new exists.
  - A conversation that exists but could not be read this time is `ok:false` with `internal`; the device keeps what it shows and asks again later. More than 5 `chat` commands from one device within a second are answered `busy`.
  - `{"conv":""}` means the pane has no conversation the desktop may show: it never had an agent, the conversation was only guessed from disk and that agent has since exited, the file is not known, or the desktop's user turned conversation sharing off. After an agent exits back to the shell, its last conversation is still returned for up to 24 hours while the desktop app keeps running, unless the agent's id was only guessed from disk, a new agent has since started in that pane and is not yet tied to a conversation, or a resume of it was declined or failed. A pane that does not exist is `{"conv":""}` too.
- `interrupt` sends one Escape, and only to a pane that has an agent (`gone` otherwise).
- `prompt`: C0 control characters other than tab and newline are removed from `text` on the desktop (CR and CRLF become newline). A text whose first non-blank character is `!` is `refused` (an agent CLI may run it as a shell command, outside its permission rules). With `queue:true` the text is added to the pane's prompt queue when the agent is busy (`queued`); with `queue:false` a busy agent yields `waiting`. A pane without an agent is `gone`: a prompt is never typed into a plain shell. `images` lists 0 to 4 distinct upload ids of finished uploads (below); an id that is not a finished, unused upload of this device is answered `missing` without touching the pane; this includes every id while the desktop's switch for pictures from devices is off. A prompt with `images` or `files` is never queued (the desktop treats `queue` as false, so a busy agent yields `waiting`); the desktop types each picture's saved path into the prompt, then each file's, then the text. `files` lists 0 to 4 distinct file ids of finished files (below); `text` may be empty when `images` or `files` is non-empty. A `files` id that is not a finished, unused file of this device is answered `missing` without touching the pane; this includes every id while the desktop's switch for files from devices is off.
- `link`: `start` queues `text` as the opening prompt of a conversation along the pane's enabled outgoing links. A busy agent still queues it: `started` means queued, not typed. `none` means there is no enabled outgoing link (`start`) or no running conversation (`stop`); `busy` means the pane is already in a running conversation; `stop` ends every conversation the pane is in. `text` is cleaned and a leading `!` is `refused`, exactly as for `prompt`. The capability is checked per action: `start` needs `prompt`, `stop` needs `respond`, so a `respond` device's `start` is `forbidden`. It is additive: an older desktop answers `unknown_op`.
- **Uploads** (pictures for a prompt; `upload`, capability `prompt`). A device may attach pictures to a `prompt`; with `file` below, one of the two ways a file reaches the desktop, and the desktop's user must have switched it on (off by default). A picture is sent in parts: `{"op":"upload","upload":"<id>","idx":k,"size":<bytes>,"sha256":"<b64u of the 32-byte SHA-256 of the whole file>","data":"<b64u of part k>"}`.
  - `upload` is an id of 16 to 32 chars `[A-Za-z0-9_-]` that the device makes up (random); ids are per device, two devices never share a namespace. `size` is the whole file (1 to 8 388 608 bytes) and `sha256` its hash; both are the same in every part of one upload. Every part holds exactly 32 768 bytes except the last; there are `ceil(size/32768)` parts, `idx` 0 to 255. A part of any other length, a `size` or `sha256` that differs from the first part's, or a bad encoding is `bad_request` or `{"result":"invalid"}`.
  - Parts are appended in order. `idx` equal to the next expected part appends it; a lower `idx` is a duplicate and is ignored; a higher one stores nothing. Each of these answers `{"result":"more","next":k}` with the next part the desktop wants (or `done`). The device may therefore resend from `next` after any unknown outcome, including after a session reopen or a desktop reconnect: uploads in progress are kept in the desktop's memory under (device, upload id) until the app exits. `idx` above 0 for an id the desktop has no staging for (never started, expired, or dropped) is `{"result":"gone"}`: start again from part 0.
  - When the last part arrives the desktop checks the hash and the length, then the file itself: only a JPEG or PNG (by signature, never by declared type) with each side 1 to 4 096 pixels and at most 12 megapixels (12 000 000 pixels) is accepted, and it is stored rebuilt with all metadata removed. The result is `{"result":"done","type":"image/jpeg"|"image/png","width":w,"height":h}`; nothing else about the file is returned. The file is saved in the desktop's paste-images folder and the id becomes a finished handle that one `prompt` may use. Sending the last part again while the handle exists answers `done` again. A bad hash or length, a file that is not an accepted picture, or a part structure that does not fit is `{"result":"invalid"}` and the staging is dropped.
  - `{"result":"off"}`: the desktop's user has not allowed pictures from devices; nothing was stored. `{"result":"full"}`: a limit was hit (below) or the disk folder is full; the device may try again later. A device that gets `unknown_op` has an older desktop.
  - Limits, all per desktop run: at most 12 accepted parts per device per second (more is `busy`); 4 uploads in progress per device and 8 in all; 16 MiB per device and 32 MiB in all reserved by the declared `size` of uploads in progress (staging grows with the parts received and is never allocated from `size`); an upload is dropped after 120 s without a part and after 10 minutes in all; 16 finished unused handles per device, each valid for 30 minutes (the file is then deleted); at most 60 files and 64 MiB completed per device in a rolling hour.
  - A handle is reserved while a `prompt` that names it is in flight. It is usable again when that prompt answers `waiting`, `blocked`, `gone`, `missing` or `refused`, or is rejected before reaching the pane; it is spent when the prompt answers `sent`, `failed`, `timeout` or `internal`, or the connection drops. A spent handle's file is not deleted at once (the agent reads it later): the paste-images folder's own retention prunes it.
  - Removing a device, lowering its capability below `prompt`, switching the setting for pictures from devices off, turning the desktop's remote link off or changing the server drops its uploads in progress and unused handles and deletes their files. While the setting is off a `prompt` naming upload ids answers `missing`, and `upload` answers `off`.
- **Files** (any file for a prompt; `file`, capability `prompt`). Off by default on the desktop: a separate switch, "files from devices", which implies the one for pictures. A file is at most 200 MiB and is sent in parts: `{"op":"file","file":"<id>","idx":k,"size":<bytes>,"sha256":"<b64u of the 32-byte SHA-256 of the whole file>","name":"<name>","data":"<b64u of part k>"}`.
  - `file` is an id of 16 to 32 chars `[A-Za-z0-9_-]` that the device makes up (random), per device like `upload`. `size` is the whole file (1 to 209 715 200 bytes), `sha256` its hash; both are the same in every part. Every part holds exactly 98 304 bytes (96 KiB) except the last; there are `ceil(size/98304)` parts, `idx` 0 to 2133. A part of any other length is `bad_request` or `{"result":"invalid"}`.
  - `name` is 1 to 200 characters (counted as characters, not bytes) without control characters, the same in every part: the file's name on the phone. The desktop does not use it as given. It cleans it (letters, digits, marks and `- _ . ( )` stay, anything else becomes `_`; the stem is at most 60 chars; the extension is 1 to 10 of `[a-z0-9]`), saves the file in a new random folder of its own, and answers that name in `done.name` (at most 120 chars). A device never chooses a folder.
  - Order and resuming are as for `upload`: parts are appended in order, a lower `idx` is a duplicate and ignored, a higher one stores nothing, and each answers `{"result":"more","next":k}` (or `done`); `idx` above 0 for an id with no staging is `{"result":"gone"}`. A device may have up to 3 parts in flight: a part that arrives ahead of `next` stores nothing and answers `more`/`next`, and the device resends from `next`. Staging survives a session reopen and a desktop reconnect, not an app restart.
  - `refused`: answered at part 0, before anything is stored, for shortcuts and other shell files (for example `.lnk`, `.url`, `.scf`, `.library-ms`, `desktop.ini`), programs and installers (for example `.exe`, `.msi`, `.dll`, `.hta`), and disk images (for example `.iso`, `.vhd`, `.dmg`). Scripts and code are not refused.
  - When the last part arrives the desktop checks the hash and the length. A JPEG or PNG (by signature) is then treated exactly as an `upload` picture: rebuilt, metadata removed, at most 8 MiB, else `invalid`. Any other file, videos included, is kept byte for byte and marked as downloaded from the internet. The desktop may take up to 30 s to answer this part. The result is `{"result":"done","name":"<cleaned name>","size":<bytes>}`. Sending the last part again while the handle exists answers `done` again.
  - `{"op":"file","file":"<id>","cancel":true}` drops that upload and its data and always answers `{"result":"gone"}`.
  - `{"result":"busy"}` is possible as the result of a part while the desktop is still finishing the same file (the staging is being closed or checked); wait a moment and resend from `next`. `{"result":"off"}`: the desktop's user has not allowed files from devices. `{"result":"full"}`: a limit was hit or the desktop's folder or disk is full; try again later. `invalid`: bad hash, length or structure; the staging is dropped. An older desktop answers `unknown_op`, and a device then hides "attach file".
  - Limits, all per desktop run: at most 12 accepted parts per device per second, shared with `upload` (more is `busy`); 2 files in progress per device and 4 in all; 400 MiB per device and 800 MiB in all reserved by the declared `size`; a file is dropped after 300 s without a part and after 30 minutes in all; 8 finished unused files per device, each valid for 30 minutes; at most 20 files and 1 GiB completed per device in a rolling hour (files in progress count at their declared size); `full` also when the desktop's folder for these files would pass 2 GiB or its disk would keep less than 2 GiB free.
  - Handles are reserved, released and spent exactly like picture handles. Removing a device, lowering its capability below `prompt`, switching files from devices off, turning the desktop's remote link off or changing the server drops its uploads in progress and unused files and deletes them. While the setting is off a `prompt` naming file ids answers `missing`, and `file` answers `off`.
- The only file ops are `upload` and `file`, both for a prompt. There is no op for raw keys, creating or closing panes, or reading files; `image` serves only pictures that are part of the conversation or picture files its texts name inside the allowed folders above, and only when picture sharing is on.

Reply: `{"k":"reply","re":<seq>,"ok":true,"data":{…}}` or `{"k":"reply","re":<seq>,"ok":false,"code":"…"}`. Extra codes: `timeout` (the app did not answer in 5 s, 30 s for the last part of a `file`; the desktop's page is told that deadline and never submits a `prompt` after it, but the paste itself may already be in, so for `answer`, `form`, `fill`, `interrupt`, `prompt` and `link` a device treats `timeout` as "delivered, result unknown, check the screen" and never sends the command again on its own), `unknown_op`, `busy` (8 commands are already waiting on the app), `internal` (the app's answer did not fit the protocol, or the reply would exceed the frame limit).

Unsolicited desktop → device bodies: `{"k":"panes","panes":[Pane…]}` when the list changes (at most once a second, sent to each device with a session) and `reopen`.

All text leaving the desktop (`lines`, `question`, labels, titles, names) is cleaned, redacted and clipped there: control characters and Unicode format/line-separator characters (categories Cc, Cf, Zl, Zp) are removed, then lines are clipped to 2000 chars and titles/labels to 120. Device and desktop names are cleaned the same way wherever they are displayed. `chat` texts of role `user` and `assistant` are the one exception to the removal of newlines: CR and CRLF become newline, newline and tab stay, every other character of those categories is removed, then the text is redacted and clipped to 8000 chars. A device renders such text without ever turning it into markup: no HTML, no images, no clickable links (a link is shown as its text and address). The only pictures a device shows are the ones fetched with `image`, from memory (an object URL), never from an address found in text.

## 6. Push notifications

- Device → server (after `ready`): `{"t":"push_subscribe","sub":{"endpoint":"…","keys":{"p256dh":"…","auth":"…"}}}` or `{"t":"push_unsubscribe"}`. One subscription per device. Endpoints must be `https`.
- Desktop → server: `{"t":"notify","kind":"waiting"|"done","title":"…","body":"…","pane":"<uuid>"}`. The server sends a Web Push (VAPID, TTL 600 s) to every subscribed device of that desktop (the server cannot tell whether a page is visible; the service worker always shows a notification for a push, because iOS revokes subscriptions whose pushes show nothing). `title` ≤ 80 chars, `body` ≤ 160; longer is clipped. At most 30 notifications per desktop per 10 minutes.
- The push payload is `{"kind":…,"title":…,"body":…,"pane":…}`. It carries labels only (a pane title and a workspace label), never screen text or prompts. Notifications are the one piece of pane-derived text the server can read.
- **The device shows fixed text chosen by `kind`.** The text of a push is chosen by whoever can send one (a compromised server included), so this client displays none of it: the notification is the app name plus a fixed, localised sentence ("An agent is waiting for an answer" for `waiting`, "An agent finished" for `done`; nothing else for another `kind`). `title` and `body` stay on the wire for compatibility but are not displayed; only `pane`, when it is a lowercase UUID, is used (as the click target). The service worker takes the language from a value the page stores for it, else from the browser.
- A push endpoint answering 404/410 is deleted.

## 7. Liveness and limits

- Server pings every 30 s; a connection silent for 75 s is closed. Clients reconnect with backoff (1 s doubling to 60 s, with jitter).
- Failed handshakes: 10 per client prefix per minute, then the prefix is refused for a minute. A client prefix is the IPv4 address or the IPv6 /48.
- Unauthenticated connections: at most 64 at once, and at most 8 per client prefix.
- A device may send at most 20 `cmd` frames per second (burst 40); the excess is answered `{"t":"error","code":"rate_limited"}`. When a desktop's outgoing queue is full the server drops the frame and answers the sender `{"t":"error","code":"busy"}`; it never disconnects the desktop for that.
- Text frames only; binary frames close the connection.
- After the handshake the server answers a bad frame with `{"t":"error","code":"…"}` and keeps the connection open: `bad_request` (not JSON, a required field missing or malformed, or a relayed `body` over 200 KiB; the desktop's own limit on a command is 64 KiB, 136 KiB for `file`, section 5.1), `unknown_type` (unknown `t`), `rate_limited` (a desktop's `notify` over the budget in section 6), `desktop_offline` (a device `cmd` while its desktop is not connected; being plaintext it only makes the device's in-flight commands unconfirmed, section 5.1), `busy` (the desktop's queue is full; same treatment). A handshake that fails is answered the same way and then closed; besides the codes in section 3 that includes `bad_request` (a malformed `pair_request`; a malformed desktop or device hello is answered `bad_sig`, or `unknown_device` when the device id is missing) and `no_pairing` (section 4).

## 8. What a compromised server can and cannot do

Assuming the PWA code the phone runs is the genuine one:

- Cannot run a command: it has neither a device private key nor a link key, and the desktop verifies every command against keys it stored itself.
- Cannot pair a device, even together with someone who photographed the QR: the desktop pairs only the device whose user typed the number that device displayed, and that number travels sealed under a key only that device can derive. The pairing QR must be scanned from your own computer's screen, and a pairing link that reached you any other way (a message, a web page) must not be opened: the number protects against a stranger holding the code, not against a user who is talked into pairing someone else's phone or a page that is not the yMux pairing page.
- Cannot learn a link key, even with the QR: the key comes from a key agreement whose private halves never leave the desktop and the phone.
- Cannot read or alter relayed screen text, menus, prompts or replies, and cannot make the phone show a result the desktop did not send: "delivered, result unknown" and "not delivered" come only from a sealed reply or a sealed `prev`, and `prev.seq` is exact because the desktop accepts only consecutive seqs (a dropped or reordered command ends the session instead of being skipped). It cannot make a command that ran look as if it had not, or the reverse.
- Cannot replay a command, and cannot deliver an `answer` to any menu other than the appearance the user saw.
- CAN delay a command by up to 30 s (less once the phone opens a new session, which it does whenever an outcome is unknown), and can withhold it entirely. A delayed `prompt`, `interrupt` or `link` still runs if the pane still has an agent; the phone then reports it as delivered, not as failed. If the phone page is closed or reloaded while a command is in flight, the phone has no record of it, and the relay may still deliver it within 30 s.
- CAN show the phone a list or screen that is up to about 40 s old (30 s of body age plus up to 10 s of clock-offset error from the session handshake), and keep it from updating.
- CAN force "could not confirm" outcomes, by withholding the replies and the new session that would settle a command, and can end a session at will by dropping a frame (the phone opens another).
- CAN rename a pairing request: the device name is unverified text chosen by the sender (or by a relay in between), which is why the desktop cleans it, shows it in a field of its own and never uses it to ask for the number.
- CAN see who is connected and when, the size and timing of messages, notification titles and bodies, and that several pairings belong to one phone (they share a push endpoint); can send fake notifications, which show only the fixed text for their `kind` (and carry no action beyond opening a pane); and can keep a phone or desktop from connecting or from holding a session.
- CAN serve a modified PWA. Modified code running on the phone can use the device key and link key while it runs, and code served during pairing could show a false number or capture the pairing. With the `prompt` capability and the desktop's picture-upload switch on, modified code can also put pictures (JPEG or PNG, within the caps of section 5.2, metadata stripped) into the desktop's paste-images folder and have their paths typed into a prompt; it still cannot choose a path, name or any other file type. With the setting for files on as well, it can put a file of any type the desktop does not refuse, up to 200 MiB, into the desktop's folder for them, marked as downloaded from the internet, and have its path typed into a prompt; it cannot choose the folder, and the name is cleaned. This is the limit of a web client: host the server yourself, keep it updated, and protect it like the machine it controls.

Redaction of screen text is pattern matching and best effort: it reduces what a phone shows, it does not guarantee that no secret appears.
