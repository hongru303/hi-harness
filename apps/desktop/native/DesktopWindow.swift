import AppKit
import Foundation
import WebKit
import UniformTypeIdentifiers
import UserNotifications

// 只在真实标题栏高度内接收拖动，不把整个 WebView 设为可拖动。
private final class DesktopTitlebarDragView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        let kinds: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        for kind in kinds {
            guard let button = window?.standardWindowButton(kind),
                  !button.isHiddenOrHasHiddenAncestor else { continue }
            if convert(button.bounds, from: button).contains(local) { return nil }
        }
        return super.hitTest(point)
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
}

// Bundled UI, or the explicitly selected development origin, may invoke this bridge.
// 原生宿主管理账号凭据，安装版通过私有管道同步诊断会话，凭据不进入 WebView。
@MainActor final class DesktopWindow: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandlerWithReply, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate {
    var onMonitoring: (([String: Any]) -> Void)?
    var onDiagnosticSessionChanged: ((DesktopCredential?) -> Void)?
    var onLaunchContentReady: ((NSWindow) -> Void)?
    var ownsManagementTarget: ((CollectorConfig) -> Bool)?
    var onSettings: (() -> Void)?
    var storageDirectory: URL?
    var onStorageInstances: (([String: Any], @escaping () -> Bool) async throws -> [String: Any])?
    private var storageBusy = false
    private var storagePreview: (id: String, revision: String, logs: [DesktopStorageFile], packages: [DesktopStorageFile])?
    var onCodexAccountChange: ((String, String?, Bool, @escaping () -> Bool) async throws -> Void)?
    var onboardingScan: Task<Data, Error>?
    var onboardingInstallationsScan: Task<Data, Error>?
    var onCancelCodexLogin: (() -> Void)?
    var onApplyEmbeddingSettings: (() async throws -> Void)?
    var onSetCodexIsolation: ((Bool) async throws -> Void)?
    var codexIsolation: Bool?
    var onPreviewCodexArchive: (() async throws -> [String])?
    var onConfirmCodexArchive: (([String]) async throws -> CodexArchiveResult)?
    private var archivePreview: [String]?
    private var codexSettingsBusy = false
    var checkCodexConnection = false
    var onCheckCodexHealth: (() async throws -> Bool)?
    var codexWarning: CodexEnvironmentIssue?
    var onFinishOnboarding: (() async throws -> Void)?
    var onFirstDesktopPaint: (() -> Void)?
    var codexCliProgress: CodexCliProgress? { didSet { publishCodexCliProgress() } }
    private lazy var channelActions = installedChannelActions(config)
    func channelProgress(_ progress: [String: Any], connection: String, revision: String) {
        guard identity.revision == revision, let web = webView, location.allows(web.url) else { return }
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-channel-progress', {detail: {identity, connectionId, progress}}))",
            arguments: ["identity": revision, "connectionId": connection, "progress": progress], in: nil, in: .page, completionHandler: nil)
    }
    private let config: CollectorConfig
    private var window: NSWindow!
    private var titlebarDragHeight: NSLayoutConstraint?
    private var windowButtonBounds: [ObjectIdentifier: NSRect] = [:]
    private var developerToolsWindow: NSWindow?
    private weak var developerToolsWebView: WKWebView?
    private var startupComposerLogged = false
    private var imagePreviews: [DesktopImagePreview] = []
    private lazy var pets = DesktopPets(accounts: accounts, config: config)
    private lazy var companion = DesktopCompanion(accounts: accounts, config: config, pets: pets)
    private var visibleConversationId: String? { didSet { if oldValue != visibleConversationId { queuePresence() } } }
    private var visibleTaskId: String? { didSet { if oldValue != visibleTaskId { queuePresence() } } }
    private var presenceTimer: Timer?
    private var presenceSend: Task<Void, Never>?
    private func queuePresence() {
        guard presenceTimer != nil else { return }
        presenceSend?.cancel()
        presenceSend = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard !Task.isCancelled, let self, let credential = try? self.identity.current() else { return }
            let foreground = self.isUpdateWindowActive
            var body: [String: Any] = ["deviceId": self.config.deviceId, "observedAt": Int(Date().timeIntervalSince1970 * 1000),
                "foreground": foreground, "active": CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .init(rawValue: UInt32.max)!) < 60]
            if foreground { body["conversationId"] = self.visibleConversationId; body["taskId"] = self.visibleTaskId }
            // Presence is transient. The heartbeat repairs a dropped sample.
            _ = try? await self.request("/v1/outputs/presence", post: true, body: body, credential: credential)
        }
    }
    private func stopPresence() {
        presenceTimer?.invalidate(); presenceTimer = nil; presenceSend?.cancel()
    }
    private var pendingCompanionItem: CompanionItem?
    private var pendingPetSettings = false
    private var pendingPetImport: URL?
    private var petLinkBusy = false
    private var companionPageReady = false
    private var pendingCompanionTarget: UUID?
    private var pendingBudgetPage = false
    private var assetTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var breadcrumbs: [[String: Any]] = []
    private var breadcrumbsDropped = 0
    private var breadcrumbFlush: Task<Void, Never>?
    private var breadcrumbIdentity: String?
    private let breadcrumbClock = ISO8601DateFormatter()
    private let transport = LocalTransport()
    private lazy var sync = DesktopSync(session: transport.session)
    private lazy var accounts = DesktopAccounts(config: config, transport: transport, requiresLogin: requiresLogin, ownsManagementTarget: { [weak self] target in self?.ownsManagementTarget?(target) == true })
    private lazy var collector = DesktopCollector(config: config, accounts: accounts)
    private let collectNotifications: Bool
    var identity: DesktopIdentity { accounts.identity }
    private let requiresLogin: Bool
    private weak var webView: WKWebView?
    private let initialPage: String
    private let location: DesktopLocation
    private let startupWarnings: [String]
    private let updates: DesktopUpdates?
    private let egoLite = EgoLiteInstaller.shared
    init(config: CollectorConfig, location: DesktopLocation, initialPage: String = "connections", requiresLogin: Bool = false, collectNotifications: Bool = true, startupWarnings: [String] = [], updates: DesktopUpdates? = nil) { self.config = config; self.location = location; self.initialPage = initialPage; self.requiresLogin = requiresLogin; self.collectNotifications = collectNotifications; self.startupWarnings = startupWarnings; self.updates = updates; super.init() }

    #if HH_DESKTOP_DEV
    func configureDevCodexIsolation(_ isolation: DevCodexIsolation, enabled: Bool) {
        codexIsolation = enabled
        onSetCodexIsolation = { [weak self] enabled in
            guard let self else { throw BridgeError(code: "unavailable") }
            if try isolation.enabled() == enabled { return }
            let previous = isolation.runtimeStamp()
            try isolation.save(enabled)
            self.codexIsolation = enabled
            let deadline = ContinuousClock.now + .seconds(90)
            // runtime-state.json is atomically replaced after the new service starts.
            while ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(250))
                if let stamp = isolation.runtimeStamp(), stamp != previous { return }
            }
            throw BridgeError(code: "codex_isolation_restart_failed")
        }
    }
    #endif

    @objc private static func showRuntimeLog(_ sender: NSMenuItem) {
        guard let file = sender.representedObject as? URL else { return }
        if FileManager.default.fileExists(atPath: file.path) {
            NSWorkspace.shared.activateFileViewerSelecting([file])
        } else {
            NSWorkspace.shared.open(file.deletingLastPathComponent())
        }
    }

    static func installMenu(updates: DesktopUpdates?, window: DesktopWindow? = nil, logDirectory: URL? = nil) {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appItem.submenu = appMenu
        menu.addItem(appItem)
        if let window {
            let companion = appMenu.addItem(withTitle: DesktopLanguage.text("桌面伙伴…", "Pet messages…"), action: #selector(showCompanion), keyEquivalent: "")
            companion.target = window
        }
        if let directory = logDirectory ?? window?.storageDirectory {
            let log = appMenu.addItem(withTitle: DesktopLanguage.text("运行日志", "Runtime Log"), action: #selector(showRuntimeLog(_:)), keyEquivalent: "")
            log.representedObject = directory.appendingPathComponent("runtime.log")
            log.target = DesktopWindow.self
        }
        if let updates {
            let check = appMenu.addItem(withTitle: DesktopLanguage.text("检查更新…", "Check for Updates…"), action: #selector(DesktopUpdates.checkManually), keyEquivalent: "")
            check.target = updates
        }
        if updates != nil || window != nil { appMenu.addItem(.separator()) }
        appMenu.addItem(withTitle: DesktopLanguage.text("退出 hi harness", "Quit hi harness"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let fileItem = NSMenuItem()
        let file = NSMenu(title: DesktopLanguage.text("文件", "File"))
        file.addItem(withTitle: DesktopLanguage.text("关闭窗口", "Close Window"),
                     action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        if let window {
            let developerTools = file.addItem(withTitle: DesktopLanguage.text("开发者工具", "Developer Tools"), action: #selector(toggleDeveloperTools), keyEquivalent: "p")
            developerTools.keyEquivalentModifierMask = [.command, .shift]
            developerTools.target = window
        }
        fileItem.submenu = file
        menu.addItem(fileItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: DesktopLanguage.text("编辑", "Edit"))
        editItem.submenu = edit
        menu.addItem(editItem)
        for (title, action, key) in [(DesktopLanguage.text("剪切", "Cut"), "cut:", "x"), (DesktopLanguage.text("复制", "Copy"), "copy:", "c"), (DesktopLanguage.text("粘贴", "Paste"), "paste:", "v"), (DesktopLanguage.text("全选", "Select All"), "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        NSApplication.shared.mainMenu = menu
    }

    static func makeWindow() -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.backgroundColor = NSColor(srgbRed: 249.0 / 255.0, green: 249.0 / 255.0, blue: 249.0 / 255.0, alpha: 1)
        window.title = "hi harness"; window.minSize = NSSize(width: 580, height: 540)
        window.center()
        return window
    }

    // 标题栏位于 WebKit 之上，只接收已解析的导航背景，不改变窗口交互。
    static func applyWindowTheme(_ input: [String: Any], to window: NSWindow?) -> Bool {
        guard let window, let color = input["background"] as? String,
              color.range(of: #"^#[0-9a-fA-F]{6}$"#, options: .regularExpression) != nil,
              let rgb = UInt32(color.dropFirst(), radix: 16),
              let dark = input["dark"] as? Bool else { return false }
        window.backgroundColor = NSColor(srgbRed: CGFloat((rgb >> 16) & 0xff) / 255,
                                         green: CGFloat((rgb >> 8) & 0xff) / 255,
                                         blue: CGFloat(rgb & 0xff) / 255, alpha: 1)
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        return true
    }

    func show(reusing original: NSWindow? = nil) {
        NSApplication.shared.setActivationPolicy(.regular)
        Self.installMenu(updates: updates, window: self)
        let settings = WKWebViewConfiguration()
        settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "hh")
        DesktopLanguage.install(in: settings)
        if PetAppLinkSource.registeredScheme != nil {
            settings.userContentController.addUserScript(WKUserScript(
                source: "window.__hhChatPetImport = true;",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        settings.setURLSchemeHandler(self, forURLScheme: "hh")
        let web = DesktopWebView(frame: .zero, configuration: settings); web.navigationDelegate = self; web.uiDelegate = self
        webView = web
        updates?.onChange = { [weak self] in
            guard let self, let updates = self.updates, let status = try? updates.status() else { return }
            self.webView?.callAsyncJavaScript(
                "window.dispatchEvent(new CustomEvent('hh-update-status', { detail: status }))",
                arguments: ["status": status], in: nil, in: .page
            ) { _ in }
        }
        #if HH_DESKTOP_DEV
        if #available(macOS 13.3, *) { web.isInspectable = true }
        #endif
        let oldContent = original?.contentView
        window = original ?? Self.makeWindow()
        if original != nil {
            window.styleMask.insert(.fullSizeContentView)
            window.titleVisibility = .hidden
            window.titlebarAppearsTransparent = true
            window.titlebarSeparatorStyle = .none
            window.title = "hi harness"
            if window.styleMask.contains(.resizable) {
                window.minSize = NSSize(width: 580, height: 540)
            }
        }
        window.delegate = self
        presenceTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in self?.queuePresence() }
        }
        presenceTimer?.tolerance = 3
        queuePresence()
        // WebKit 铺满窗口；页面控件通过真实 inset 避让全宽标题拖动带。
        let content = NSView()
        window.contentView = content
        content.addSubview(web)
        web.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            web.topAnchor.constraint(equalTo: content.topAnchor),
        ])
        let topDrag = DesktopTitlebarDragView()
        content.addSubview(topDrag)
        topDrag.translatesAutoresizingMaskIntoConstraints = false
        let dragHeight = topDrag.heightAnchor.constraint(equalToConstant: 0)
        titlebarDragHeight = dragHeight
        NSLayoutConstraint.activate([
            topDrag.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            topDrag.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            topDrag.topAnchor.constraint(equalTo: content.topAnchor),
            dragHeight,
        ])
        content.layoutSubtreeIfNeeded()
        let inset = nativeTitlebarInset()
        dragHeight.constant = inset
        web.configuration.userContentController.addUserScript(WKUserScript(
            source: "window.__hhNativeTitlebarInset = \(Double(inset));",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let oldContent {
            web.alphaValue = 0
            oldContent.frame = content.bounds
            oldContent.autoresizingMask = [.width, .height]
            content.addSubview(oldContent, positioned: .above, relativeTo: web)
            let changingContent = ".onboarding-panel > :not(.setup-progress):not(.login-language-settings), .welcome-story h1"
            let incomingContent = changingContent + ", .welcome-companion[data-visible=true]"
            let handoffScript = WKUserScript(source: """
                const handoffStyle = document.createElement('style');
                handoffStyle.id = 'hh-setup-handoff';
                handoffStyle.textContent = '\(incomingContent) { opacity: 0 !important; }';
                document.documentElement.append(handoffStyle);
                """, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
            web.configuration.userContentController.addUserScript(handoffScript)
            let previous = onLaunchContentReady
            onLaunchContentReady = { [weak oldContent, weak web] window in
                guard let web else { return }
                let reveal = {
                    // This preparation applies to the first handoff only, not later account reloads.
                    let scripts = web.configuration.userContentController.userScripts.filter { $0 !== handoffScript }
                    web.configuration.userContentController.removeAllUserScripts()
                    scripts.forEach { web.configuration.userContentController.addUserScript($0) }
                    web.alphaValue = 1
                    oldContent?.removeFromSuperview()
                    web.evaluateJavaScript("""
                        document.getElementById('hh-setup-handoff')?.remove();
                        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
                            document.querySelectorAll('\(incomingContent)').forEach(node => {
                                node.animate([{opacity: 0}, {opacity: 1}], {duration: 220, easing: 'ease-in-out', fill: 'backwards'});
                            });
                        }
                        """, completionHandler: nil)
                    previous?(window)
                }
                // Paint the incoming shell before switching surfaces to keep the brand in place.
                web.layoutSubtreeIfNeeded()
                let paint = WKSnapshotConfiguration()
                paint.afterScreenUpdates = true
                web.takeSnapshot(with: paint) { _, _ in
                    guard let outgoing = oldContent as? WKWebView else { reveal(); return }
                    outgoing.callAsyncJavaScript("""
                        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
                            const animations = Array.from(document.querySelectorAll('\(changingContent)')).map(node =>
                                node.animate([{opacity: 1}, {opacity: 0}], {duration: 160, easing: 'ease-in-out', fill: 'forwards'}));
                            await Promise.all(animations.map(animation => animation.finished.catch(() => {})));
                        }
                        """, arguments: [:], in: nil, in: .page) { _ in reveal() }
                }
            }
        } else if onLaunchContentReady == nil {
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
        } else {
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.orderFront(nil)
        }
        positionWindowButtons()
        web.load(URLRequest(url: location.entry(page: initialPage)))
        companion.onOpen = { [weak self] item in
            guard let self else { return }
            if item != nil { self.visibleConversationId = nil }
            self.pendingBudgetPage = false
            self.pendingCompanionItem = item
            self.pendingCompanionTarget = UUID()
            if self.window.isMiniaturized { self.window.deminiaturize(nil) }
            self.window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            self.openCompanionTarget()
        }
        companion.onOpenBudget = { [weak self] in
            guard let self else { return }
            self.pendingCompanionItem = nil
            self.pendingCompanionTarget = UUID()
            self.pendingBudgetPage = true
            if self.window.isMiniaturized { self.window.deminiaturize(nil) }
            self.window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            self.openCompanionTarget()
        }
        companion.isViewing = { [weak self] item in
            guard let self, NSApplication.shared.isActive, self.window.isKeyWindow,
                  self.window.isVisible, !self.window.isMiniaturized,
                  self.visibleConversationId == item.conversationId else { return false }
            return true
        }
        companion.isForeground = { [weak self] in
            guard let self else { return false }
            return NSApplication.shared.isActive && self.window.isVisible && !self.window.isMiniaturized
        }
        companion.onUnreadChanged = { [weak self] in self?.publishUnread() }
        pets.onChanged = { [weak self] in self?.publishPetChanged() }
        companion.onPetVisibilityChanged = { [weak self] visible in
            guard let self, let web = self.webView, self.location.allows(web.url) else { return }
            web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-pet-visibility-changed', {detail: visible}));", arguments: ["visible": visible], in: nil, in: .page, completionHandler: nil)
        }
        companion.onManagePets = { [weak self] in
            guard let self else { return }
            self.window.makeKeyAndOrderFront(nil); NSApplication.shared.activate(ignoringOtherApps: true)
            self.webView?.callAsyncJavaScript("location.hash = 'pets'", arguments: [:], in: nil, in: .page) { _ in }
        }
        CollectorApp.petAppLink?.attach(self)
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        CollectorApp.petAppLink?.application(application, open: urls)
    }
    func openPetSettings(link: URL? = nil) {
        if let link, link.host == "pets", link.path == "/import" { pendingPetImport = link }
        pendingPetSettings = true
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
        guard companionPageReady else { return }
        pendingPetSettings = false
        webView?.callAsyncJavaScript("window.dispatchEvent(new Event('hh-open-pets'))", arguments: [:], in: nil, in: .page) { _ in }
    }
    var isUpdateWindowActive: Bool {
        NSApp.isActive && window?.isKeyWindow == true && window?.isMiniaturized == false
    }
    func windowDidBecomeKey(_ notification: Notification) { updates?.windowOpened(); queuePresence() }
    func windowDidResignKey(_ notification: Notification) { queuePresence() }
    @objc private func toggleDeveloperTools() {
        if let tools = developerToolsWindow {
            if tools.isKeyWindow {
                closeDeveloperTools()
            } else {
                if tools.isMiniaturized { tools.deminiaturize(nil) }
                tools.makeKeyAndOrderFront(nil)
            }
            return
        }
        guard (try? identity.current()) != nil else { return }

        let settings = WKWebViewConfiguration()
        settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "hh")
        DesktopLanguage.install(in: settings)
        settings.setURLSchemeHandler(self, forURLScheme: "hh")
        let web = DesktopWebView(frame: .zero, configuration: settings)
        web.navigationDelegate = self
        let tools = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 880, height: 540),
                             styleMask: [.titled, .closable, .miniaturizable, .resizable],
                             backing: .buffered, defer: false)
        tools.isReleasedWhenClosed = false
        tools.title = DesktopLanguage.text("开发者工具", "Developer Tools")
        tools.minSize = NSSize(width: 520, height: 360)
        tools.delegate = self
        tools.contentView = web
        tools.center()
        tools.setFrameAutosaveName("HHDeveloperToolsWindow")
        developerToolsWindow = tools
        developerToolsWebView = web
        web.load(URLRequest(url: location.entry(page: "developer-tools")))
        tools.makeKeyAndOrderFront(nil)
    }
    private func closeDeveloperTools() { developerToolsWindow?.close() }
    private func positionWindowButtons() {
        guard let window, !window.styleMask.contains(.fullScreen),
              let content = window.contentView else { return }
        let kinds: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        let buttons = kinds.compactMap { window.standardWindowButton($0) }
        guard buttons.count == kinds.count, buttons.allSatisfy({ button in
            let bounds = windowButtonBounds[ObjectIdentifier(button)] ?? button.bounds
            return button.superview != nil && button.window === window &&
                (10...24).contains(bounds.width) && (10...24).contains(bounds.height)
        }) else { return }
        // 缩放真实系统控件的原绘制坐标，不替换 target/action、无障碍或悬停行为。
        // 缓存原 bounds 防止更新时重复缩小；未知尺寸保持系统布局，全屏位置也交给系统。
        for (index, button) in buttons.enumerated() {
            guard let parent = button.superview else { continue }
            let id = ObjectIdentifier(button)
            let bounds = windowButtonBounds[id] ?? button.bounds
            windowButtonBounds[id] = bounds
            let width: CGFloat = 12
            let height = (bounds.height * width / bounds.width * window.backingScaleFactor).rounded() / window.backingScaleFactor
            let target = NSRect(
                x: content.bounds.minX + 8 + CGFloat(index) * 18,
                y: content.isFlipped ? content.bounds.minY + 9 : content.bounds.maxY - 9 - height,
                width: width, height: height)
            let frame = parent.convert(target, from: content)
            if button.frame != frame { button.frame = frame }
            if button.bounds != bounds { button.bounds = bounds }
        }
    }
    private func nativeTitlebarInset() -> CGFloat {
        guard let window, !window.styleMask.contains(.fullScreen),
              let content = window.contentView else { return 0 }
        let layout = content.convert(window.contentLayoutRect, from: nil)
        return max(0, content.isFlipped ? layout.minY - content.bounds.minY : content.bounds.maxY - layout.maxY)
    }
    private func updateNativeTitlebar(_ notification: Notification) {
        guard let changed = notification.object as? NSWindow, changed === window else { return }
        positionWindowButtons()
        let inset = nativeTitlebarInset()
        titlebarDragHeight?.constant = inset
        webView?.callAsyncJavaScript(
            "window.__hhNativeTitlebarInset = inset; window.dispatchEvent(new CustomEvent('hh-native-titlebar-inset', { detail: inset }))",
            arguments: ["inset": Double(inset)], in: nil, in: .page
        ) { _ in }
    }
    func windowDidResize(_ notification: Notification) { updateNativeTitlebar(notification) }
    func windowDidEnterFullScreen(_ notification: Notification) { updateNativeTitlebar(notification) }
    func windowDidExitFullScreen(_ notification: Notification) { updateNativeTitlebar(notification) }
    func windowDidUpdate(_ notification: Notification) {
        guard let changed = notification.object as? NSWindow, changed === window else { return }
        positionWindowButtons()
    }
    func windowWillClose(_ notification: Notification) {
        guard let closed = notification.object as? NSWindow, closed === developerToolsWindow else { return }
        developerToolsWebView?.configuration.userContentController.removeScriptMessageHandler(forName: "hh", contentWorld: .page)
        developerToolsWebView?.stopLoading()
        developerToolsWebView = nil
        developerToolsWindow = nil
    }
    @objc private func showCompanion() {
        guard companionPageReady else { return }
        companion.togglePanel()
    }
    private func cancelAssets() { for task in assetTasks.values { task.cancel() }; assetTasks.removeAll() }
    private func closeImagePreviews() { imagePreviews.forEach { $0.close() }; imagePreviews.removeAll() }
    func notifyLanguageRestartFailed() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('hh-language-restart-failed'))", completionHandler: nil)
    }
    func closeSync() { closeDeveloperTools(); stopPresence(); closeImagePreviews(); pets.close(); companion.close(); sync.close(); cancelAssets() }
    func stopCollector() async { await collector.stop() }
    func close() { closeDeveloperTools(); stopPresence(); closeImagePreviews(); pets.close(); companion.close(); cancelAssets(); accounts.cancelLogin(); collector.cancel(); sync.close(); window?.close() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if egoLite.isInstalling {
            Task {
                await egoLite.waitForInstallation()
                sender.reply(toApplicationShouldTerminate: true)
            }
            return .terminateLater
        }
        return .terminateNow
    }
    func applicationWillTerminate(_ notification: Notification) { closeDeveloperTools(); pets.close(); companion.close(); collector.cancel(); sync.close() }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        companionPageReady = false; visibleTaskId = nil; visibleConversationId = nil; sync.close(); cancelAssets()
    }
    /// WKWebView only opens a file picker for `<input type="file">` through this delegate.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === developerToolsWebView { closeDeveloperTools(); return }
        guard webView === self.webView else { return }
        onMonitoring?(["kind": "native_incident", "code": "web_content_process_terminated", "message": "WKWebView content process terminated"]); companionPageReady = false; visibleTaskId = nil; visibleConversationId = nil; sync.close(); cancelAssets() }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if onLaunchContentReady == nil {
            let reopened = !window.isVisible && !window.isMiniaturized
            window.makeKeyAndOrderFront(nil)
            if reopened { Task { await accounts.windowReopened() } }
        }
        return true
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if webView === developerToolsWebView {
            decisionHandler(url == location.entry(page: "developer-tools") ? .allow : .cancel)
            return
        }
        if navigationAction.navigationType == .linkActivated,
           navigationAction.sourceFrame.isMainFrame,
           location.allows(navigationAction.sourceFrame.request.url),
           let url {
            if let link = PetAppLinkSource.chatImportURL(url) {
                openPetSettings(link: link)
                decisionHandler(.cancel)
                return
            }
            if url.scheme == "http" || url.scheme == "https" {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(location.allowsNavigation(url, isMainFrame: navigationAction.targetFrame?.isMainFrame != false) ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else { task.didFailWithError(CollectorError.invalidConfig); return }
        if url.path.hasPrefix("/hh-pet-archive/") {
            transferPetArchive(task, url: url, page: webView.url)
            return
        }
        if url.path.hasPrefix("/hh-plugins/") || url.path.hasPrefix("/hh-pets/") {
            let key = ObjectIdentifier(task)
            assetTasks[key] = Task {
                defer { assetTasks.removeValue(forKey: key) }
                do {
                    let isPet = url.path.hasPrefix("/hh-pets/")
                    let target = try isPet ? DesktopLocation.petAsset(url) : DesktopLocation.pluginAsset(url)
                    let data: Data, mime: String
                    if isPet, let atlas = pets.loadedAtlas(path: target.path, expectedIdentity: target.identity) {
                        guard let format = PetImageFormat(path: target.path) else { throw PetError.invalidAsset }
                        (data, mime) = (atlas, format.mime)
                    } else if isPet {
                        (data, mime) = try await accounts.pluginAsset(target.path, expectedIdentity: target.identity, maxBytes: PetFileLimits.assetBytes)
                    } else {
                        (data, mime) = try await accounts.pluginAsset(target.path, expectedIdentity: target.identity)
                    }
                    guard !Task.isCancelled else { return }
                    var headers = ["Content-Type": mime, "Content-Length": String(data.count), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*"]
                    if isPet {
                        guard let format = PetImageFormat(path: target.path),
                              mime.split(separator: ";").first.map(String.init) == format.mime else { throw PetError.invalidAsset }
                        if format == .svg { headers["Content-Security-Policy"] = "sandbox; default-src 'none'" }
                    }
                    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
                    task.didReceive(response); task.didReceive(data); task.didFinish()
                } catch { if !Task.isCancelled { task.didFailWithError(error) } }
            }
            return
        }
        do {
            guard let root = Bundle.main.resourceURL?.appendingPathComponent("web") else { throw CollectorError.invalidConfig }
            let (response, data) = try location.bundledResponse(url, root: root)
            task.didReceive(response)
            task.didReceive(data); task.didFinish()
        } catch { task.didFailWithError(error) }
    }
    private func linkedPetArchive() async throws -> Data? {
        guard !petLinkBusy, let link = pendingPetImport else { return nil }
        pendingPetImport = nil
        petLinkBusy = true; defer { petLinkBusy = false }
        let revision = identity.revision
        guard let source = try PetAppLinkSource.parse(link) else { return nil }
        let result: Data
        switch source {
        case .directory(let path):
            let alert = NSAlert()
            alert.messageText = DesktopLanguage.text("从本地目录读取宠物？", "Read a pet from this local folder?")
            alert.informativeText = path
            alert.addButton(withTitle: DesktopLanguage.text("继续", "Continue"))
            alert.addButton(withTitle: DesktopLanguage.text("取消", "Cancel"))
            guard await alert.beginSheetModal(for: window) == .alertFirstButtonReturn else { return nil }
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            result = try await Task.detached(priority: .utility) { try PetAppLinkSource.archiveDirectory(path) }.value
        case .release(let petId, let releaseId):
            let (data, response) = try await accounts.requestData("/v1/pets/resolve", post: true, body: ["petId": petId, "releaseId": releaseId])
            guard response.mimeType == "application/zip", data.count <= PetFileLimits.archiveBytes else {
                throw BridgeError(code: "invalid_response")
            }
            result = data
        }
        guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
        return result
    }

    private func transferPetArchive(_ task: any WKURLSchemeTask, url: URL, page: URL?) {
        let request = task.request
        let path = url.path
        let linked = path == "/hh-pet-archive/link"
        let developmentOrigin = location.developmentURL?.absoluteString
        var cors: [String: String] = [:]
        if let developmentOrigin, request.value(forHTTPHeaderField: "Origin") == developmentOrigin {
            cors = ["Access-Control-Allow-Origin": developmentOrigin, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type, X-HH-Identity, X-HH-Pet-Expected-Digest"]
        }
        func reply(_ status: Int, type: String, data: Data) {
            var headers = cors
            headers["Content-Type"] = type
            headers["Content-Length"] = String(data.count)
            headers["Cache-Control"] = "no-store"
            headers["X-Content-Type-Options"] = "nosniff"
            headers["Content-Security-Policy"] = "sandbox; default-src 'none'"
            task.didReceive(HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!)
            if !data.isEmpty { task.didReceive(data) }
            task.didFinish()
        }
        guard url.host == "app", url.port == nil, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, location.allows(page),
              linked || path == "/hh-pet-archive/inspect" || path == "/hh-pet-archive/import" else {
            task.didFailWithError(BridgeError(code: "invalid_request"))
            return
        }
        if request.httpMethod == "OPTIONS", !cors.isEmpty {
            reply(204, type: "text/plain", data: Data())
            return
        }
        let archive = request.httpBody
        guard request.httpMethod == "POST",
              request.value(forHTTPHeaderField: "X-HH-Identity") == identity.revision,
              linked || (request.value(forHTTPHeaderField: "Content-Type") == "application/zip" &&
                         archive.map { $0.count <= PetFileLimits.archiveBytes } == true) else {
            reply(400, type: "application/json", data: Data(#"{"error":"invalid_request"}"#.utf8))
            return
        }
        let key = ObjectIdentifier(task)
        assetTasks[key] = Task {
            defer { assetTasks.removeValue(forKey: key) }
            do {
                if linked {
                    let bytes = try await linkedPetArchive()
                    guard !Task.isCancelled else { return }
                    reply(bytes == nil ? 204 : 200, type: "application/zip", data: bytes ?? Data())
                    return
                }
                let action = path.hasSuffix("/inspect") ? "inspect" : "import"
                let (bytes, response) = try await accounts.requestData(
                    "/v1/pets/archive/" + action, post: true, archive: archive,
                    expectedDigest: request.value(forHTTPHeaderField: "X-HH-Pet-Expected-Digest")
                )
                guard !Task.isCancelled else { return }
                reply(200, type: response.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream", data: bytes)
            } catch {
                guard !Task.isCancelled else { return }
                let code = (error as? BridgeError)?.code ?? "service_unavailable"
                let status = ["unauthenticated": 401, "identity_changed": 409, "not_found": 404, "gateway_http_404": 404, "not_implemented": 501][code] ?? 400
                let data = try! JSONSerialization.data(withJSONObject: ["error": code])
                reply(status, type: "application/json", data: data)
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        assetTasks.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, location.allows(message.frameInfo.request.url),
              let source = message.webView, let input = message.body as? [String: Any],
              let method = input["method"] as? String else { replyHandler(nil, "invalid_request"); return }
        let fromDeveloperTools = source === developerToolsWebView
        guard source === webView || fromDeveloperTools else { replyHandler(nil, "invalid_request"); return }
        if method == "setWindowTheme" {
            guard Self.applyWindowTheme(input, to: source.window) else { replyHandler(nil, "invalid_request"); return }
            replyHandler(NSNull(), nil)
            return
        }
        if fromDeveloperTools {
            if method == "closeDeveloperTools" {
                replyHandler(NSNull(), nil)
                closeDeveloperTools()
                return
            }
            guard Self.isDeveloperToolsRequest(method, input) else { replyHandler(nil, "invalid_request"); return }
        } else if method == "toggleDeveloperTools" {
            toggleDeveloperTools()
            replyHandler(NSNull(), nil)
            return
        }
        Task {
            let action = monitoredAction(method, input)
            let actionIdentity = identity.revision
            if let action { rememberBreadcrumb(["phase": "command", "action": action, "state": "started"]) }
            do {
                guard !fromDeveloperTools || source === developerToolsWebView else { throw BridgeError(code: "unavailable") }
                let result = try await perform(method, input, exportWindow: fromDeveloperTools ? developerToolsWindow : window)
                if let action, actionIdentity == identity.revision { rememberBreadcrumb(["phase": "command", "action": action, "state": "completed"]) }
                replyHandler(result, nil)
            }
            catch {
                if let action, actionIdentity == identity.revision { rememberBreadcrumb(["phase": "command", "action": action, "state": "failed"]) }
                replyHandler(nil, (error as? PetError).map { $0 == .conflict ? "conflict" : $0 == .identityChanged ? "identity_changed" : "pet_unavailable" } ?? (error as? HarnessSetupError)?.code ?? (error as? BridgeError)?.code ?? (error as? CollectorError)?.rawValue ?? "service_unavailable")
            }
        }
    }
    private static func isDeveloperToolsRequest(_ method: String, _ input: [String: Any]) -> Bool {
        if method == "account" { return input["action"] as? String == "session" }
        if method == "exportCapturedPrompt" || method == "openObservedConversation" { return true }
        guard method == "chatRequest", let path = input["path"] as? String,
              let verb = input["verb"] as? String else { return false }
        if verb == "POST" { return ["/v1/model-usage/prompt-settings", "/v1/model-usage/operations"].contains(path) }
        guard verb == "GET" else { return false }
        if ["/v1/debug/traces", "/v1/model-usage/prompt-settings"].contains(path) { return true }
        return path.range(of: #"^/v1/(?:chat/conversations/[a-zA-Z0-9_-]+/runs/[a-zA-Z0-9_-]+|model-usage(?:/prompts/[a-f0-9-]{36}|\?startDate=\d{4}-\d{2}-\d{2}&endDate=\d{4}-\d{2}-\d{2}&utcOffsetMinutes=-?\d{1,3}))$"#, options: .regularExpression) != nil
    }
    private func monitoredAction(_ method: String, _ input: [String: Any]) -> String? {
        guard onMonitoring != nil, input["identity"] as? String == identity.revision else { return nil }
        if ["retry", "deliver", "connect", "disconnect", "sync", "revoke", "authorize", "connectHarness", "setNotificationSubscription", "addNotificationApplication", "removeNotificationApplication", "exportDiagnostics"].contains(method) { return method }
        if method == "chatRequest", input["verb"] as? String == "POST",
           let path = input["path"] as? String, let action = path.split(separator: "/").last,
           ["messages", "steer", "interrupt", "reconcile", "approvals", "state", "profile", "model", "permission", "config", "enable", "disable"].contains(String(action)) { return "chatRequest." + action }
        return nil
    }
    private func rememberBreadcrumb(_ fields: [String: Any]) {
        guard onMonitoring != nil else { return }
        if breadcrumbIdentity != identity.revision { breadcrumbs.removeAll(keepingCapacity: true); breadcrumbsDropped = 0; breadcrumbIdentity = identity.revision }
        var entry = fields; entry["at"] = breadcrumbClock.string(from: Date()); entry["source"] = "ui"
        if breadcrumbs.count >= 16 { breadcrumbs.removeFirst(); breadcrumbsDropped = min(1_000_000, breadcrumbsDropped + 1) }
        breadcrumbs.append(entry)
        guard breadcrumbFlush == nil else { return }
        breadcrumbFlush = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard let self else { return }
            if self.breadcrumbIdentity == self.identity.revision { self.onMonitoring?(["kind": "breadcrumbs", "entries": self.breadcrumbs, "dropped": self.breadcrumbsDropped]) }
            self.breadcrumbs.removeAll(keepingCapacity: true); self.breadcrumbsDropped = 0; self.breadcrumbFlush = nil
        }
    }
    private func updateCodexSettings(_ method: String, _ input: [String: Any]) async throws -> Any {
        guard !codexSettingsBusy else { throw BridgeError(code: "conflict") }
        codexSettingsBusy = true; defer { codexSettingsBusy = false }
        switch method {
        case "changeCodexAccount":
            guard let onCodexAccountChange, let mode = input["mode"] as? String else { throw BridgeError(code: "unavailable") }
            let revision = identity.revision
            try await onCodexAccountChange(mode, input["key"] as? String, input["waitForActivation"] as? Bool == true, { [weak self] in self?.identity.revision == revision })
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            return NSNull()
        case "applyEmbeddingSettings":
            guard let onApplyEmbeddingSettings else { throw BridgeError(code: "unavailable") }
            try await onApplyEmbeddingSettings()
            return NSNull()
        case "setCodexIsolation":
            guard let onSetCodexIsolation, let enabled = input["enabled"] as? Bool else { throw BridgeError(code: "invalid_request") }
            archivePreview = nil
            try await onSetCodexIsolation(enabled)
            return NSNull()
        case "previewCodexArchive":
            guard codexIsolation == true, let onPreviewCodexArchive else { throw BridgeError(code: "unavailable") }
            archivePreview = nil
            let ids = try await onPreviewCodexArchive()
            archivePreview = ids
            return ["count": ids.count]
        case "confirmCodexArchive":
            guard codexIsolation == true, let onConfirmCodexArchive, let ids = archivePreview, !ids.isEmpty else {
                throw BridgeError(code: "invalid_request")
            }
            archivePreview = nil
            let result = try await onConfirmCodexArchive(ids)
            return ["archived": result.archived, "unconfirmed": result.unconfirmed]
        default: throw BridgeError(code: "invalid_request")
        }
    }

    private func storageSpace(_ method: String, _ input: [String: Any]) async throws -> Any {
        guard let directory = storageDirectory else { throw BridgeError(code: "unavailable") }
        guard !storageBusy else { throw BridgeError(code: "conflict") }
        storageBusy = true
        defer { storageBusy = false }
        let revision = identity.revision
        if method == "storageSpace" {
            let (usage, logs) = try await Task.detached(priority: .utility) {
                (try DesktopStorage.usage(in: directory), try RuntimeLog.cleanableArchives(in: directory))
            }.value
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            let packages = try updates?.cleanablePackages() ?? []
            let id = UUID().uuidString
            storagePreview = (id, revision, logs, packages)
            return ["id": id, "usage": usage, "cleanable": [
                "logs": logs.reduce(Int64(0)) { $0 + $1.bytes },
                "packages": packages.reduce(Int64(0)) { $0 + $1.bytes },
            ]] as [String: Any]
        }
        guard let preview = storagePreview, preview.revision == revision, input["id"] as? String == preview.id,
              let kind = input["kind"] as? String else { throw BridgeError(code: "conflict") }
        storagePreview = nil
        switch kind {
        case "logs":
            return try await Task.detached(priority: .utility) {
                try RuntimeLog.cleanArchives(in: directory, confirmed: preview.logs).payload
            }.value
        case "packages":
            guard let updates else { throw BridgeError(code: "unavailable") }
            return try updates.cleanPackages(confirmed: preview.packages).payload
        default: throw BridgeError(code: "invalid_request")
        }
    }
    private func showImagePreview(_ data: Data, title: String, svg: Bool = false) throws {
        imagePreviews.removeAll { $0.window?.isVisible != true }
        imagePreviews.append(try DesktopImagePreview(data: data, title: title, svg: svg) { [weak self] in
            self?.window?.makeKeyAndOrderFront(nil)
        })
    }
    private func attachmentRoot() async throws -> URL {
        guard let me = try await request("/v1/me/workspace") as? [String: Any],
              let path = me["workspace"] as? String, path.hasPrefix("/") else { throw BridgeError(code: "unavailable") }
        return URL(fileURLWithPath: path, isDirectory: true)
    }
    private func authorizedFileRoots(_ conversationId: String) async throws -> [URL] {
        guard conversationId.count <= 200,
              conversationId.range(of: "^[A-Za-z0-9_-]{1,200}$", options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
        guard let result = try await request("/v1/chat/conversations/\(conversationId)/file-roots") as? [String: Any],
              let values = result["roots"] as? [String], !values.isEmpty, values.count <= 16 else { throw BridgeError(code: "file_root_unavailable") }
        let roots = values.compactMap { value -> URL? in
            guard value.hasPrefix("/"), !value.hasPrefix("//"), value.count <= 4096,
                  !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return nil }
            return URL(fileURLWithPath: value, isDirectory: true)
        }
        guard roots.count == values.count else { throw BridgeError(code: "invalid_response") }
        return roots
    }
    private func importAttachments(_ urls: [URL], root: URL) throws -> [[String: String]] {
        guard urls.count <= 8 else { throw BridgeError(code: "too_many_attachments") }
        return try urls.map { url in
            let values = try url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey, .isRegularFileKey])
            if values.isDirectory == true { throw BridgeError(code: "directories_not_supported") }
            guard values.isRegularFile == true, let size = values.fileSize, size <= DesktopAttachmentFile.limit else { throw BridgeError(code: "attachment_too_large") }
            return try DesktopAttachmentFile.save(Data(contentsOf: url), name: url.lastPathComponent, root: root)
        }
    }
    private func perform(_ method: String, _ input: [String: Any], exportWindow: NSWindow?) async throws -> Any {
        if method == "recordBreadcrumb" {
            guard try identity.current() != nil, input["identity"] as? String == identity.revision else { throw BridgeError(code: "identity_changed") }
            guard let page = input["page"] as? String, page.range(of: #"^[a-z][a-z0-9:-]{0,63}$"#, options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
            var fields: [String: Any] = ["phase": "view", "page": page]
            if let target = input["targetId"] as? String, target.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil { fields["targetId"] = target }
            rememberBreadcrumb(fields); return NSNull()
        }
        if method == "reportMonitoring" {
            guard let code = input["code"] as? String, code == "renderer_crash",
                  let message = input["message"] as? String, message.count <= 1000,
                  let stack = input["stack"] as? String, stack.count <= 4000 else { throw BridgeError(code: "invalid_request") }
            onMonitoring?(["kind": "native_incident", "code": code, "message": message, "stack": stack]); return NSNull()
        }
        if method == "finishOnboarding" {
            try await onFinishOnboarding?()
            window.contentMaxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            window.contentMinSize = NSSize(width: 580, height: 540)
            window.styleMask.insert(.resizable)
            window.collectionBehavior.remove(.fullScreenNone)
            window.standardWindowButton(.zoomButton)?.isEnabled = true
            return NSNull()
        }
        if method == "launchContentReady" {
            let show = onLaunchContentReady
            onLaunchContentReady = nil
            show?(window)
            return NSNull()
        }
        if method == "restartDesktopForLanguage" {
            #if !HH_STANDALONE_CLIENT
            guard CollectorApp.installed?.quitting != true else { throw BridgeError(code: "conflict") }
            #endif
            guard try DesktopLanguage.prepareRestart() else { throw BridgeError(code: "conflict") }
            Task {
                #if !HH_STANDALONE_CLIENT
                if let installed = CollectorApp.installed {
                    await installed.restartForLanguage()
                    return
                }
                #endif
                await egoLite.waitForInstallation()
                NSApp.terminate(nil)
            }
            return NSNull()
        }
        if method == "setDesktopLanguage" {
            guard let value = input["locale"] as? String, let language = DesktopLanguage(rawValue: value) else { throw BridgeError(code: "invalid_request") }
            language.save()
            if let webView { DesktopLanguage.install(in: webView.configuration) }
            return NSNull()
        }
        if method == "account" { return try await account(input) }
        if ["chatSyncClose", "chatSyncPing"].contains(method) == false {
            guard try identity.current() != nil else { throw BridgeError(code: "unauthenticated") }
            guard input["identity"] as? String == identity.revision else { throw BridgeError(code: "identity_changed") }
        }
        if method == "channelAction" {
            guard let id = input["connectionId"] as? String, let handler = channelActions[id],
                  let action = input["action"] as? String else { throw BridgeError(code: "unsupported") }
            return try await handler(self, action, input["input"] as? [String: Any] ?? [:])
        }
        switch method {
        case "egoLiteStatus", "egoLiteInstall", "egoLiteOpen":
            if method == "egoLiteInstall" { try await egoLite.install() }
            if method == "egoLiteOpen" { try await egoLite.open() }
            return egoLite.status()
        case "petState":
            var state = try await pets.state(refreshCatalog: input["refresh"] as? Bool != false)
            state["scale"] = companion.petScale
            state["labelAutoHide"] = companion.petLabelAutoHide
            return state
        case "petLabelAutoHide":
            guard let enabled = input["enabled"] as? Bool else { throw BridgeError(code: "invalid_request") }
            companion.setPetLabelAutoHide(enabled)
            return ["labelAutoHide": companion.petLabelAutoHide]
        case "petVisibility":
            return companion.petVisible
        case "setPetVisibility":
            guard let visible = input["visible"] as? Bool else { throw BridgeError(code: "invalid_request") }
            companion.setPetVisible(visible)
            return NSNull()
        case "petScale":
            guard let scale = input["scale"] as? Double else { throw BridgeError(code: "invalid_request") }
            try companion.setPetScale(scale)
            return ["scale": companion.petScale]
        case "petExport":
            guard let id = input["id"] as? String, id.range(of: "^[a-z][a-z0-9-]{0,63}$", options: .regularExpression) != nil,
                  let digest = input["contentDigest"] as? String else { throw BridgeError(code: "invalid_request") }
            let revision = identity.revision
            let panel = NSSavePanel(); panel.allowedContentTypes = [.zip]
            panel.nameFieldStringValue = id + ".zip"
            guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return ["cancelled": true] }
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            let (data, response) = try await accounts.requestData("/v1/pets/archive/" + id + "/export", post: true, body: ["contentDigest": digest])
            guard response.value(forHTTPHeaderField: "Content-Type") == "application/zip",
                  data.count <= PetFileLimits.archiveBytes else { throw BridgeError(code: "invalid_response") }
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            try data.write(to: url, options: .atomic)
            return ["cancelled": false]
        case "petSelect": return try await pets.select(input)
        case "companionTaskContext":
            let id = input["taskId"] as? String
            guard id == nil || (id!.count <= 256 && !id!.isEmpty) else { throw BridgeError(code: "invalid_request") }
            visibleTaskId = id
            return NSNull()
        case "companionContext":
            let id = input["conversationId"] as? String
            guard input["conversationId"] == nil || input["conversationId"] is NSNull || id != nil else { throw BridgeError(code: "invalid_request") }
            guard id == nil || id!.range(of: "^[A-Za-z0-9_-]{1,160}$", options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
            visibleConversationId = id
            companion.viewingDidChange()
            return NSNull()
        case "companionOpen":
            guard let key = input["key"] as? String, key.count <= 600 else { throw BridgeError(code: "invalid_request") }
            companion.openNotice(key)
            return NSNull()
        case "desktopFirstPaint":
            let afterPaint = onFirstDesktopPaint
            onFirstDesktopPaint = nil
            afterPaint?()
            return NSNull()
        case "desktopStartupComposerPainted":
            if !startupComposerLogged, let duration = CollectorApp.startupElapsedTime() {
                startupComposerLogged = true
                NSLog("hi harness startup composer painted: %d ms", duration)
            }
            return NSNull()
        case "desktopStartupReady":
            let duration = CollectorApp.takeStartupReadyTime()
            if let duration {
                NSLog("hi harness startup UI ready: %d ms", duration)
                if let gates = input["gates"] as? [String: Int],
                   let avatar = gates["avatar"], let chat = gates["chat"], let plugins = gates["plugins"] {
                    NSLog("hi harness WebView startup gates (navigation-relative ms): rail avatar=%d chat with avatar=%d plugins=%d",
                          avatar, chat, plugins)
                }
            }
            if collectNotifications { collector.refresh() }
            return duration.map { $0 as Any } ?? NSNull()
        case "companionReady":
            if !companionPageReady {
                pets.start { [weak self] in
                    guard let self, self.companionPageReady else { return }
                    self.companion.show()
                }
            }
            companionPageReady = true
            if pendingPetSettings { openPetSettings() }
            publishUnread()
            openCompanionTarget()
            return NSNull()
        case "openObservedConversation":
            guard let id = input["conversationId"] as? String, UUID(uuidString: id) != nil else {
                throw BridgeError(code: "invalid_request")
            }
            guard companionPageReady, let web = webView, location.allows(web.url) else {
                throw BridgeError(code: "unavailable")
            }
            let target: [String: Any] = ["identity": identity.revision, "conversationId": id, "observedConversation": true]
            web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-open-attention', {detail: target}));", arguments: ["target": target], in: nil, in: .page, completionHandler: nil)
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            return NSNull()
        case "exportCapturedPrompt":
            guard let id = input["id"] as? String,
                  UUID(uuidString: id) != nil else { throw BridgeError(code: "invalid_request") }
            let version = identity.revision
            guard let prompt = try await request("/v1/model-usage/prompts/" + id) as? [String: Any] else {
                throw BridgeError(code: "invalid_response")
            }
            let bytes = try JSONSerialization.data(withJSONObject: prompt, options: [.prettyPrinted, .sortedKeys])
            guard bytes.count <= 1024 * 1024, version == identity.revision else { throw BridgeError(code: "identity_changed") }
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.json]
            panel.nameFieldStringValue = "HH-prompt-" + id + ".json"
            panel.title = DesktopLanguage.text("导出本地 Prompt", "Export local prompt")
            guard let exportWindow, exportWindow.isVisible,
                  await panel.beginSheetModal(for: exportWindow) == .OK, let destination = panel.url else { return ["cancelled": true] }
            guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
            try bytes.write(to: destination, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
            return ["cancelled": false, "filename": destination.lastPathComponent]
        case "exportDiagnostics":
            guard let from = input["from"] as? String, let to = input["to"] as? String,
                  from.count <= 40, to.count <= 40 else { throw BridgeError(code: "invalid_request") }
            let version = identity.revision
            guard let archive = try await request("/v1/diagnostics/export", post: true, body: ["from": from, "to": to]) as? [String: Any],
                  let filename = archive["filename"] as? String,
                  let encoded = archive["archiveBase64"] as? String, encoded.utf8.count <= 280 * 1024 * 1024,
                  let bytes = Data(base64Encoded: encoded), bytes.count <= 200 * 1024 * 1024 else { throw BridgeError(code: "invalid_response") }
            guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
            let panel = NSSavePanel(); panel.allowedContentTypes = [.zip]
            panel.nameFieldStringValue = filename
            panel.title = DesktopLanguage.text("导出问题记录", "Export diagnostics")
            guard await panel.beginSheetModal(for: window) == .OK, let destination = panel.url else { return ["cancelled": true] }
            guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
            try bytes.write(to: destination, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
            NSWorkspace.shared.activateFileViewerSelecting([destination])
            return ["cancelled": false, "filename": destination.lastPathComponent, "warnings": archive["warnings"] as? [String] ?? [], "warningCodes": archive["warningCodes"] ?? NSNull()]
        case "desktopUpdateStatus":
            return try updates?.status() ?? ["supported": false]
        case "desktopSetAutoDownload":
            guard let updates else { throw BridgeError(code: "unavailable") }
            guard let enabled = input["enabled"] as? Bool else { throw BridgeError(code: "invalid_request") }
            try updates.setAutoDownloadEnabled(enabled)
            return try updates.status()
        case "desktopCheckUpdates":
            guard let updates else { throw BridgeError(code: "unavailable") }
            await updates.check()
            return try updates.status()
        case "desktopDownloadUpdate", "desktopInstallUpdate":
            guard let updates else { throw BridgeError(code: "unavailable") }
            await updates.perform(install: method == "desktopInstallUpdate")
            return try updates.status()
        case "desktopOpenUpdatePackage":
            guard let updates else { throw BridgeError(code: "unavailable") }
            updates.openDownloaded()
            return try updates.status()
        case "storageSpace", "cleanStorageSpace":
            return try await storageSpace(method, input)
        case "storageInstances":
            guard let onStorageInstances, ownsManagementTarget?(config) == true else {
                throw BridgeError(code: "storage_not_managed")
            }
            let revision = identity.revision
            guard try identity.current() != nil, input["identity"] as? String == revision else {
                throw BridgeError(code: "identity_changed")
            }
            guard let command = input["command"] as? [String: Any] else {
                throw BridgeError(code: "invalid_request")
            }
            return try await onStorageInstances(command, { [weak self] in self?.identity.revision == revision })
        case "installedStatus":
            var status: [String: Any] = ["warnings": startupWarnings, "settingsAvailable": onSettings != nil]
            status["codexWarning"] = codexWarning?.localizedDescription
            if case .incomplete? = codexWarning { status["codexRepairRequired"] = true }
            status["codexCliProgress"] = codexCliProgress?.payload
            status["storageSpaceAvailable"] = storageDirectory != nil
            if let codexIsolation {
                status["codexIsolation"] = codexIsolation
                status["codexArchiveAvailable"] = onPreviewCodexArchive != nil
            }
            return status
        case "cancelCodexLogin":
            onCancelCodexLogin?()
            return NSNull()
        case "changeCodexAccount", "setCodexIsolation", "previewCodexArchive", "confirmCodexArchive":
            return try await updateCodexSettings(method, input)
        case "checkCodexHealth":
            guard let onCheckCodexHealth else { return NSNull() }
            guard try await onCheckCodexHealth() else { return false }
            if checkCodexConnection {
                let profiles = try await accounts.request("/v1/runtime-profiles?kind=codex") as? [[String: Any]]
                return profiles?.contains { $0["profileId"] as? String == "codex" && $0["availability"] as? String == "ready" } == true
            }
            return true
        case "openModelSettings":
            guard onSettings != nil else { throw BridgeError(code: "unavailable") }
            onSettings?(); return NSNull()
        case "chatSyncOpen", "chatSyncClose", "chatSyncPing":
            guard let id = input["id"] as? String, id.range(of: "^[a-zA-Z0-9_-]{1,100}$", options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
            if method == "chatSyncClose" { sync.close(id: id); return NSNull() }
            if method == "chatSyncPing" { try await sync.ping(id: id); return NSNull() }
            let cursor = input["cursor"] as? String
            guard input["cursor"] == nil || (cursor != nil && cursor!.count <= 200) else { throw BridgeError(code: "invalid_request") }
            var url = URLComponents(url: CollectorApp.request(config, "/v1/sync").url!, resolvingAgainstBaseURL: false)!
            url.scheme = url.scheme == "https" ? "wss" : "ws"
            guard let selected = try identity.current() else { throw BridgeError(code: "unauthenticated") }
            sync.open(id: id, url: url.url!, token: selected.token, agentId: selected.agentId, cursor: cursor) { [weak self] event in
                guard let self, let web = self.webView, self.location.allows(web.url) else { throw BridgeError(code: "unavailable") }
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-chat-sync', {detail: event}));", arguments: ["event": event], in: nil, in: .page) { result in
                        switch result {
                        case .success: continuation.resume()
                        case .failure(let error): continuation.resume(throwing: error)
                        }
                    }
                }
            }
            return NSNull()
        case "desktopStatus":
            var value: [String: Any] = ["notificationDatabase": notificationAccessStatus(), "verification": config.verification == true]
            value["collector"] = collector.status()
            value["selectedApplications"] = collector.selectedApplications
            return value
        case "notificationSubscriptions":
            return try await collector.subscriptions()
        case "addNotificationApplication":
            let version = identity.revision
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.applicationBundle]
            panel.canChooseDirectories = false
            panel.allowsMultipleSelection = false
            panel.directoryURL = URL(fileURLWithPath: "/Applications")
            panel.prompt = DesktopLanguage.text("添加", "Add")
            let result = await panel.begin()
            guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
            if result == .OK, let url = panel.url { return try await collector.addApplication(url) }
            return try await collector.subscriptions()
        case "removeNotificationApplication":
            guard let appId = input["appId"] as? String, !appId.isEmpty, appId.count <= 1000 else { throw BridgeError(code: "invalid_request") }
            return try await collector.removeApplication(appId)
        case "setNotificationSubscription":
            guard let appId = input["appId"] as? String, !appId.isEmpty, appId.count <= 1000,
                  let enabled = input["enabled"] as? Bool else { throw BridgeError(code: "invalid_request") }
            return try await collector.setSubscription(appId: appId, enabled: enabled)
        case "openPermissions":
            guard NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!) else { throw BridgeError(code: "unavailable") }; return NSNull()
        case "testNotification": try await CollectorApp.notify(); return NSNull()
        case "copyReferenceLink":
            guard let value = input["url"] as? String, value.count <= 8192,
                  let url = URL(string: value), url.scheme == "https", url.host != nil else { throw BridgeError(code: "invalid_request") }
            NSPasteboard.general.clearContents()
            guard NSPasteboard.general.setString(value, forType: .string) else { throw BridgeError(code: "unavailable") }
            return NSNull()
        case "chooseProjectDirectory":
            let revision = identity.revision
            let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false
            panel.canCreateDirectories = false; panel.allowsMultipleSelection = false
            panel.message = DesktopLanguage.text("选择项目文件夹或新项目的存放位置", "Choose a project folder or a location for a new project")
            panel.prompt = DesktopLanguage.text("选择文件夹", "Choose folder")
            let response = await panel.beginSheetModal(for: window)
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            return response == .OK ? (panel.url?.path as Any? ?? NSNull()) : NSNull()
        case "previewArtifactImage":
            guard let title = input["name"] as? String, !title.isEmpty, title.count <= 255,
                  title == URL(fileURLWithPath: title).lastPathComponent,
                  title != ".", title != "..",
                  title.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
                  let mime = input["mimeType"] as? String,
                  let encoded = input["base64"] as? String,
                  encoded.count <= DesktopAttachmentFile.limit * 4 / 3 + 4,
                  let data = Data(base64Encoded: encoded), data.count <= DesktopAttachmentFile.limit
            else { throw BridgeError(code: "invalid_image") }
            try showImagePreview(data, title: title, svg: mime == "image/svg+xml")
            return NSNull()
        case "chooseAttachments", "addFileAttachment", "saveAttachment", "pasteGif":
            let revision = identity.revision
            let root = try await attachmentRoot()
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            if method == "chooseAttachments" {
                let panel = NSOpenPanel()
                panel.canChooseDirectories = false; panel.canChooseFiles = true; panel.allowsMultipleSelection = true
                guard await panel.beginSheetModal(for: window) == .OK else { return [] }
                guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
                return try importAttachments(panel.urls, root: root)
            }
            if method == "addFileAttachment" {
                guard let path = input["path"] as? String, path.count <= 8192,
                      path.hasPrefix("/"), !path.hasPrefix("//"),
                      path.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { throw BridgeError(code: "invalid_request") }
                return try importAttachments([URL(fileURLWithPath: path)], root: root)
            }
            if method == "pasteGif" {
                guard let data = NSPasteboard.general.data(forType: NSPasteboard.PasteboardType("com.compuserve.gif")) else { return NSNull() }
                guard try DesktopAttachmentFile.image(data) == "image/gif" else { throw BridgeError(code: "invalid_image") }
                return try DesktopAttachmentFile.save(data, name: DesktopLanguage.text("粘贴图片.gif", "Pasted image.gif"), root: root)
            }
            if method == "saveAttachment" {
                guard let name = input["name"] as? String, let encoded = input["base64"] as? String,
                      encoded.count <= DesktopAttachmentFile.limit * 4 / 3 + 4,
                      let data = Data(base64Encoded: encoded) else { throw BridgeError(code: "invalid_request") }
                return try DesktopAttachmentFile.save(data, name: name, root: root)
            }
            return NSNull()
        case "readMessageImage", "previewMessageImage", "copyMessageImage":
            guard let path = input["path"] as? String, path.count <= 8192,
                  path.hasPrefix("/"), !path.hasPrefix("//"),
                  !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { throw BridgeError(code: "invalid_request") }
            let revision = identity.revision
            let url = URL(fileURLWithPath: path)
            let (data, source) = try await Task.detached(priority: .userInitiated) {
                let data = try DesktopAttachmentFile.readLocalFile(url)
                let mime = try DesktopAttachmentFile.image(data)
                let source = method == "readMessageImage" ? "data:\(mime);base64,\(data.base64EncodedString())" : nil
                return (data, source)
            }.value
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            if let source { return source }
            if method == "copyMessageImage" {
                try DesktopAttachmentFile.copyImage(data)
            } else {
                try showImagePreview(data, title: url.lastPathComponent)
            }
            return NSNull()
        case "readImage", "previewImage", "copyImage", "downloadFile", "revealAuthorizedFile":
            guard let path = input["path"] as? String, path.count <= 8192,
                  path.hasPrefix("/"), !path.hasPrefix("//"),
                  !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw BridgeError(code: "invalid_request") }
            let revision = identity.revision
            let roots: [URL]
            if let conversationId = input["conversationId"] as? String {
                roots = try await authorizedFileRoots(conversationId)
            } else if method == "readImage" || method == "previewImage" || method == "copyImage" {
                roots = [try await attachmentRoot()]
            } else {
                throw BridgeError(code: "invalid_request")
            }
            guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
            let url = URL(fileURLWithPath: path)
            if method == "revealAuthorizedFile" {
                let resolved = url.resolvingSymlinksInPath().path
                guard roots.contains(where: { resolved.hasPrefix($0.resolvingSymlinksInPath().path + "/") }) else { throw BridgeError(code: "file_outside_workspace") }
                guard FileManager.default.fileExists(atPath: resolved) else { throw BridgeError(code: "not_found") }
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: resolved)])
                return NSNull()
            }
            let data = try DesktopAttachmentFile.read(url, roots: roots)
            if method == "downloadFile" {
                let panel = NSSavePanel()
                panel.nameFieldStringValue = url.lastPathComponent
                guard await panel.beginSheetModal(for: window) == .OK, let destination = panel.url else { return ["cancelled": true] }
                try data.write(to: destination, options: .atomic)
                return ["cancelled": false]
            }
            let mime = try DesktopAttachmentFile.image(data)
            if method == "readImage" { return "data:\(mime);base64,\(data.base64EncodedString())" }
            if method == "copyImage" { try DesktopAttachmentFile.copyImage(data) }
            else { try showImagePreview(data, title: url.lastPathComponent) }
            return NSNull()
        case "revealLocalFile", "openLocalFile":
            guard let path = input["path"] as? String, path.count <= 8192,
                  path.hasPrefix("/"), !path.hasPrefix("//"),
                  path.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { throw BridgeError(code: "invalid_request") }
            let url = URL(fileURLWithPath: path).standardizedFileURL
            guard FileManager.default.fileExists(atPath: url.path) else { throw BridgeError(code: "not_found") }
            if method == "openLocalFile" {
                guard NSWorkspace.shared.open(url) else { throw BridgeError(code: "open_failed") }
            } else { NSWorkspace.shared.activateFileViewerSelecting([url]) }
            return NSNull()
        case "chatRequest":
            guard let path = input["path"] as? String, path.count < 600,
                  let verb = input["verb"] as? String, ["GET", "POST"].contains(verb),
                  path == "/v1/browser/pairing" || (verb == "POST" && path == "/v1/browser/revoke") ||
                  path.range(of: #"^/v1/(outputs/(?:settings|review-models)|debug/traces|memory-store/(?:status|maintenance|embedding/settings|graph/(?:retry|settings)|recent/(?:ingest|recall|list|jsonl/(?:import|recall|delete)|windows/(?:claim|finish)))|memories(?:/(?:recall|list|graph)|/[A-Za-z0-9][A-Za-z0-9._:%-]{0,383}(?:/delete|/conflicts)?)?|diagnostics/upload|pets(?:\?petApiVersion=1|/[a-z][a-z0-9-]{0,63}/delete)|plugins(?:/catalog|/ui\?platform=desktop&uiApiVersion=1|/[a-z][a-z0-9-]{0,63}/(?:config|enable|disable|ideas/[a-z][a-z0-9-]{0,63}/(?:start|status)|http(?:/[a-zA-Z0-9_-]+)+))?|agents(?:/[a-zA-Z0-9_-]+/name)?|me(?:/reply-style)?|channel-applications(?:\?(?:search|category|cursor)=[^&#\s]{0,8192}(?:&(?:search|category|cursor)=[^&#\s]{0,8192}){0,2})?|connections(?:/catalog|/[a-zA-Z0-9_-]+/(start|disconnect|revoke|settings|capabilities|ingest-url))?|authorization/[a-zA-Z0-9_-]+|tasks/counts|goals/[a-zA-Z0-9_-]+/tasks/counts|goals-tasks/version|goal-updates(?:\?(?:cursor=[a-zA-Z0-9_-]+(?:&notified=true)?|notified=true))?|decision-settings(?:/(providers|test|ollama-models))?|background-budget|model-usage/(?:operations|prompt-settings|prompts/[a-f0-9-]{36})|model-usage\?startDate=\d{4}-\d{2}-\d{2}&endDate=\d{4}-\d{2}-\d{2}&utcOffsetMinutes=-?\d{1,3}(?:&source=(?:user|background|unknown))?|model-configurations(?:/(?:discover-gpt|import-gpt|[a-f0-9-]{36}/delete))?|model-providers(?:/[a-z][a-z0-9-]{0,63}/models)?|harness-installations(?:/codex(?:\?view=selected|/(?:select|update))?|/(?:pi|codex|openclaw|opencode)/(?:install|connect))?|runtime-profiles(?:/codex/default-connection|/[a-zA-Z0-9_-]+/(?:models|sidechat-permission)|\?view=(?:main|selection)(?:&profileId=[a-zA-Z0-9_-]{1,100})?|\?kind=codex&view=selection|\?kind=(?:pi|codex|openclaw|opencode|claude-code)(?:&view=(?:main|selection)(?:&profileId=[a-zA-Z0-9_-]{1,100})?)?)?|computer-use/apps(?:/[a-f0-9]{64}/revoke)?|conversations/[a-zA-Z0-9_-]+/artifacts(?:/[a-f0-9-]{36}/preview)?|chat/sidechats|chat/history-sources|chat/history-sessions/create|chat/references(?:/(list|prepare|projects|[a-f0-9]{64}))?|chat/memory/(agent|user)|chat/memory-documents(?:\?[^|)]+)?(?:/[^|)]+)?|chat/skills(?:/[a-z0-9][a-z0-9-]{0,63}(?:/(?:enabled|delete))?)?|events/(?:batches/[a-zA-Z0-9_-]+|[a-f0-9]{64}(?:/request(?:\?batchId=[a-zA-Z0-9_-]{1,200})?)?)|schedules(?:\?limit=100(?:&cursor=[a-zA-Z0-9%_.~-]+)?(?:&goalId=[a-zA-Z0-9_-]+)?)?|tasks(?:/[a-zA-Z0-9_-]+(?:/(?:complete|confirm|state))?|\?limit=(?:[1-9][0-9]?|100)(?:&view=needs_me|&worker=(?:human|agent))?(?:&section=(?:unfinished|done|closed))?(?:&state=(?:open|in_progress|done|closed|awaiting_confirmation))?(?:&cursor=[a-zA-Z0-9%_.~-]+)?)|goals(?:/[a-zA-Z0-9_-]+(?:/(tasks|progress|conversation|state|rules|edit-draft|attention))?)?(?:\?limit=(?:[1-9][0-9]?|100)(?:&cursor=[a-zA-Z0-9%_.~-]+)?)?|chat/conversations(?:/[a-zA-Z0-9_-]+(?:/(messages|steer|card-response|interrupt|reconcile|runtime|approvals|user-input|runs/[a-zA-Z0-9_-]+)|\?limit=[1-9][0-9]{0,5})?)?)$"#, options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
            if verb == "GET", path == "/v1/harness-installations",
               try identity.current()?.local == true, let scan = onboardingInstallationsScan {
                let revision = identity.revision
                onboardingInstallationsScan = nil
                if let data = try? await scan.value,
                   var status = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
                    status["canManage"] = true
                    return status
                }
            }
            if verb == "GET", path == "/v1/harness-installations/codex?view=selected",
               try identity.current()?.local == true, let scan = onboardingScan {
                let revision = identity.revision
                onboardingScan = nil
                if let data = try? await scan.value,
                   let status = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let path = status["runningPath"] as? String,
                   path.isEmpty || FileManager.default.isExecutableFile(atPath: path) {
                    guard revision == identity.revision else { throw BridgeError(code: "identity_changed") }
                    return status
                }
            }
            let result = try await request(path, post: verb == "POST", body: input["body"])
            if verb == "POST", path.hasPrefix("/v1/agents/"), path.hasSuffix("/name"),
               input["identity"] as? String == identity.revision,
               let renamed = result as? [String: Any],
               let agentId = renamed["agentId"] as? String,
               agentId == (try? identity.current())?.agentId,
               let name = renamed["name"] as? String {
                companion.agentName = name
            }
            if verb == "POST", path.hasSuffix("/start"),
               let value = result as? [String: Any], value["status"] as? String == "authorizing",
               let flow = value["flow"] as? [String: Any] {
                guard let address = flow["authorizationUrl"] as? String, let url = URL(string: address), allowedAuthorizationURL(url) else { throw BridgeError(code: "invalid_authorization") }
                guard NSWorkspace.shared.open(url) else { throw BridgeError(code: "browser_unavailable") }
            }
            return result
        case "connections": return try await request("/v1/connections")
        case "copyText":
            guard let text = input["text"] as? String else { throw BridgeError(code: "invalid_request") }
            NSPasteboard.general.clearContents()
            guard NSPasteboard.general.setString(text, forType: .string) else { throw BridgeError(code: "clipboard_failed") }
            return NSNull()
        case "deliveryStatus": return try await request("/v1/delivery")
        case "events":
            let cursor = (input["cursor"] as? String ?? "").addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            return try await request("/v1/events?limit=50&cursor=\(cursor)")
        default: break
        }
        guard let id = input["id"] as? String, id.range(of: "^[a-zA-Z0-9_-]{1,200}$", options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
        switch method {
        case "event": return try await request("/v1/events/\(id)")
        case "eventRequest": return try await request("/v1/events/\(id)/request")
        case "retry", "deliver": return try await request("/v1/events/\(id)/\(method)", post: true)
        case "connect", "disconnect", "sync", "revoke": return try await request("/v1/connections/\(id)/\(method)", post: true)
        case "authorizationStatus": return try await request("/v1/authorization/\(id)")
        case "authorize":
            guard var flow = try await request("/v1/connections/\(id)/authorize", post: true) as? [String: Any],
                  let address = flow.removeValue(forKey: "authorizationUrl") as? String,
                  let url = URL(string: address), allowedAuthorizationURL(url) else { throw BridgeError(code: "invalid_authorization") }
            guard NSWorkspace.shared.open(url) else { throw BridgeError(code: "browser_unavailable") }
            return flow
        default: throw BridgeError(code: "unsupported")
        }
    }
    private func publishUnread() {
        guard companionPageReady, let web = webView, location.allows(web.url) else { return }
        let unread = companion.unread
        let state: [String: Any] = ["identity": identity.revision, "main": unread.main, "goalIds": unread.goalIds]
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-unread-changed', {detail: state}));", arguments: ["state": state], in: nil, in: .page, completionHandler: nil)
    }
    func publishCodexCliApplied() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('hh-codex-cli-applied'))")
    }
    private func publishCodexCliProgress() {
        guard let web = webView, location.allows(web.url) else { return }
        let progress: Any = codexCliProgress.map { $0.payload as Any } ?? NSNull()
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-codex-cli-progress', {detail: progress}));", arguments: ["progress": progress], in: nil, in: .page, completionHandler: nil)
    }
    private func publishPetChanged() {
        guard let web = webView, location.allows(web.url) else { return }
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-pet-changed', {detail: {identity}}));", arguments: ["identity": identity.revision], in: nil, in: .page, completionHandler: nil)
    }
    private func openCompanionTarget() {
        guard companionPageReady, let request = pendingCompanionTarget, let web = webView, location.allows(web.url) else { return }
        if pendingBudgetPage {
            web.callAsyncJavaScript("location.hash = 'background-budget'", arguments: [:], in: nil, in: .page) { [weak self] result in
                if case .success = result, let self, self.pendingCompanionTarget == request {
                    self.pendingBudgetPage = false; self.pendingCompanionTarget = nil
                }
            }
            return
        }
        var target: [String: Any] = ["identity": identity.revision]
        if let item = pendingCompanionItem {
            target["conversationId"] = item.conversationId
            target["conversationPurpose"] = item.conversationPurpose
            target["goalId"] = item.goalId
            target["kind"] = item.kind
            target["messageId"] = item.messageId
            target["runId"] = item.runId
            target["approvalId"] = item.approvalId
        }
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('hh-open-attention', {detail: target}));", arguments: ["target": target], in: nil, in: .page) { [weak self] result in
            if case .success = result, let self, self.pendingCompanionTarget == request {
                self.pendingCompanionItem = nil; self.pendingCompanionTarget = nil
            }
        }
    }
    private func account(_ input: [String: Any]) async throws -> Any {
        let previous = identity.revision
        let result = try await accounts.perform(input)
        if previous != identity.revision {
            onDiagnosticSessionChanged?(try? identity.current())
            closeDeveloperTools()
            closeImagePreviews()
            cancelAssets()
            sync.close()
            visibleConversationId = nil
            visibleTaskId = nil
            queuePresence()
            companionPageReady = false
            pendingCompanionItem = nil
            pendingCompanionTarget = nil
            pendingBudgetPage = false
            companion.hideForIdentityChange()
            companion.resetIdentity()
            pets.identityChanged()
        }
        if collectNotifications, input["action"] as? String == "session" {
            if onLaunchContentReady == nil { collector.refresh() }
        } else if collectNotifications {
            let newSelection = previous != identity.revision && input["action"] as? String != "changePassword"
            await collector.refresh(newSelection: newSelection)?.value
        }
        return result
    }
    func request(_ path: String, post: Bool = false, body: Any? = nil, credential: DesktopCredential? = nil, anonymous: Bool = false) async throws -> Any {
        try await accounts.request(path, post: post, body: body, credential: credential, anonymous: anonymous)
    }

}
struct BridgeError: Error { let code: String }

func notificationAccessStatus() -> String {
    let source = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Group Containers/group.com.apple.usernoted/db2/db").path
    var permission = "readable"
    do { _ = try readNotifications(path: source, afterTime: Date().timeIntervalSinceReferenceDate, afterSequence: 0, subscriptions: [:]) }
    catch { permission = (error as? CollectorError)?.rawValue ?? "unavailable" }
    return permission
}
