---
name: conductor-device-interact
description: Drive a running iOS simulator, Android emulator, tvOS simulator, watchOS simulator, macOS app, Vega (Amazon Fire TV) virtual device, Roku device, or Playwright web app with the conductor CLI. Use when launching apps, tapping UI elements (by selector or raw coordinate), right-clicking or hovering, typing text, scrolling/swiping, performing gestures, pressing hardware/keyboard/remote keys or keyboard shortcuts, clicking menu-bar items, opening URLs or deep links, navigating back, granting/denying app permissions, adding media to the gallery, setting GPS location or a travel route, toggling airplane mode, recording a screen video, or verifying an app change in the real running app.
---

# Conductor — device interaction

`conductor` drives a real running app the way a user would: launch it, tap,
type, scroll, and assert. It bundles its own native drivers — no second CLI to
install. Use it to verify a change in the actual app, not just in tests.

To **observe** the screen (inspect the hierarchy, screenshot, read element
state), use the `conductor-inspect` skill — it pairs with this one.

## The core loop: act → observe → act

Never tap blind, never assume the result. After every action, observe before
the next one.

1. **Observe** with `conductor capture-ui` (see `conductor-inspect`) to see the
   screen and get short element refs (`@e1`, `@e2`, …).
2. **Act** — `tap-on`, `input-text`, `scroll`, etc.
3. **Confirm** with `assert-visible` / another `capture-ui`.

```bash
conductor launch-app com.example.myapp
conductor capture-ui            # observe; get @eN refs
conductor tap-on "Sign In"      # or: conductor tap-on @e3
conductor input-text "user@example.com"
conductor assert-visible "Dashboard"
```

## Interaction commands

