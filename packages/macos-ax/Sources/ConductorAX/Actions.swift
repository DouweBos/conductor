import AppKit
import ApplicationServices

/// Input without taking over the Mac: every action goes through an element's
/// accessibility interface, or as key events posted to the target process only.
enum Actions {
    /// The deepest element of the target app at a window-relative point. The hit
    /// test runs inside the app, so windows of other apps covering it don't matter.
    static func element(at point: CGPoint, in target: Target, hint: CGRect? = nil) throws -> AXUIElement {
        let g = target.toGlobal(point)
        // Hit tests can't see through Chromium popups over the driven window's other
        // content, and can't see the driven window at all when Chromium misjudges its
        // z-order; the element the CLI resolved settles it.
        if let hint, let window = target.window,
           let exact = element(in: window, frame: CGRect(origin: target.toGlobal(hint.origin), size: hint.size), at: g) {
            return exact
        }
        // Chromium answers hit tests asynchronously: the first query at a point
        // can return a coarse container, so repeat until the answer settles.
        var last: AXUIElement?
        for attempt in 0..<6 {
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(target.app, Float(g.x), Float(g.y), &hit) == .success, let hit
            else { break }
            if let last, CFEqual(last, hit) { break }
            last = hit
            if attempt < 5 { Thread.sleep(forTimeInterval: 0.04) }
        }
        // The hit test answers for one of the app's windows at that point, and Chromium's
        // idea of which is on top can be wrong: anything outside the driven window is
        // never used; look inside the driven window by frame instead.
        if let window = target.window, last.map({ owner(of: $0).map { CFEqual($0, window) } ?? false }) != true {
            if let inside = deepest(in: window, at: g) { return inside }
            throw DriverError(.precondition, "nothing in the driven window at (\(Int(point.x)), \(Int(point.y)))")
        }
        guard let last else {
            throw DriverError(.precondition, "no element of \(target.bundleId) at (\(Int(point.x)), \(Int(point.y)))")
        }
        return last
    }

    /// The element of `root` with this global frame (to the point) that contains `g`.
    static func element(in root: AXUIElement, frame: CGRect, at g: CGPoint) -> AXUIElement? {
        func near(_ r: CGRect) -> Bool {
            abs(r.minX - frame.minX) < 1.5 && abs(r.minY - frame.minY) < 1.5
                && abs(r.width - frame.width) < 1.5 && abs(r.height - frame.height) < 1.5
        }
        var found: AXUIElement?
        var stack = [root]
        var visited = 0
        while let el = stack.popLast(), visited < 8000 {
            visited += 1
            // The deepest match wins: a label's text can share its control's frame.
            if let f = AX.frame(el), f.contains(g), near(f) { found = el }
            stack.append(contentsOf: AX.children(el).reversed())
        }
        return found
    }

    static func owner(of el: AXUIElement) -> AXUIElement? {
        if AX.role(el) == kAXWindowRole { return el }
        return AX.attr(el, kAXWindowAttribute)
    }

