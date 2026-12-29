---
"@houwert/conductor": patch
---

The background macOS driver can now tap web content in Chromium browsers (Dia, Chrome, Arc) and Electron apps. When a tap lands in a web view, it switches the app to full accessibility mode, so links, buttons and click handlers become pressable without moving the pointer or activating the app. macOS driver errors now say "macOS driver" instead of "iOS driver".
