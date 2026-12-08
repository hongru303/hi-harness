import Darwin
import AppKit
import Foundation
import os

struct InstalledSettings: Codable {
    struct Decision: Codable {
        var enabled: Bool; var provider: String; var endpoint: String; var model: String
        var tokenEnv: String; var headers: [String: String]?; var timeoutMs: Int?; var maxOutputTokens: Int?
    }
    var version: Int; var codexPath: String; var isolatedCodexHome: Bool?; var reuseLocalCodexLogin: Bool?; var localCodexAccountKey: String?; var firstRunSetupPending: Bool?; var decision: Decision
}
struct DesktopLaunchSettings: Decodable {
    let version: Int
    let firstRunSetupPending: Bool?
    let codexPath: String
}
struct DesktopDefaults: Decodable { let decision: InstalledSettings.Decision }
struct CodexRestoreResult: Decodable { let restored: Int?; let remaining: Int? }
private struct CodexRestoreResponse: Decodable { let codexRestore: CodexRestoreResult?; let settingsMs: Int? }
struct RuntimeReady: Decodable {
    let nonce: String; let config: CollectorConfig; let warnings: [String]?
    let canApplyCodex: Bool?; let workerPid: Int?
    let storageControlToken: String?
}
struct RuntimeStartupMigrationProgress: Decodable, Equatable {
    enum Phase: String, Decodable { case schema, copy, check, verify }
    let phase: Phase
    let completed: Int?
    let total: Int?
}
private struct RuntimeStartupState: Decodable {
    let nonce: String
    let hostPid: Int32
    let attemptId: String
    let startedAt: Int64
    let workerPid: Int?
    let storageStartupOperationId: String?
    let recoveringStorageOperationId: String?
    let migration: RuntimeStartupMigrationProgress?
    let migrationPhaseStartedAt: Int64?
}
private struct PendingStoragePreparation {
    let requestId = UUID()
    let operationId: String
    let previousAttempt: String?
    let nonce: String
}
private struct StorageStartupClock {
    private var phaseStartedAt: Int64?
    private var started = ContinuousClock.now
    private var previous: RuntimeStartupMigrationProgress?
    private var previousElapsed = -1

    mutating func update(_ state: RuntimeStartupState,
                         display: (RuntimeStartupMigrationProgress?, Int) -> Void) {
        let progress = state.migration
        if phaseStartedAt != state.migrationPhaseStartedAt || previous?.phase != progress?.phase {
            phaseStartedAt = state.migrationPhaseStartedAt
            started = Self.instant(at: phaseStartedAt)
        }
        let elapsed = progress == nil ? 0 : Int(started.duration(to: .now).components.seconds)
        if progress != previous || elapsed != previousElapsed && progress != nil {
            display(progress, elapsed)
        }
        previous = progress
        previousElapsed = elapsed
    }

    static func instant(at milliseconds: Int64?) -> ContinuousClock.Instant {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return .now - .milliseconds(max(0, now - (milliseconds ?? now)))
    }
}
struct RuntimeCodexStatus: Decodable {
    let runningPath: String
    let pendingPath: String?
    let currentVersion: String?
    let cliAvailability: String
    let loginStatus: String
    let requiresLocalLogin: Bool
    let canRepair: Bool
    let installOnFirstLogin: Bool
    var selectedPath: String { pendingPath ?? runningPath }
    var issue: CodexEnvironmentIssue? {
        guard cliAvailability == "available" else { return cliAvailability == "unavailable" ? .missing : .invalid }
        return requiresLocalLogin && ["signedOut", "unknown"].contains(loginStatus) ? .loginRequired : nil
    }
}
enum InstalledError: LocalizedError {
    case message(String, reason: StaticString? = nil)
    var errorDescription: String? { if case .message(let text, _) = self { return text }; return nil }
    var reason: StaticString? { if case .message(_, let reason) = self { return reason }; return nil }
}

