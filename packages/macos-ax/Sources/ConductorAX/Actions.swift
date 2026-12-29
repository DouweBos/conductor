import AppKit
import ApplicationServices

/// Input without taking over the Mac: every action goes through an element's
/// accessibility interface, or as key events posted to the target process only.
enum Actions {
    /// The deepest element of the target app at a window-relative point. The hit
    /// test runs inside the app, so windows of other apps covering it don't matter.
    static func element(at point: CGPoint, in target: Target) throws -> AXUIElement {
        let g = target.toGlobal(point)
        // Chromium answers hit tests asynchronously: the first query at a point
        // can return a coarse container, so repeat until the answer settles.
        var last: AXUIElement?
        for attempt in 0..<6 {
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(target.app, Float(g.x), Float(g.y), &hit) == .success, let hit
            else { break }
            if let last, CFEqual(last, hit) { return hit }
            last = hit
            if attempt < 5 { Thread.sleep(forTimeInterval: 0.04) }
        }
        guard let last else {
            throw DriverError(.precondition, "no element of \(target.bundleId) at (\(Int(point.x)), \(Int(point.y)))")
        }
        return last
    }

    /// Self and ancestors up to (not past) the window.
    static func lineage(_ el: AXUIElement, limit: Int = 8) -> [AXUIElement] {
        var chain = [el]
        var cur = el
        while chain.count < limit, AX.role(cur) != kAXWindowRole, let p = AX.parent(cur) {
            chain.append(p)
            cur = p
        }
        return chain
    }

    /// The deepest descendant of `root` under the global point that can be clicked.
    /// SwiftUI hit tests often stop at an enclosing scroll area or group.
    /// `offscreen` searches the whole subtree: content scrolled out of view lies
    /// outside the frames of the scroll area and groups that hold it.
    static func pressableDescendant(of root: AXUIElement, at g: CGPoint, offscreen: Bool = false) -> AXUIElement? {
        var best: AXUIElement?
        var queue = [root]
        var visited = 0
        while !queue.isEmpty, visited < 5000 {
            let el = queue.removeFirst()
            visited += 1
            for kid in AX.children(el) {
                let inside = AX.frame(kid)?.contains(g) == true
                guard inside || offscreen else { continue }
                if inside, AX.actions(kid).contains(kAXPressAction) || textRoles.contains(AX.role(kid)) { best = kid }
                queue.append(kid)
            }
        }
        return best
    }