    /// The deepest element under the global point, found by frames rather than a hit test.
    /// Containers don't always enclose their children, so every branch at the point is searched.
    static func deepest(in root: AXUIElement, at g: CGPoint) -> AXUIElement? {
        var best: (el: AXUIElement, depth: Int)?
        var stack: [(AXUIElement, Int)] = [(root, 0)]
        var visited = 0
        while let (el, depth) = stack.popLast(), visited < 8000 {
            visited += 1
            // Reversed, so later siblings (painted on top) are visited first and win ties.
            for kid in AX.children(el).reversed() {
                guard AX.frame(kid)?.contains(g) == true else { continue }
                if best == nil || depth + 1 > best!.depth { best = (kid, depth + 1) }
                stack.append((kid, depth + 1))
            }
        }
        return best?.el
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

    static func click(_ point: CGPoint, count: Int, in target: Target, hint: CGRect? = nil) throws {
        try requireVisible(target)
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
            hit = try clickable(at: point, in: target, hint: hint)
        }
        let web = isWebContent(hit)
        if web, let popup = lineage(hit).first(where: { AX.role($0) == kAXPopUpButtonRole }) {
            // A <select> opens a native menu that blocks the app until dismissed; focus it
            // instead and pick the option with input-text.
            AX.set(popup, kAXFocusedAttribute, kCFBooleanTrue)
            return
        }
        if activate(hit, count: count) { return }
        guard web else {
            throw DriverError(.precondition, "\(AX.describe(hit)) has no accessibility action to click — "
                + "set CONDUCTOR_MACOS_FOREGROUND=1 to drive it with the real pointer")
        }
        // Chromium/Electron serve a reduced tree without AXPress until asked for full
        // accessibility; it takes ~1.5s to rebuild, so poll the point again.
        if enableFullAccessibility(target.app), target.frame.contains(g) {
            for _ in 0..<30 {
                Thread.sleep(forTimeInterval: 0.1)
                if let fresh = try? clickable(at: point, in: target, hint: hint), activate(fresh, count: count) { return }
            }
        }

        // Nothing here has a default action (e.g. plain text), but WebKit and
        // Chromium still dispatch a click to the element, which bubbles to handlers.
        for _ in 0..<max(count, 1) { AX.perform(hit, kAXPressAction) }
    }