| Command | Purpose |
|---|---|
| `conductor launch-app <appId>` | Launch app (saved to session). **Fails if the app is already running** — check `foreground-app` and keep using it; `--restart` deliberately kills and relaunches. `--no-stop-app` resumes; `--argument key=value` passes launch args |
| `conductor stop-app [<appId>]` | Stop the app |
| `conductor tap-on <element>` | Tap by text, id, or `@eN`. `--long-press`, `--double-tap`, `--optional`, `--index <n>`, `--repeat <n> --delay <ms>`. macOS only: `--right-click`, `--hover`, `--modifiers cmd,shift` (e.g. ⌘-click) |
| `conductor tap-on --at <x,y>` | Tap a raw coordinate (px `100,200`, percent `50%,50%`, or `0-1` fraction) — no element match |
| `conductor copy-text-from <element>` | Print an element's text (and copy to the iOS clipboard). macOS: a field's value, or all the text inside a web element (`--id log`); never touches the clipboard |
| `conductor input-text <text>` | Type into the focused field. macOS: `--replace` replaces the field's whole contents (select-all shortcuts don't reach a background app) |
| `conductor erase-text [n]` | Erase n characters (default 50) |
| `conductor press-key <key>` | Press a key (Enter, Backspace, Home, …) or a remote button (`Remote Dpad Up/Down/Left/Right/Center`, `Remote Menu`, `Remote Page Up/Down` on tvOS and Android TV, and `Remote Guide` on tvOS) for tvOS / Android TV / vega / roku. `--long-press` / `--duration <seconds>` holds it; `--measure` times the response (see `conductor-profiler`). On macOS also shortcuts: `cmd+s`, `cmd+shift+z`, `ctrl+tab`, arrows, `F1`–`F12` |
| `conductor hide-keyboard` | Dismiss the on-screen keyboard |
| `conductor menu "<Menu> > <Item>"` | macOS: click through the menu bar, e.g. `menu "File > Export > PDF…"` |
| `conductor back` | Press back |
| `conductor scroll [--direction down\|up\|left\|right]` | Scroll |
| `conductor scroll-until-visible <element> [--direction] [--timeout ms]` | Scroll until element appears |
| `conductor swipe --direction <dir>` / `--start <x,y> --end <x,y> [--duration ms]` | Swipe. On macOS a swipe scrolls (scroll wheel); add `--drag` to press, drag and release instead |
| `conductor window list` / `window focus "<title>"` / `window focus --url <text>` | macOS: list the app's windows (title, URL, driven/key), or drive one without raising it: every later command (taps, typing, screenshots, inspect) goes to it, and fails if it closes rather than falling back. A unique title substring or page-URL substring. `--raise` also makes it the key window; `--clear` follows the front window again |
| `conductor tab list` / `tab focus --url <text>\|--title <text>` | macOS browser: the driven window's tabs with full URLs; make one current. Chrome/Brave/Edge/Vivaldi/Safari switch in the background; Dia and Arc need `--raise` (or `open-link <url>` in the current tab instead) |
| `conductor open-link <url> [--in-tab]` | Open a URL / deep link. macOS browser: loads in the current tab of the driven window, in the background, with no new window; `--in-tab` fails instead of falling back to `open` |
| `conductor pinch [--scale N] [--center x,y]` | Two-finger pinch (scale<1 out, >1 in) |
| `conductor rotate-gesture [--degrees N] [--center x,y]` | Two-finger rotate |
| `conductor gesture <json\|--file path>` | Play a multi-touch path |
| `conductor set-permissions <perm=value>...` | Grant/deny app permissions (`camera=allow photos=deny`, `all=allow`) |
| `conductor add-media <path>...` | Push image/video files into the device gallery |
| `conductor set-airplane-mode <on\|off>` / `toggle-airplane-mode` | Airplane mode (Android only) |
| `conductor travel <lat,lng>... [--speed <m/s>]` | Move GPS through a route of coordinates |
| `conductor record-video start [--out <path>]` / `record-video stop` | Record a screen **video** (iOS/Android; macOS: an H.264 .mp4 of the target app's window, background driver only). Distinct from `flow record` (which records a YAML flow) |
| `conductor clipboard read` / `clipboard write <text>` / `paste` | Clipboard (iOS) |
| `conductor list-options [command]` | List valid values for enumerated params |
| `conductor input-server` | Start (if needed) and print the streaming-input WebSocket URL for the device |
| `conductor stream-server` | Start (if needed) and print the live video-stream WebSocket URL for the device |

## Streaming input (host IDEs)

For continuous, low-latency input (live drags, fast typing) a host IDE can open
one persistent WebSocket per device instead of spawning a command per event.
`conductor input-server` ensures the daemon + driver are up and prints the
loopback URL (`ws://127.0.0.1:<port>/input`; also in `daemon-status --json` as
`inputPort`). The server sends a `hello` with per-platform capabilities, then
accepts normalized (0..1) frames: `pointer{id,phase,x,y}`, `key{code,mods,down}`,
`text{value}`, `button{name}`, `scroll{x,y,dx,dy}`, `tvremote{button}`. Conductor
owns coord→device translation and keymaps. For scripted, one-off actions use the
discrete commands above — this is for interactive host UIs.

## Streaming video (host IDEs / device viewers)

For live device mirroring, `conductor stream-server` ensures the daemon + capture
backend are up and prints the loopback URL
(`ws://127.0.0.1:<port>/stream?device=<id>&platform=<ios|tvos|watchos|android|web|macos>`; also
in `daemon-status --json` as `streamPort`). One capture fans out to N subscribers.
On connect the server sends a JSON `config` frame
(`{t:"config",codec:"h264",width,height,rotation,fps,sps,pps,avcC,codecString}`),
then **binary** frames — each one H.264 Annex B access unit, keyframe-led; a late
joiner gets the cached config + a keyframe immediately. iOS/tvOS simulators
(host-side SimulatorKit → VideoToolbox capture) and macOS (the background driver
streams the target app's window via ScreenCaptureKit; a resize re-sends `config`
at the new size); Android/web are follow-ons.
This is capture only — input stays on `input-server`. For a still image use
`screenshot` / `capture-ui`; this socket is for continuous low-latency mirroring.

## Discovering valid values

Several commands only accept a fixed set of values (`press-key <key>`,
`--direction`, `set-orientation`, `set-viewport --preset`/`--color-scheme`,
`logs --level`/`--source`, `--platform`). Don't guess — list them:

- `conductor <command> --options` — valid values for that command, e.g.
  `conductor press-key --options`, `conductor swipe --options`.
- `conductor list-options [command|param]` — same data; with no argument it
  lists every enumerated parameter, or filter by name (`list-options direction`).
- Add `--json` for machine-readable output.

## Selecting elements

Positional `<element>` matches **accessibility id first, then visible text**.
Disambiguate when multiple match:

- `--id <id>` / `--text <text>` — id-only / text-only matching
- `--index <n>` — nth match (0-based)
- `--below` / `--above` / `--left-of` / `--right-of <text>` — relative position
- `--focused`, `--enabled`, `--checked`, `--selected` — state filters
- `--timeout <ms>` — wait for the element to appear
- `--optional` — missing element is a no-op, not an error
- `@eN` — exact element from the **last `capture-ui`** (cached coords, ephemeral
  ~60s; re-capture after navigating)

If you can't find an element, run `conductor inspect` or `capture-ui` to see the
real ids and texts rather than guessing.

## ⚠️ Don't reset state to "fix" navigation

Never use `launch-app --clear-state`, `clear-state`, or `--clear-keychain` to
clear focus or navigation — they **wipe user data and sign the user out**, and
can't be undone without their credentials. Navigate out with `back` / Menu, or
relaunch without the flag. (See `conductor-device-setup`.)

## Tips

- `--device <id>` / `--device-name <name>` targets a device; `--platform <ios|android|tvos|watchos|web|vega|roku|macos>` scopes by platform.
- macOS (`--device macos`) works in the background on the app from `launch-app`: clicks press the element's accessibility action and keys go to that app only, so the user's pointer and keyboard are untouched. Coordinates are relative to its main window; child panels and hover cards over it are included in `inspect` and screenshots and marked `(overlay)` in `window list`. The app stays inactive, so none of its windows is key: keys reach its main window, not an open panel, and handlers that check `isKeyWindow` ignore them. `tap-on` an element scrolled out of view presses it and scrolls it into view. Web content in Chromium browsers (Dia, Chrome, Arc) and Electron apps is tappable too: the first tap there switches the app to full accessibility mode (about 2s), and later taps are instant. Web forms work in a window the user isn't in: `inspect` lists inputs, switches, checkboxes, selects, comboboxes and listbox options with state (`on`/`off`, `checked`, `selected`, `expanded`, `disabled`) and DOM ids, and table rows with their cells (find a row's "Configure" link under it); `tap-on @eN` / `--id`, `input-text` sets the field's value (trusted input events), and a dropdown, whether a native `<select>`, an ARIA combobox or an Angular Material `mat-select`, is picked with `tap-on` on it, then `input-text "<option text>"` (it opens the listbox if needed and presses the matching option), or by tapping the option's `@eN` from `inspect` while it's open. Don't use `press-key Down/Enter` for this. A Chromium window that is completely covered is refused (its page stops updating): leave a sliver of it showing. `press-key` only reaches the app's key window, so it's refused for another window: tap the Save button instead of pressing Return, or `window focus --raise`. `--window "<title>"` / `--window-url <text>` on any command drives that window for that command only, without changing the pin other agents sharing the driver rely on. Coordinates are window points; `take-screenshot` prints the pixel scale. `--hover`, `--long-press`, `--modifiers`, `swipe --drag` and gestures need the foreground driver (`CONDUCTOR_MACOS_FOREGROUND=1`, which takes over the real mouse and keyboard). `back` is a no-op. Setup and approvals are in `conductor-device-setup`.
- Vega (Amazon Fire TV) is D-pad driven: navigate with `press-key "Remote Dpad …"`; coordinate `tap-on` also works. `open-link`, `set-location`, gestures, and clipboard are unsupported. See `conductor-device-setup`.
- Apple TV (tvOS) is focus-driven and has **no touch surface automation**: XCTest
  refuses remote swipe gestures ("Swipe events are only implemented for iOS,
  visionOS, and watchOS"), so `swipe`/`scroll` are unavailable. Navigate with
  `press-key "Remote Dpad Up/Down/Left/Right"` and `"Remote Dpad Center"`; for
  long lists use `press-key "Remote Page Up"` / `"Remote Page Down"` (tvOS 14.3+;
  also mapped on Android TV), which move a screenful at a time when the app
  honours them. `"Remote Guide"` (14.3+) and
  `"Remote TV Provider"` / `"Remote One Two Three"` / `"Remote Four Colors"`
  (18.1+) are also available. `--duration <seconds>` holds a button for
  accelerated scrolling.
- Apple Watch (watchOS, simulator only) takes one-finger touch: `tap-on`, `swipe`,
  `--long-press` work; multi-touch gestures don't. `scroll --direction up|down`
  turns the Digital Crown (half a turn ≈ one screen); horizontal pages use `swipe`.
  `press-key Home` presses the crown (app → watch face → app grid), `back` (or
  `press-key Back`) taps the navigation bar's back button, and
  `press-key "Digital Crown Up"/"Digital Crown Down"`, `Action` (Ultra only), and
  `"Double Tap"` (hand gesture) are available. Text fields open a system input
  sheet: `tap-on` the field first, then `input-text` types into the sheet and
  presses Done to commit. `launch-app --inject` / `native-*` are unsupported.
- Roku is D-pad only — there is no touch. `tap-on <selector>` resolves the element but presses `Select`, which activates whatever currently holds **focus**, so navigate focus onto the target with `press-key "Remote Dpad …"` first and use `tap-on` to confirm. `scroll`/`swipe` become repeated D-pad presses in the direction the content moves. `open-link` needs an app id (it becomes a channel launch parameter). Only sideloaded dev-mode channels are inspectable. See `conductor-device-setup`.
- Add `--json` for machine-readable output; failed assertions exit non-zero.
- Run a per-session daemon for many commands (see `conductor-device-setup`).
- `conductor <command> --help` for exact flags.