// This process owns only the Runtime it launched. Developer services are never reused or stopped.
@MainActor final class BundledRuntime {
    let resources: URL
    let directory: URL
    private var child: Process?
    var isStopped: Bool { child == nil && runtimeLog == nil }
    private var lifetimePipe: Pipe?
    private var runtimeLog: RuntimeLog?
    private var loginProcess: Process?
    private(set) var port: String?
    private(set) var warnings: [String] = []
    var onUnexpectedExit: (() -> Void)?
    var onStorageDesktopRestart: (() -> Void)?
    var onCodexCliApplied: ((CodexEnvironmentIssue?) -> Void)?
    var onCodexCliProgress: ((CodexCliProgress?) -> Void)?
    var onStorageStartupProgress: ((RuntimeStartupMigrationProgress?, Int) -> Void)?
    private var storageStartupObserver: Task<Void, Never>?
    private var pendingStoragePreparation: PendingStoragePreparation?
    private var stopGeneration = 0
    private(set) var codexCliProgress: CodexCliProgress? { didSet { onCodexCliProgress?(codexCliProgress) } }
    private var codexActivation: Task<Void, Never>?
    private var launchNonce: String?
    private var stopping = false
    private var ready = false
    private let storageTransport = LocalTransport()
    let usesManagedCodex: Bool