    private static let textRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole]

    static func click(_ point: CGPoint, count: Int, in target: Target) throws {
        let g = target.toGlobal(point)
        var hit: AXUIElement
        if !target.frame.contains(g) {
            // Past the visible part of a scroll view: hit tests can't reach it, but
            // its AX frame still places it, so press it after scrolling it into view.
            guard let window = target.window, let below = pressableDescendant(of: window, at: g, offscreen: true) else {
                throw DriverError(.precondition, "nothing clickable at (\(Int(point.x)), \(Int(point.y))), "
                    + "outside the window — scroll it into view first")
            }
            reveal(below)
            hit = below
        } else {
            hit = try clickable(at: point, in: target)
        }
        if activate(hit, count: count) { return }
        guard isWebContent(hit) else {
            throw DriverError(.precondition, "\(AX.describe(hit)) has no accessibility action to click — "
                + "set CONDUCTOR_MACOS_FOREGROUND=1 to drive it with the real pointer")
        }
        // Chromium/Electron serve a reduced tree without AXPress until asked for full
        // accessibility; it takes ~1.5s to rebuild, so poll the point again.
        if enableFullAccessibility(target.app), target.frame.contains(g) {
            for _ in 0..<30 {
                Thread.sleep(forTimeInterval: 0.1)
                if let fresh = try? clickable(at: point, in: target), activate(fresh, count: count) { return }
            }
        }
        // Nothing here has a default action (e.g. plain text), but WebKit and
        // Chromium still dispatch a click to the element, which bubbles to handlers.
        for _ in 0..<max(count, 1) { AX.perform(hit, kAXPressAction) }
    }

    private static func clickable(at point: CGPoint, in target: Target) throws -> AXUIElement {
        let hit = try element(at: point, in: target)
        if !AX.actions(hit).contains(kAXPressAction),
           let inner = pressableDescendant(of: hit, at: target.toGlobal(point)) {
            return inner
        }
        return hit
    }

    /// Press, focus or select the first element of `hit`'s lineage that supports it.
    private static func activate(_ hit: AXUIElement, count: Int) -> Bool {
        for el in lineage(hit) {
            let role = AX.role(el)
            if textRoles.contains(role) {
                AX.set(el, kAXFocusedAttribute, kCFBooleanTrue)
                return true
            }
            if AX.actions(el).contains(kAXPressAction) {
                for _ in 0..<max(count, 1) { AX.perform(el, kAXPressAction) }
                return true
            }
            // Table and outline rows select rather than press.
            if role == kAXRowRole, AX.isSettable(el, kAXSelectedAttribute) {
                AX.set(el, kAXSelectedAttribute, kCFBooleanTrue)
                return true
            }
        }
        return false
    }

    static func isWebContent(_ el: AXUIElement) -> Bool {
        lineage(el, limit: 80).contains { AX.role($0) == "AXWebArea" }
    }

    /// Ask a Chromium-based app (AXEnhancedUserInterface) or Electron app
    /// (AXManualAccessibility) for its full accessibility tree. True if it wasn't on yet.
    /// Chrome reports an error on the set but applies it, so read it back instead.
    static func enableFullAccessibility(_ app: AXUIElement) -> Bool {
        var pid: pid_t = 0
        AXUIElementGetPid(app, &pid)
        let on: Bool? = AX.attr(app, "AXEnhancedUserInterface")
        if on == true { return false }
        if on == nil, !fullAccessibilityPids.insert(pid).inserted { return false }
        AX.set(app, "AXEnhancedUserInterface", kCFBooleanTrue)
        AX.set(app, "AXManualAccessibility", kCFBooleanTrue)
        return true
    }

    /// Electron can't report AXManualAccessibility back, so remember who was asked.
    private static var fullAccessibilityPids = Set<pid_t>()

    static func rightClick(_ point: CGPoint, in target: Target) throws {
        let hit = try element(at: point, in: target)
        guard let el = lineage(hit).first(where: { AX.actions($0).contains(kAXShowMenuAction) }) else {
            throw DriverError(.precondition, "\(AX.describe(hit)) has no context menu")
        }
        AX.perform(el, kAXShowMenuAction)
    }

    /// Scroll the scroll area under the point by moving its scroll bars. Deltas
    /// follow touch semantics: negative dy reveals content further down.
    static func scroll(_ point: CGPoint, dx: CGFloat, dy: CGFloat, in target: Target) throws {
        let hit = try element(at: point, in: target)
        guard let area = lineage(hit, limit: 20).first(where: { AX.role($0) == kAXScrollAreaRole }),
              let visible = AX.frame(area) else {
            throw DriverError(.precondition, "nothing scrollable at (\(Int(point.x)), \(Int(point.y)))")
        }
        scroll(area, visible: visible, dx: dx, dy: dy)
    }

    private static func scroll(_ area: AXUIElement, visible: CGRect, dx: CGFloat, dy: CGFloat) {
        let contents: [AXUIElement] = AX.attr(area, kAXContentsAttribute) ?? AX.children(area)
        let content = contents.compactMap(AX.frame).reduce(CGRect.null) { $0.union($1) }
        func move(_ barAttr: String, _ delta: CGFloat, _ contentLen: CGFloat, _ visibleLen: CGFloat) {
            guard delta != 0, let bar: AXUIElement = AX.attr(area, barAttr),
                  let value: NSNumber = AX.attr(bar, kAXValueAttribute) else { return }
            let range = contentLen - visibleLen
            guard range > 0 else { return }
            let next = min(1, max(0, value.doubleValue - Double(delta / range)))
            AX.set(bar, kAXValueAttribute, NSNumber(value: next))
        }
        move(kAXVerticalScrollBarAttribute, dy, content.height, visible.height)
        move(kAXHorizontalScrollBarAttribute, dx, content.width, visible.width)
    }

    /// Scroll every scroll area holding `el` until it's in view. SwiftUI reports
    /// AXScrollToVisible as done without scrolling, so move the scroll bars too.
    static func reveal(_ el: AXUIElement) {
        AX.perform(el, "AXScrollToVisible")
        for area in lineage(el, limit: 60) where AX.role(area) == kAXScrollAreaRole {
            guard let f = AX.frame(el), let visible = AX.frame(area), !visible.contains(f) else { continue }
            let dx = f.minX < visible.minX || f.maxX > visible.maxX ? visible.midX - f.midX : 0
            let dy = f.minY < visible.minY || f.maxY > visible.maxY ? visible.midY - f.midY : 0
            scroll(area, visible: visible, dx: dx, dy: dy)
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    static func focused(in target: Target) -> AXUIElement? {
        AX.attr(target.app, kAXFocusedUIElementAttribute)
    }

    static func inputText(_ text: String, in target: Target) {
        if let el = focused(in: target), AX.isSettable(el, kAXSelectedTextAttribute) {
            let before = AX.string(el, kAXValueAttribute)
            // Chromium accepts the insert but ignores it, so check it landed.
            if AX.set(el, kAXSelectedTextAttribute, text as CFString) {
                Thread.sleep(forTimeInterval: 0.05)
                if AX.string(el, kAXValueAttribute) != before { return }
            }
        }
        Keys.type(text, pid: target.pid)
    }

    /// Replace the focused field's contents: set its value, else select all and
    /// insert, since select-all shortcuts don't reach an inactive app.
    static func replaceText(_ text: String, in target: Target) throws {
        guard let el = focused(in: target) else {
            throw DriverError(.precondition, "no focused text field — tap one first")
        }
        if AX.isSettable(el, kAXValueAttribute), AX.set(el, kAXValueAttribute, text as CFString) {
            Thread.sleep(forTimeInterval: 0.05)
            if AX.string(el, kAXValueAttribute) == text { return }
        }
        let length = (AX.string(el, kAXValueAttribute) ?? "").utf16.count
        var all = CFRange(location: 0, length: length)
        guard let range = AXValueCreate(.cfRange, &all), AX.set(el, kAXSelectedTextRangeAttribute, range) else {
            throw DriverError(.precondition, "\(AX.describe(el)) can't be edited through accessibility")
        }
        inputText(text, in: target)
    }

    static func eraseText(_ count: Int, in target: Target) {
        guard count > 0 else { return }
        if let el = focused(in: target), let rangeValue: AXValue = AX.attr(el, kAXSelectedTextRangeAttribute),
           AX.isSettable(el, kAXSelectedTextRangeAttribute) {
            var range = CFRange()
            if AXValueGetValue(rangeValue, .cfRange, &range) {
                let start = max(0, range.location - count)
                var erase = CFRange(location: start, length: range.location - start + range.length)
                let before = AX.string(el, kAXValueAttribute)
                if let newRange = AXValueCreate(.cfRange, &erase),
                   AX.set(el, kAXSelectedTextRangeAttribute, newRange),
                   AX.set(el, kAXSelectedTextAttribute, "" as CFString) {
                    Thread.sleep(forTimeInterval: 0.05)
                    if AX.string(el, kAXValueAttribute) != before { return }
                }
            }
        }
        for _ in 0..<count { Keys.press("delete", modifiers: [], pid: target.pid) }
    }

    /// Press a menu item by its path from the menu bar, without opening menus.
    static func menu(_ path: [String], in target: Target) throws {
        guard let bar: AXUIElement = AX.attr(target.app, kAXMenuBarAttribute) else {
            throw DriverError(.precondition, "\(target.bundleId) has no menu bar")
        }
        var container = bar
        for (i, title) in path.enumerated() {
            let items = AX.children(container)
            guard let item = items.first(where: {
                (AX.string($0, kAXTitleAttribute) ?? "").compare(title, options: .caseInsensitive) == .orderedSame
            }) else {
                throw DriverError(.precondition, "menu item \"\(title)\" not found")
            }
            if i == path.count - 1 {
                if path.count == 1 {
                    throw DriverError(.precondition, "give a full path to an item, e.g. \"\(title) > …\"")
                }
                AX.perform(item, kAXPressAction)
                return
            }
            // A menu bar item or submenu item holds its AXMenu as the only child.
            guard let menu = AX.children(item).first else {
                throw DriverError(.precondition, "\"\(title)\" has no submenu")
            }
            container = menu
        }
    }

    static func launch(_ bundleId: String) throws {
        Target.bundleId = bundleId
        if !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty { return }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            throw DriverError(.precondition, "no app with bundle id \(bundleId) is installed")
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        let done = DispatchSemaphore(value: 0)
        var failure: Error?
        NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
            failure = error
            done.signal()
        }
        _ = done.wait(timeout: .now() + 30)
        if let failure { throw DriverError("launching \(bundleId) failed: \(failure.localizedDescription)") }
        // Give the app a moment to put its first window up.
        for _ in 0..<50 where !Target.visibleWindows().contains(where: {
            NSRunningApplication(processIdentifier: $0.pid)?.bundleIdentifier == bundleId
        }) {
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    static func terminate(_ bundleId: String) {
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
            app.terminate()
        }
    }
}

/// Keyboard events posted straight to one process. They never enter the system
/// HID stream, so they can't reach other apps or leave a key stuck down.
enum Keys {
    private static let source = CGEventSource(stateID: .privateState)

    private static let codes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
        "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
        "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
        "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
        "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
        "return": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "enter": 76, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]

    static func flags(_ names: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for name in names {
            switch name.lowercased() {
            case "cmd", "command", "meta": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "option", "opt": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            case "fn", "function": flags.insert(.maskSecondaryFn)
            default: break
            }
        }
        return flags
    }

    static func isKnown(_ key: String) -> Bool {
        codes[key.lowercased()] != nil || key == "+"
    }

    static func press(_ key: String, modifiers: [String], pid: pid_t) {
        var name = key.lowercased()
        var mods = flags(modifiers)
        if name == "+" {
            name = "="
            mods.insert(.maskShift)
        }
        guard let code = codes[name] else { return }
        post(code: code, flags: mods, pid: pid)
    }

    /// Type arbitrary text as unicode key events.
    static func type(_ text: String, pid: pid_t) {
        for ch in text {
            let utf16 = Array(String(ch).utf16)
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                event.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
                event.postToPid(pid)
            }
        }
    }

    private static func post(code: CGKeyCode, flags: CGEventFlags, pid: pid_t) {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            event.flags = flags
            event.postToPid(pid)
        }
    }
}
