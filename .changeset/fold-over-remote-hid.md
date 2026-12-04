---
'@houwert/conductor': minor
---

`set-fold`, `get-fold` and `set-orientation` on foldable simulators no longer inject a library into the simulator's locationd. They send Device Hub's own hinge and orientation events over CoreDevice's remote-HID channel from the host, so the first call no longer restarts locationd. `set-fold` now sweeps the hinge smoothly from its current angle instead of jumping. `get-fold` reads the angle from the simulator's log, which also catches Device Hub moves, and `--json` reports where the angle came from (`source`: `log`, `set` or `panel`). `set-orientation` on a foldable now always uses the orientation picker, since devicectl's readback there lags and could skip a rotation. Fold commands take a few seconds each rather than being instant once injected.
