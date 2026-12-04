# ios-fold

Hinge and orientation control for foldable iOS simulators (iPhone Duo,
Xcode 27.1+).

`tools/build-fold.sh` builds `conductor-fold`, a host-side helper, into
`packages/cli/drivers/ios-fold/`. Nothing is injected into the simulator.

## How it works

A fold is a vendor-defined HID event. Device Hub's hinge slider sends it over
CoreDevice's remote-HID channel to the guest's `dtuhidd`, which hands it to
`locationd`, whose CoreMotion relay synthesises the hinge event SpringBoard
folds on. `conductor-fold` opens that channel from the host the same way:

1. `-[SimDevice lookup:error:]` of
   `com.apple.coredevice.feature.remote.hid.vendordefined` gives a send right.
2. libxpc's simulator bridge turns it into a connection:
   `xpc_endpoint_create_mach_port_4sim` → `xpc_connection_create_from_endpoint`
   → `xpc_connection_enable_sim2host_4sim` → resume.
3. Each event is `{messageType: "IndigoVendorDefinedEvent", isBarrier: false,
   featureIdentifier, payload: {usagePage: 0xFF61, usage: 91, version: 0,
   data}}`, followed by `xpc_connection_send_barrier`. dtuhidd never replies.

The `data` record is built by the CLI (`src/drivers/ios-fold-wire.ts`, pinned
byte for byte in `tests/fold.test.ts` against a captured Device Hub event):

- Hinge: source `hinge-slider-control`, type `range`, value = angle as a
  little-endian double. 152 bytes.
- Orientation: source `orientation-picker-control`, type `enum`, value one of
  `portrait`, `pud`, `landscape-left`, `landscape-right`, `faceup`, `facedown`.

`set-fold` sweeps the hinge from its current angle with smoothstep steps 33 ms
apart (600 ms in all), so SpringBoard sees a fold rather than a jump.

The connection must stay open briefly after the last send: dtuhidd only handles
a peer's messages once its session is up, and an immediate cancel drops a
single event (multi-step sweeps hid this).

Foldables accept `devicectl device orientation set` and then ignore it, and
devicectl's readback on them lags the device, so `set-orientation` always uses
the orientation picker on a device with two integrated panels.

## Protocol

```
conductor-fold <UDID>   # stdin:
{"usagePage":65377,"usage":91,"events":[{"atMs":0,"data":"<hex>"}, ...]}
```

Each event is sent `atMs` after the first (absolute deadlines). Prints one line,
`{"ok":true,"sent":N}` or `{"ok":false,"error":"..."}`.

## Reading the angle

Nothing on the host can read the hinge: `devicectl device motion hinge-angle`
exists only in Xcode 27.1. `get-fold` instead reads the guest log, where
locationd logs `[Interpolation] Starting interpolation to <angle>` for every
hinge input it receives, so moves made from Device Hub show up too. Only the
current locationd's lines count (its relay starts over when it restarts), and
when conductor set the angle last, only lines since then are read.

Fallbacks, reported in `get-fold --json` as `source`:

- `log` — the last hinge input locationd logged.
- `set` — no input since conductor last set the angle, so that angle stands.
- `panel` — no hinge input since locationd started: the lit panel gives
  cover → 0°, inner → 180°. Can't tell book from open.

Limits: locationd doesn't log a target equal to its current angle, so a
`set-fold` to the current angle is a no-op. Reading the log takes a second or
more, so `set-fold` (which reads, sweeps, then confirms the final step in the
log) takes a few seconds rather than being instant.

## Why not the other routes

- **Conductor's Indigo channel** (`ios-hid`, for touches) can't carry it:
  backboardd's `SimHIDVirtualServiceManager` accepts only event types
  `{1, 2, 6, 11, 17}`; the hinge event is 44.
- **SpringBoard's `SBSDisplayToolService`** is gated on
  `com.apple.springboard.sbdisplay`, a restricted entitlement the simulator won't
  launch.
- **Connecting to dtuhidd from inside the guest** fails: its XPC services drop
  unprivileged guest peers. The host-side connection above is what Device Hub
  uses, and it's accepted.