    init(resources: URL, directory: URL, usesManagedCodex: Bool = Bundle.main.object(forInfoDictionaryKey: "HHManagedCodex") as? Bool == true) {
        self.resources = resources; self.directory = directory; self.usesManagedCodex = usesManagedCodex
    }
    func commandEnvironment() throws -> [String: String] {
        do { return try DesktopCommand.commandEnvironment(resources: resources, shellPath: "") }
        catch {
            throw InstalledError.message(
                DesktopLanguage.text("无法访问系统用户临时目录，请检查系统权限后重试。", "The system user temporary directory is unavailable. Check system permissions and try again."),
                reason: "desktop_temp_dir_unavailable")
        }
    }
    func decisionProviders() throws -> Any {
        let data = try Data(contentsOf: resources.appendingPathComponent("desktop-defaults.json"))
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any], let providers = value["decisionProviders"] as? [[String: Any]] else {
            throw InstalledError.message(DesktopLanguage.text("安装包缺少判断服务目录，请重新安装。", "The installer is missing decision service files. Reinstall hi harness."))
        }
        return providers
    }
    private func runningRuntime() -> RuntimeReady? {
        guard ready, child?.isRunning == true, let launchNonce,
              let data = try? Data(contentsOf: directory.appendingPathComponent("desktop-ready.json")),
              let state = try? JSONDecoder().decode(RuntimeReady.self, from: data),
              state.nonce == launchNonce else { return nil }
        return state
    }
    private func startupState(host: Process, nonce: String) -> RuntimeStartupState? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("desktop-startup.json")),
              let state = try? JSONDecoder().decode(RuntimeStartupState.self, from: data),
              state.nonce == nonce, state.hostPid == host.processIdentifier else { return nil }
        return state
    }
    private func abortStartup(attemptId: String) async {
        guard var data = try? JSONEncoder().encode(["kind": "abort_startup", "attemptId": attemptId]) else { return }
        data.append(10)
        try? await writeCommand(data)
    }
    private func observeStorageRestart(previousAttempt: String?, operationId: String?, nonce: String) {
        storageStartupObserver?.cancel()
        storageStartupObserver = Task { [weak self] in
            guard let self, let host = child else { return }
            var progress = StorageStartupClock()
            var attemptId: String?
            var started = ContinuousClock.now
            var limit = 90
            var aborted = false
            var recovering = false
            defer { if !Task.isCancelled { self.onStorageStartupProgress?(nil, 0) } }
            while !Task.isCancelled && host.isRunning {
                if let state = startupState(host: host, nonce: nonce), state.attemptId != previousAttempt {
                    let isRecovery = operationId != nil && state.recoveringStorageOperationId == operationId
                    let matches = operationId == nil || state.storageStartupOperationId == operationId || isRecovery
                    if matches {
                        if state.workerPid != nil, let pending = pendingStoragePreparation,
                           pending.operationId == operationId, pending.previousAttempt == previousAttempt {
                            pendingStoragePreparation = nil
                        }
                        if let pid = state.workerPid, runningRuntime()?.workerPid == pid { return }
                        if attemptId != state.attemptId {
                            if recovering && !isRecovery { return }
                            attemptId = state.attemptId
                            started = StorageStartupClock.instant(at: state.startedAt)
                            limit = 90
                            aborted = false
                            recovering = isRecovery
                        }
                        if !aborted {
                            if state.migration != nil { limit = 600 }
                            progress.update(state) { self.onStorageStartupProgress?($0, $1) }
                        }
                    }
                }
                if ContinuousClock.now >= started + .seconds(limit) {
                    guard let attemptId, !aborted else { return }
                    await abortStartup(attemptId: attemptId)
                    if recovering || operationId == nil { return }
                    // The host can make one bounded attempt to reopen the published layout.
                    aborted = true
                    started = .now
                    limit = 90
                    onStorageStartupProgress?(nil, 0)
                }
                do { try await Task.sleep(for: .milliseconds(250)) }
                catch { return }
            }
        }
    }
    func ownsManagementTarget(_ config: CollectorConfig) -> Bool {
        guard let current = runningRuntime()?.config, current.url == config.url, current.token == config.token,
              let host = URL(string: current.url)?.host, ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host) else { return false }
        return true
    }
    func storageInstances(_ command: [String: Any], stillCurrent: @escaping () -> Bool) async throws -> [String: Any] {
        guard let running = runningRuntime(), let token = running.storageControlToken,
              token.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil,
              let base = URL(string: running.config.url), base.host == "127.0.0.1", base.scheme == "http",
              base.user == nil, base.password == nil, base.port != nil,
              let url = URL(string: "/_hh/runtime/storage-instances", relativeTo: base)?.absoluteURL else {
            throw BridgeError(code: "storage_not_managed")
        }
        guard stillCurrent() else { throw BridgeError(code: "identity_changed") }
        var request = URLRequest(url: url, timeoutInterval: 60)
        request.httpMethod = "POST"
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: command)
        let (body, response) = try await storageTransport.session.data(for: request)
        guard stillCurrent() else { throw BridgeError(code: "identity_changed") }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200:
            guard let result = try JSONSerialization.jsonObject(with: body) as? [String: Any] else {
                throw BridgeError(code: "invalid_response")
            }
            if result["restartRequired"] as? Bool == true {
                var message: [String: Any] = ["kind": "apply_storage_primary"]
                let operationId = result["storageStartupOperationId"] as? String
                let relaunchDesktop = operationId == nil && (command["action"] as? String) == "requestPrimary"
                if let operationId {
                    message["storageStartupOperationId"] = operationId
                }
                let previous = child.flatMap { startupState(host: $0, nonce: running.nonce)?.attemptId }
                let pending = operationId.map {
                    PendingStoragePreparation(operationId: $0, previousAttempt: previous, nonce: running.nonce)
                }
                if relaunchDesktop { message["relaunchDesktop"] = true }
                var data = try JSONSerialization.data(withJSONObject: message)
                data.append(10)
                if let pending { pendingStoragePreparation = pending }
                do { try await writeCommand(data) }
                catch {
                    if pendingStoragePreparation?.requestId == pending?.requestId {
                        pendingStoragePreparation = nil
                    }
                    throw error
                }
                if !relaunchDesktop {
                    observeStorageRestart(previousAttempt: previous, operationId: operationId, nonce: running.nonce)
                }
            }
            return result
        case 400: throw BridgeError(code: "invalid_request")
        case 403: throw BridgeError(code: "forbidden")
        case 404: throw BridgeError(code: "storage_not_managed")
        case 409: throw BridgeError(code: "conflict")
        default: throw BridgeError(code: "runtime_unavailable")
        }
    }
    private func codexRequest(_ action: String = "", post: Bool = false) async throws -> Data {
        guard let config = runningRuntime()?.config else { throw HarnessSetupError(code: "runtime_unavailable") }
        var request = CollectorApp.request(config, "/v1/harness-installations/codex" + action)
        request.timeoutInterval = post ? 1200 : 60
        if post { request.httpMethod = "POST"; request.httpBody = Data("{}".utf8); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HarnessSetupError(code: "harness_unavailable") }
        return data
    }
    var onboardingScan: Task<Data, Error>?
    var onboardingInstallationsScan: Task<Data, Error>?
    func beginOnboardingScan() {
        onboardingScan = Task { try await host("inspect-onboarding-codex") }
        onboardingInstallationsScan = Task { try await host("inspect-onboarding-harnesses") }
    }
    func codexStatus() async throws -> RuntimeCodexStatus {
        try JSONDecoder().decode(RuntimeCodexStatus.self, from: await codexRequest("?view=selected"))
    }
    func runningCodexReady() async throws -> Bool { try await codexStatus().issue == nil }
    func runningCodexHealth() async throws -> Bool { try await codexStatus().cliAvailability == "available" }
    func installCodexCli() async throws {
        codexCliProgress = CodexCliProgress(phase: .installing)
        defer { codexCliProgress = nil }
        _ = try await codexRequest("/install", post: true)
    }
    private func activateCodexAccount(waitForActivation: Bool) async throws {
        guard let running = runningRuntime(), running.canApplyCodex == true, codexActivation == nil else {
            if waitForActivation { throw HarnessSetupError(code: "codex_activation_failed") }
            return
        }
        let request = try JSONSerialization.data(withJSONObject: ["kind": "apply_codex_account"])
        try await writeCommand(request + Data([10]))
        let deadline = ContinuousClock.now + .seconds(60)
        let activation = Task { [weak self] in
            defer { self?.codexActivation = nil }
            while !Task.isCancelled, let self, self.child?.isRunning == true {
                if waitForActivation && ContinuousClock.now >= deadline { return }
                if let state = self.runningRuntime(), state.workerPid != running.workerPid {
                    let issue: CodexEnvironmentIssue?
                    do { issue = try await self.codexStatus().issue } catch { issue = .invalid }
                    if !Task.isCancelled { self.onCodexCliApplied?(issue) }
                    return
                }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        codexActivation = activation
        if waitForActivation {
            await activation.value
            guard let state = runningRuntime(), state.workerPid != running.workerPid else {
                throw HarnessSetupError(code: "codex_activation_failed")
            }
        }
    }

    func decisionDefaults() throws -> InstalledSettings.Decision {
        try JSONDecoder().decode(DesktopDefaults.self, from: Data(contentsOf: resources.appendingPathComponent("desktop-defaults.json"))).decision
    }
    private func validatedCompileCachePath() -> String? {
        let runtimeDir = directory.appendingPathComponent(".runtime")
        let cacheDir = runtimeDir.appendingPathComponent("node-compile-cache")
        let uid = getuid()
        func isSafePrivateDirectory(_ path: String) -> Bool {
            var st = stat()
            guard lstat(path, &st) == 0 else { return false }
            return (st.st_mode & S_IFMT) == S_IFDIR && st.st_uid == uid && (st.st_mode & 0o077) == 0
        }
        let fm = FileManager.default
        // Create and validate .runtime before creating node-compile-cache so createDirectory
        // cannot traverse a pre-existing symlinked or world-writable .runtime directory.
        do {
            try fm.createDirectory(at: runtimeDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            return nil
        }
        guard isSafePrivateDirectory(runtimeDir.path) else { return nil }
        do {
            try fm.createDirectory(at: cacheDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            return nil
        }
        guard isSafePrivateDirectory(cacheDir.path) else { return nil }
        return cacheDir.path
    }
    private func nodeEnvironment() throws -> [String: String] {
        var env = try commandEnvironment()
        if env["NODE_COMPILE_CACHE"] == nil, let cachePath = validatedCompileCachePath() {
            env["NODE_COMPILE_CACHE"] = cachePath
        }
        return env
    }
    private func codexEnvironment(isolated: Bool) throws -> [String: String] {
        var env = try commandEnvironment()
        if isolated { env["CODEX_HOME"] = directory.appendingPathComponent("codex-home").path }
        return env
    }
    func login(_ path: String, isolated: Bool, stagingHome: URL? = nil) async throws {
        guard loginProcess == nil else { throw HarnessSetupError(code: "conflict") }
        let process = Process(); process.executableURL = URL(fileURLWithPath: path)
        process.arguments = stagingHome == nil ? ["login"] : ["-c", "cli_auth_credentials_store=\"file\"", "login"]
        var env = try codexEnvironment(isolated: isolated)
        if let stagingHome { env["CODEX_HOME"] = stagingHome.path }
        process.environment = env
        process.currentDirectoryURL = directory
        // OAuth URLs and authorization codes must not enter product logs.
        process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        loginProcess = process
        defer { loginProcess = nil }
        try process.run()
        let deadline = ContinuousClock.now.advanced(by: .seconds(300))
        while process.isRunning {
            if ContinuousClock.now >= deadline {
                process.terminate()
                break
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        while process.isRunning { try await Task.sleep(nanoseconds: 250_000_000) }
        guard process.terminationStatus == 0 else {
            throw InstalledError.message(isolated ? DesktopLanguage.text("登录未完成，请在 hi harness 中重试。", "Sign-in did not finish. Try again in hi harness.") : DesktopLanguage.text("登录未完成。可重试，或先在终端运行 codex login，返回 hi harness 后会自动检查。", "Sign-in did not finish. Try again or run codex login, then return to hi harness so it can check."))
        }
    }
    func changeCodexAccount(_ mode: String, key: String?, waitForActivation: Bool, stillCurrent: () -> Bool) async throws {
        guard try readSettings().isolatedCodexHome == true, let running = runningRuntime(),
              running.canApplyCodex == true,
              codexActivation == nil else { throw HarnessSetupError(code: "unavailable") }
        let path = try await codexStatus().selectedPath
        guard !path.isEmpty else { throw HarnessSetupError(code:"harness_unavailable") }
        let pending = directory.appendingPathComponent("codex-account-change.json")
        guard !FileManager.default.fileExists(atPath: pending.path) else { throw HarnessSetupError(code: "conflict") }
        var request = ["mode": mode]
        switch mode {
        case "local":
            guard let key else { throw HarnessSetupError(code: "invalid_request") }
            request["key"] = key
        case "browser":
            let home = directory.resolvingSymlinksInPath().appendingPathComponent("codex-browser-login")
            guard home.resolvingSymlinksInPath().standardizedFileURL == home.standardizedFileURL else { throw HarnessSetupError(code: "invalid_request") }
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let auth = home.appendingPathComponent("auth.json")
            if FileManager.default.fileExists(atPath: auth.path) { try FileManager.default.removeItem(at: auth) }
            do {
                try await login(path, isolated: true, stagingHome: home)
                guard FileManager.default.fileExists(atPath: auth.path), stillCurrent() else { throw HarnessSetupError(code: "identity_changed") }
            } catch {
                if FileManager.default.fileExists(atPath: auth.path) { try FileManager.default.removeItem(at: auth) }
                throw error
            }
        case "logout": break
        default: throw HarnessSetupError(code: "invalid_request")
        }
        guard stillCurrent() else { throw HarnessSetupError(code: "identity_changed") }
        _ = try await host("queue-codex-account", input: JSONEncoder().encode(request))
        try await activateCodexAccount(waitForActivation: waitForActivation)
    }

    func cancelLogin() { if let loginProcess, loginProcess.isRunning { loginProcess.terminate() } }
    private var settingsFile: URL { directory.appendingPathComponent("desktop-settings.json") }

    func launchSettings() throws -> DesktopLaunchSettings? {
        let data: Data
        do { data = try Data(contentsOf: settingsFile) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
        // The worker owns validation. Let the setup boot report invalid settings with field paths.
        guard let settings = try? JSONDecoder().decode(DesktopLaunchSettings.self, from: data),
              settings.version == 1 || settings.version == 2 else { return nil }
        return settings
    }

    func readSettings() throws -> InstalledSettings {
        try JSONDecoder().decode(InstalledSettings.self, from: Data(contentsOf: settingsFile))
    }
    func previewOldCodexThreads() async throws -> [String] {
        struct Preview: Decodable { let ids: [String] }
        let data = try await host("codex-archive-preview")
        return try JSONDecoder().decode(Preview.self, from: data).ids
    }
    func archiveOldCodexThreads(_ ids: [String]) async throws -> CodexArchiveResult {
        let data = try await host("codex-archive-confirm", input: JSONEncoder().encode(ids), timeoutSeconds: 120)
        return try JSONDecoder().decode(CodexArchiveResult.self, from: data)
    }
    func markSetup(_ phase: String, milliseconds: Int? = nil) {
        let stamp = ISO8601DateFormatter()
        stamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var fields: [String: Any] = ["event": "desktop.setup_handoff", "phase": phase]
        if let milliseconds { fields["ms"] = milliseconds }
        guard let json = try? JSONSerialization.data(withJSONObject: fields),
              let line = String(data: json, encoding: .utf8) else { return }
        try? RuntimeLog.appendToExisting(Data("[\(stamp.string(from: Date()))][INFO][desktop][\(line)]\n".utf8), directory: directory)
    }
    func promoteSetupWorker() async throws -> CollectorConfig {
        guard let before = runningRuntime(), let pid = before.workerPid else { throw HarnessSetupError(code: "runtime_unavailable") }
        markSetup("promotion_requested")
        try await writeCommand(Data("{\"kind\":\"finish_first_setup\"}\n".utf8))
        let limit = ContinuousClock.now + .seconds(90)
        while ContinuousClock.now < limit {
            guard child?.isRunning == true else { throw HarnessSetupError(code: "runtime_unavailable") }
            if let next = runningRuntime(), let replacement = next.workerPid, replacement != pid {
                try CollectorApp.validate(next.config)
                warnings = next.warnings ?? []
                markSetup("normal_worker_ready")
                return next.config
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw HarnessSetupError(code: "runtime_ready_timeout")
    }
    func save(_ settings: InstalledSettings, token: String, completeFirstRun: Bool = false) async throws -> CodexRestoreResult? {
        var value: [String: Any] = ["settings": try JSONSerialization.jsonObject(with: JSONEncoder().encode(settings))]
        if !token.isEmpty { value["token"] = token }
        if completeFirstRun { value["completeFirstRun"] = true }
        if completeFirstRun { markSetup("configure_started") }
        let data = try await host("configure", input: JSONSerialization.data(withJSONObject: value), timeoutSeconds: 120)
        let result = try JSONDecoder().decode(CodexRestoreResponse.self, from: data)
        if completeFirstRun { markSetup("configure_finished", milliseconds: result.settingsMs) }
        return result.codexRestore
    }
    func setCodexIsolation(_ enabled: Bool) async throws -> CodexRestoreResult? {
        let data = try await host("set-codex-isolation", input: JSONEncoder().encode(enabled), timeoutSeconds: 120)
        return try JSONDecoder().decode(CodexRestoreResponse.self, from: data).codexRestore
    }
    private func host(_ command: String, input: Data? = nil, timeoutSeconds: Int = 40, onLaunch: (@MainActor () -> Void)? = nil, onOutputLine: (@MainActor (String) -> Void)? = nil) async throws -> Data {
        let args = [resources.appendingPathComponent("app/dist/desktop.js").path, command, directory.path, resources.path]
        let result = try await DesktopCommand.command(resources.appendingPathComponent("bin/node").path, args,
            env: try nodeEnvironment(), input: input, mergeError: false, timeoutSeconds: timeoutSeconds, onLaunch: onLaunch, onOutputLine: onOutputLine)
        guard result.code == 0 else {
            if result.output.contains("desktop_decision_token_required") {
                throw InstalledError.message(DesktopLanguage.text("请填写当前判断模型的 Token；切换服务后需要重新填写。", "Enter a token for the current decision model. Enter it again after changing services."))
            }
            if result.output.contains("desktop_channel_configuration_invalid") {
                throw InstalledError.message(DesktopLanguage.text("本机渠道配置格式无效，请检查已安装渠道的配置后重试。", "The local channel configuration is invalid. Check your installed channel settings and try again."))
            }

            if command.hasPrefix("codex-archive-") {
                throw InstalledError.message(DesktopLanguage.text("未能确认旧会话的处理结果，请重新查看归档数量。", "The result for older sessions is unconfirmed. Check the archive count again."))
            }
            throw InstalledError.message(DesktopLanguage.text("配置未保存。请检查配置格式、模型地址与本地凭据文件；已保存的数据不会被清空。", "Could not save configuration. Check its format, the model URL, and local credentials. Existing data is still saved."))
        }
        return Data(result.output.utf8)
    }
    func start(setup: Bool = false) async throws -> CollectorConfig {
        guard child == nil else { throw InstalledError.message(DesktopLanguage.text("Runtime Service 已启动。", "The runtime service is already running.")) }
        // The worker prepares settings, but its cwd and log directory must exist before launch.
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        stopping = false
        ready = false
        let nonce = UUID().uuidString
        let process = Process(); process.executableURL = resources.appendingPathComponent("bin/node")
        process.arguments = [resources.appendingPathComponent("app/dist/desktop.js").path, setup ? "serve-setup" : "serve", directory.path, resources.path, nonce] + (port.map { [$0] } ?? [])
        process.currentDirectoryURL = directory
        let log: RuntimeLog
        do { log = try await Task.detached { [directory] in try RuntimeLog(directory: directory) }.value }
        catch { throw InstalledError.message(DesktopLanguage.text("无法打开 Runtime 日志。", "Could not open the runtime log."), reason: "runtime_log_unwritable") }
        if stopping {
            await log.finish()
            throw CancellationError()
        }
        runtimeLog = log
        let lifetime = Pipe()
        process.standardOutput = log.output; process.standardError = log.output; process.standardInput = lifetime
        process.terminationHandler = { [weak self] exited in Task { @MainActor [weak self] in
            await self?.handleUnexpectedExit(exited)
        } }
        lifetimePipe = lifetime
        do {
            let started = ContinuousClock.now
            var launchEnvironment = try nodeEnvironment()
            launchEnvironment["HH_DESKTOP_START_STARTED_AT"] = String(Int64(Date().timeIntervalSince1970 * 1000))
            process.environment = launchEnvironment
            try process.run(); child = process
            var progress = StorageStartupClock()
            var extended = false
            defer { if extended { onStorageStartupProgress?(nil, 0) } }
            while true {
                let state = startupState(host: process, nonce: nonce)
                if let state, state.migration != nil {
                    extended = true
                    progress.update(state) { self.onStorageStartupProgress?($0, $1) }
                }
                let limit = extended ? 600 : 90
                if ContinuousClock.now >= started + .seconds(limit) ||
                   (!process.isRunning && process.terminationStatus == 79) {
                    if process.isRunning, let state { await abortStartup(attemptId: state.attemptId) }
                    throw InstalledError.message(DesktopLanguage.text("Runtime Service 启动超过 \(limit) 秒，请打开运行日志查看原因。", "The runtime service took longer than \(limit) seconds to start. Open the runtime log for details."), reason: "runtime_ready_timeout")
                }
                guard process.isRunning else {
                    if process.terminationStatus == 75 {
                        throw InstalledError.message(DesktopLanguage.text("hi harness 数据仍被另一个运行中的实例占用，请先退出该实例再重试。账号和历史数据已保留。", "Another hi harness instance is using this data. Quit it and try again. Your accounts and history are still saved."), reason: "runtime_storage_busy")
                    }
                    throw InstalledError.message(DesktopLanguage.text("Runtime Service 启动失败，请打开运行日志查看原因。", "The runtime service could not start. Open the runtime log for details."), reason: "runtime_startup_process_exited")
                }
                let file = directory.appendingPathComponent("desktop-ready.json")
                if FileManager.default.fileExists(atPath: file.path) {
                    let ready = try JSONDecoder().decode(RuntimeReady.self, from: Data(contentsOf: file))
                    if ready.nonce == nonce, let state, ready.workerPid == state.workerPid {
                        try CollectorApp.validate(ready.config)
                        port = URL(string: ready.config.url)?.port.map(String.init)
                        warnings = ready.warnings ?? []
                        launchNonce = nonce
                        self.ready = true
                        let identity = DesktopIdentity(config: ready.config, requiresLogin: true)
                        updateDiagnosticSession(url: ready.config.url, credential: try? identity.current())
                        return ready.config
                    }
                }
                try await Task.sleep(nanoseconds: 250_000_000)
            }
        } catch { try await stop(); throw error }
    }
    private func handleUnexpectedExit(_ exited: Process) async {
        guard child === exited, !stopping, ready else { return }
        if exited.terminationStatus == 80, let onStorageDesktopRestart {
            onStorageDesktopRestart()
            return
        }
        guard exited.terminationStatus == 79, let pending = pendingStoragePreparation,
              pending.nonce == launchNonce else {
            pendingStoragePreparation = nil
            onUnexpectedExit?()
            return
        }
        pendingStoragePreparation = nil
        let state = startupState(host: exited, nonce: pending.nonce)
        let preparationTimedOut = state == nil || state?.attemptId == pending.previousAttempt ||
            (state?.storageStartupOperationId == pending.operationId && state?.workerPid == nil)
        guard preparationTimedOut else { onUnexpectedExit?(); return }

        // Preparation timed out before a replacement worker was launched. Recover the
        // published layout only after the old host and its pending preparation have exited.
        onStorageStartupProgress?(nil, 0)
        let recoveryStopGeneration = stopGeneration + 1
        do {
            try await stop()
            guard stopGeneration == recoveryStopGeneration else { return }
            _ = try await start()
        } catch is CancellationError {
            return
        } catch {
            onUnexpectedExit?()
        }
    }
    private let commandQueue = DispatchQueue(label: "hh.runtime.commands", qos: .utility)
    /// 凭据只经原生私有管道交给采集进程，登出也按相同顺序撤销。
    func updateDiagnosticSession(url: String, credential: DesktopCredential?) {
        guard child?.isRunning == true, let handle = lifetimePipe?.fileHandleForWriting else { return }
        var session = ["url": url]
        if let credential {
            session["agentId"] = credential.agentId
            session["token"] = credential.token
        }
        guard let bytes = try? JSONEncoder().encode(session) else { return }
        let command = Data("hh.diagnostic-session ".utf8) + bytes + Data([10])
        commandQueue.async {
            if fcntl(handle.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 { try? handle.write(contentsOf: command) }
        }
    }
    func finishOnboarding() async throws {
        try await writeCommand(Data("{\"kind\":\"finish_onboarding\"}\n".utf8))
    }
    private var incidentPending = false
    private func writeCommand(_ data: Data) async throws {
        guard let handle = lifetimePipe?.fileHandleForWriting else { throw HarnessSetupError(code: "harness_unavailable") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            commandQueue.async {
                do { try handle.write(contentsOf: data); continuation.resume() }
                catch { continuation.resume(throwing: error) }
            }
        }
    }
    func reportIncident(_ incident: [String: Any]) {
        guard !incidentPending, child?.isRunning == true, let lifetimePipe, let bytes = try? JSONSerialization.data(withJSONObject: incident), bytes.count < 8192 else { return }
        var line = bytes; line.append(10)
        let data = line
        let handle = lifetimePipe.fileHandleForWriting
        incidentPending = true
        commandQueue.async { [weak self] in
            if fcntl(handle.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 { try? handle.write(contentsOf: data) }
            Task { @MainActor [weak self] in self?.incidentPending = false }
        }
    }
    func stop() async throws {
        stopGeneration += 1
        cancelLogin(); stopping = true; ready = false
        codexActivation?.cancel(); codexActivation = nil; launchNonce = nil
        pendingStoragePreparation = nil
        storageStartupObserver?.cancel(); storageStartupObserver = nil
        // Ask only the owned Node host to stop. Process.terminate() can also signal
        // its Codex descendants before Runtime has finished closing their sessions.
        let writer = lifetimePipe?.fileHandleForWriting
        let log = runtimeLog
        lifetimePipe = nil
        // Close after pending writes, while the child's shutdown deadline is running.
        let closePipe = Task {
            guard let writer else { return }
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                commandQueue.async { done.resume(with: Result { try writer.close() }) }
            }
        }
        if let process = child, process.isRunning {
            // The independent supervisor gives the Runtime 10 seconds to drain, then reaps its group.
            for _ in 0..<60 {
                if !process.isRunning { break }
                try await Task.sleep(nanoseconds: 250_000_000)
            }
            guard !process.isRunning else { throw InstalledError.message(DesktopLanguage.text("Runtime 仍在停止执行，请稍后再退出，避免重复派发操作。", "The runtime is still shutting down. Wait before quitting again to avoid dispatching the same operation twice."), reason: "runtime_stop_timeout") }
        }
        try await closePipe.value
        await log?.finish()
        if runtimeLog === log {
            runtimeLog = nil
            child = nil
        }
    }

}

extension HarnessSetupError {
    static func codexUpdate(_ output: String) -> Self {
        let codes = ["codex_release_changed", "codex_release_unavailable", "codex_update_configuration_changed",
                     "codex_download_failed", "codex_update_integrity", "codex_repair_required"]
        return Self(code: codes.first { output.contains("desktop_" + $0) } ?? "codex_update_failed")
    }
}