    private static func clickable(at point: CGPoint, in target: Target, hint: CGRect? = nil) throws -> AXUIElement {
        let hit = try element(at: point, in: target, hint: hint)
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
            // A web combobox can be a button (role=combobox) that opens a list: press that one.
            if textRoles.contains(role), role != kAXComboBoxRole || !isWebContent(el)
                || (AX.attr(el, "AXEditableAncestor") as AXUIElement?) != nil {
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

    /// Whether the window's web view serves Chromium's full tree. Only the full tree
    /// reports AXLanguage on the web area; WebKit always has its default actions.
    static func hasFullTree(_ window: AXUIElement) -> Bool {
        guard let area = Target.webArea(in: window) else { return true }
        var names: CFArray?
        AXUIElementCopyAttributeNames(area, &names)
        if ((names as? [String]) ?? []).contains("AXLanguage") { return true }
        var queue = [area], visited = 0
        while !queue.isEmpty, visited < 400 {
            let el = queue.removeFirst()
            visited += 1
            if AX.actions(el).contains(kAXPressAction) { return true }
            queue += AX.children(el)
        }
        return false
    }

    /// Chromium pauses a page whose window is completely covered: its tree goes stale and
    /// input can't be checked, so refuse rather than act blind.
    static func requireVisible(_ target: Target) throws {
        guard let window = target.window, let area = Target.webArea(in: window), isChromium(area),
              target.isCovered() else { return }
        throw DriverError(.precondition, coveredMessage(window))
    }

    static func isChromium(_ webArea: AXUIElement) -> Bool {
        var names: CFArray?
        AXUIElementCopyAttributeNames(webArea, &names)
        return ((names as? [String]) ?? []).contains("ChromeAXNodeId")
    }

    static func coveredMessage(_ window: AXUIElement) -> String {
        let title = AX.string(window, kAXTitleAttribute) ?? ""
        return "\"\(title)\" is completely covered by other windows, and Chromium doesn't update a hidden page's "
            + "accessibility tree (or repaint it) until part of it shows. Leave any part of the window "
            + "uncovered, or run `conductor window focus \"\(title)\" --raise` once"
    }

    /// Before driving a window: ask its web view for the full tree and wait for it.
    /// Returns a warning when the window is covered, since Chromium pauses hidden pages.
    static func prepareWebContent(_ target: Target) -> String? {
        guard let window = target.window, Target.webArea(in: window) != nil else { return nil }
        let covered = target.isCovered()
        if !hasFullTree(window) {
            enableFullAccessibility(target.app)
            if !covered {
                for _ in 0..<30 where !hasFullTree(window) { Thread.sleep(forTimeInterval: 0.1) }
            }
        }
        return covered ? coveredMessage(window) : nil
    }

    /// Whether key events posted to the app reach this window: AppKit routes them to the
    /// key window, else the main one.
    static func isKeyWindow(_ window: AXUIElement, of app: AXUIElement) -> Bool {
        let key: AXUIElement? = AX.attr(app, kAXFocusedWindowAttribute) ?? AX.attr(app, kAXMainWindowAttribute)
        return key.map { CFEqual($0, window) } ?? true
    }

    /// Keys can only be posted to the whole app; refuse rather than type into another window.
    static func requireKeyWindow(_ target: Target, for what: String) throws {
        guard let window = target.window, !isKeyWindow(window, of: target.app) else { return }
        let key: AXUIElement? = AX.attr(target.app, kAXFocusedWindowAttribute) ?? AX.attr(target.app, kAXMainWindowAttribute)
        let keyTitle = key.flatMap { AX.string($0, kAXTitleAttribute) } ?? "another window"
        let title = AX.string(window, kAXTitleAttribute) ?? ""
        throw DriverError(.precondition, "\(what) would go to \"\(keyTitle)\", \(target.bundleId)'s key window, not the "
            + "driven window \"\(title)\": an app in the background only takes keys in its key window. "
            + "Fill fields with input-text, which sets them directly; tap buttons instead of pressing Return; "
            + "or run `conductor window focus \"\(title)\" --raise` to make it the key window")
    }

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
        try requireVisible(target)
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

    /// The focused element of the driven window. The app reports focus in its key
    /// window only, so for any other window look for it.
    static func focused(in target: Target) -> AXUIElement? {
        let appFocus: AXUIElement? = AX.attr(target.app, kAXFocusedUIElementAttribute)
        guard let window = target.window else { return appFocus }
        if let appFocus, owner(of: appFocus).map({ CFEqual($0, window) }) == true { return appFocus }
        var queue = [window], visited = 0
        var found: AXUIElement?
        while !queue.isEmpty, visited < 6000 {
            let el = queue.removeFirst()
            visited += 1
            // Keep the deepest: a web area reports focus along with the field inside it.
            if visited > 1, (AX.attr(el, kAXFocusedAttribute) as Bool?) == true { found = el }
            queue += AX.children(el)
        }
        return found
    }

    static func inputText(_ text: String, in target: Target) throws {
        try requireVisible(target)
        if let el = focused(in: target), isWebContent(el) {
            if AX.role(el) == kAXPopUpButtonRole {
                try choose(text, in: el, target: target)
                return
            }
            // A select-like combobox (ARIA role=combobox button, Angular Material mat-select)
            // has no text to type into: pick the option from its listbox instead.
            if AX.role(el) == kAXComboBoxRole, (AX.attr(el, "AXEditableAncestor") as AXUIElement?) == nil {
                try chooseFromListbox(text, for: el, target: target)
                return
            }
            if insertValue(text, into: el) { return }
        }
        if let el = focused(in: target), AX.isSettable(el, kAXSelectedTextAttribute) {
            let before = AX.string(el, kAXValueAttribute)
            // Chromium accepts the insert but ignores it, so check it landed.
            if AX.set(el, kAXSelectedTextAttribute, text as CFString) {
                Thread.sleep(forTimeInterval: 0.05)
                if AX.string(el, kAXValueAttribute) != before { return }
            }
        }
        try requireKeyWindow(target, for: "Typing")
        Keys.type(text, pid: target.pid)
    }

    /// Insert at the caret by setting the whole value: Chromium ignores AXSelectedText,
    /// but a value set fires real input and change events, in any window.
    private static func insertValue(_ text: String, into el: AXUIElement) -> Bool {
        guard AX.isSettable(el, kAXValueAttribute) else { return false }
        let value = (AX.string(el, kAXValueAttribute) ?? "") as NSString
        var range = CFRange(location: value.length, length: 0)
        if let r: AXValue = AX.attr(el, kAXSelectedTextRangeAttribute) { AXValueGetValue(r, .cfRange, &range) }
        let loc = min(max(range.location, 0), value.length)
        let len = min(max(range.length, 0), value.length - loc)
        let next = value.replacingCharacters(in: NSRange(location: loc, length: len), with: text)
        guard AX.set(el, kAXValueAttribute, next as CFString) else { return false }
        Thread.sleep(forTimeInterval: 0.05)
        guard AX.string(el, kAXValueAttribute) == next else { return false }
        var caret = CFRange(location: loc + (text as NSString).length, length: 0)
        if let r = AXValueCreate(.cfRange, &caret) { AX.set(el, kAXSelectedTextRangeAttribute, r) }
        return true
    }

    /// Pick a <select> option by its label: open the native menu, press the option, close it.
    static func choose(_ label: String, in popup: AXUIElement, target: Target) throws {
        func options() -> [AXUIElement] {
            AX.children(popup).filter { AX.role($0) == kAXMenuRole }.flatMap(AX.children)
                .filter { AX.role($0) == kAXMenuItemRole }
        }
        let expanded = { (AX.attr(popup, "AXExpanded") as Bool?) == true }
        for attempt in 0..<2 where !expanded() {
            AX.perform(popup, kAXPressAction)
            for _ in 0..<20 where !expanded() { Thread.sleep(forTimeInterval: 0.05) }
            if attempt == 0, expanded() { break }
        }
        let items = options()
        let text = { (el: AXUIElement) in AX.string(el, kAXValueAttribute) ?? AX.string(el, kAXTitleAttribute) ?? "" }
        let match = items.first { text($0).compare(label, options: .caseInsensitive) == .orderedSame }
            ?? items.first { text($0).range(of: label, options: [.caseInsensitive, .anchored]) != nil }
            ?? items.first { text($0).range(of: label, options: .caseInsensitive) != nil }
        if let match { AX.perform(match, kAXPressAction) }
        // Escape only while the menu is open: otherwise it would reach the app's key window.
        // AXExpanded lags the menu by a moment, so wait for each Escape to land.
        for _ in 0..<3 {
            for _ in 0..<6 where expanded() { Thread.sleep(forTimeInterval: 0.05) }
            guard expanded() else { break }
            Keys.press("escape", modifiers: [], pid: target.pid)
            for _ in 0..<20 where expanded() { Thread.sleep(forTimeInterval: 0.05) }
        }
        guard match != nil else {
            throw DriverError(.precondition, "\(AX.describe(popup)) has no option \"\(label)\" (options: "
                + items.map { "\"\(text($0))\"" }.joined(separator: ", ") + ")")
        }
    }

    /// Open a web combobox's listbox (if it isn't open) and press the option whose
    /// text matches. The listbox often lives elsewhere in the page (mat-select puts it
    /// in an overlay at the end of <body>), so it's found among the window's open lists.
    static func chooseFromListbox(_ label: String, for box: AXUIElement, target: Target) throws {
        guard let window = target.window else { throw DriverError(.precondition, "no driven window") }
        let expanded = { (AX.attr(box, "AXExpanded") as Bool?) == true }
        let before = boxText(box)
        if !expanded() { AX.perform(box, kAXPressAction) }
        var items: [AXUIElement] = []
        for _ in 0..<30 {
            items = listboxOptions(in: window)
            if !items.isEmpty { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        let match = items.first { optionText($0).compare(label, options: .caseInsensitive) == .orderedSame }
            ?? items.first { optionText($0).range(of: label, options: [.caseInsensitive, .anchored]) != nil }
            ?? items.first { optionText($0).range(of: label, options: .caseInsensitive) != nil }
        guard let match else {
            if expanded() { AX.perform(box, kAXPressAction) } // close it again
            throw DriverError(.precondition, items.isEmpty
                ? "\(AX.describe(box)) opened no listbox with options"
                : "\(AX.describe(box)) has no option \"\(label)\" (options: "
                    + items.map { "\"\(optionText($0))\"" }.joined(separator: ", ") + ")")
        }
        // Options handle click (mat-option) or pointerdown; AXPress dispatches both. Some
        // listen on an inner element, so fall back to the text inside.
        var candidates = [match]
        var queue = AX.children(match)
        while let el = queue.first, candidates.count < 4 {
            queue.removeFirst()
            if AX.role(el) == kAXStaticTextRole { candidates.append(el) }
            queue += AX.children(el)
        }
        for el in candidates {
            AX.perform(el, kAXPressAction)
            for _ in 0..<12 {
                Thread.sleep(forTimeInterval: 0.05)
                if boxText(box) != before || listboxOptions(in: window).isEmpty { return }
            }
        }
        throw DriverError(.precondition, "pressed option \"\(optionText(match))\" but \(AX.describe(box)) didn't change")
    }

    private static func boxText(_ box: AXUIElement) -> String {
        (AX.string(box, kAXValueAttribute) ?? "") + "|" + (AX.string(box, kAXTitleAttribute) ?? "")
            + "|" + (AX.string(box, kAXDescriptionAttribute) ?? "")
    }

    /// Options of the visible listboxes in the window: Chromium exposes role=option
    /// items as children of an AXList (as static text, or groups for rich options).
    static func listboxOptions(in window: AXUIElement) -> [AXUIElement] {
        var out: [AXUIElement] = []
        var queue = [window]
        var visited = 0
        while !queue.isEmpty, visited < 6000 {
            let el = queue.removeFirst()
            visited += 1
            let role = AX.role(el)
            if role == kAXListRole, AX.string(el, kAXSubroleAttribute).map({ $0.isEmpty }) ?? true,
               isWebContent(el), let f = AX.frame(el), f.width > 1, f.height > 1 {
                out += AX.children(el).filter { AX.frame($0).map { $0.width > 1 && $0.height > 1 } ?? false }
                    .flatMap { AX.role($0) == kAXGroupRole && optionText($0).isEmpty ? AX.children($0) : [$0] }
                continue
            }
            queue += AX.children(el)
        }
        return out
    }

    static func optionText(_ el: AXUIElement) -> String {
        for attr in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
            if let t = AX.string(el, attr)?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        }
        var texts: [String] = []
        var queue = AX.children(el)
        while let k = queue.first, texts.count < 8 {
            queue.removeFirst()
            if AX.role(k) == kAXStaticTextRole, let t = AX.string(k, kAXValueAttribute), !t.isEmpty { texts.append(t) }
            queue += AX.children(k)
        }
        return texts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Replace the focused field's contents: set its value, else select all and
    /// insert, since select-all shortcuts don't reach an inactive app.
    static func replaceText(_ text: String, in target: Target) throws {
        try requireVisible(target)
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
        try inputText(text, in: target)
    }

    static func eraseText(_ count: Int, in target: Target) throws {
        guard count > 0 else { return }
        try requireVisible(target)
        if let el = focused(in: target), isWebContent(el), AX.isSettable(el, kAXValueAttribute) {
            let value = (AX.string(el, kAXValueAttribute) ?? "") as NSString
            var range = CFRange(location: value.length, length: 0)
            if let r: AXValue = AX.attr(el, kAXSelectedTextRangeAttribute) { AXValueGetValue(r, .cfRange, &range) }
            let end = min(max(range.location + range.length, 0), value.length)
            let start = range.length > 0 ? range.location : max(0, end - count)
            let next = value.replacingCharacters(in: NSRange(location: start, length: end - start), with: "")
            if AX.set(el, kAXValueAttribute, next as CFString) {
                var caret = CFRange(location: start, length: 0)
                if let r = AXValueCreate(.cfRange, &caret) { AX.set(el, kAXSelectedTextRangeAttribute, r) }
                return
            }
        }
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
        try requireKeyWindow(target, for: "Deleting text")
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
