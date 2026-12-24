import Foundation
import Compression
import CryptoKit
import Capacitor

// The library download, moved off the WebView and onto the system's background transfer service.
//
// Why this exists: the offline layer downloads dg.db.gz (216 MB) with fetch() inside a Web Worker,
// and iOS suspends a WebView's JavaScript the moment the app leaves the foreground — so a reader who
// switches apps or locks the screen stops the transfer mid-way. Android answers that with a
// foreground service (DgDownloadService); iOS's answer is a background URLSession, which the system
// keeps running, and relaunches the app for when it finishes.
//
//   start({url, sha256}) -> {path} once dg.db is unpacked in the App Group container (DgSharedLibrary);
//                    "progress" events {loaded, total} while the archive downloads, "unpack"
//                    events {loaded, total} while it is being unpacked. sha256 (db-manifest.json's, of
//                    the unpacked database) is checked before the file replaces the library, as on Android.
//   existing()    -> {path} or {path: null} if no library is on disk
//   start({base, files}) -> {path} once every file is in DgLibrary.packsDirectory(): packs (owner 2026-11-07), files =
//                    JSON [{path, bytes, sha256}] relative to base (dg-node db-worker.js 'packs-plan'; sha256 is the
//                    archive's). All go to the background session at once, so the system carries them on while the app is
//                    away; each .db.gz is checked, unpacked into <id>.<build>.db and deleted. "progress" {loaded, total}
//                    over all of them.
//   cancel()      -> stops the transfer; the partial file is discarded and a waiting start() is refused
//                    (the caller can start again)
//   voice({id, files}) -> {path} once an offline voice's files are in voicesDirectory (dg-node read/js/voice-offline.js); files =
//                    JSON [{path, bytes, sha256, urls}], the urls tried in order. The same background session, all tasks handed
//                    over at once: that is the queue the library and the voices share, the system works through it with the app
//                    away. "voice" events {id, loaded, total}. The page tells by this method that the app can do it.
//   voiceClear({keep}) -> ends every voice whose files are not all in `keep` (JSON names) and deletes the other files
//
// The archive is unpacked here and deleted at once: the worker reads dg.db in place through
// /dg-sql (DgSharedLibrary.swift), so the file is the library — there is no import into OPFS and
// no second copy. An archive left by an earlier build in Application Support is unpacked too, so
// nobody downloads 216 MB again for the move.
//
// Deliberately no file size in any answer: FileManager's size/metadata reads are Apple's
// required-reason FileTimestamp APIs, and a plugin that does not use them needs no privacy manifest
// of its own. The byte counts the page shows come from the transfer's progress events.
//
// ponytail: one download at a time; a break of the network is gone on from inside one start() only (retryPack, a voice's
// .resume), no notification and no Live Activity — progress is forwarded to the page, which already has a progress card
// and now also gets DgProgress's idle timer.
@objc(DgDownloadPlugin)
public class DgDownloadPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDownloadDelegate, URLSessionTaskDelegate {
    public let identifier = "DgDownloadPlugin"
    public let jsName = "DgDownload"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "existing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voice", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voiceClear", returnType: CAPPluginReturnPromise)
    ]

    static let sessionIdentifier = "gift.dhamma.mobile.library"
    // Set by AppDelegate when the system wakes the app to hand over a finished background transfer.
    static var backgroundCompletionHandler: (() -> Void)?

    private var session: URLSession!
    private var task: URLSessionDownloadTask?
    private var waiting: [CAPPluginCall] = []
    private var unpackError: Error?

    override public func load() {
        #if targetEnvironment(simulator)
        // The simulator's background transfer service often never starts a task (no request reached the server in two
        // runs of the packs self-test, 2026-11-07): an ordinary session there; devices keep the background one.
        let config = URLSessionConfiguration.default
        #else
        let config = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        // Not discretionary: a discretionary transfer waits for a good moment (charging, Wi-Fi) and
        // the reader is standing there watching a progress card.
        config.isDiscretionary = false
        // Relaunch the app when the transfer finishes, so the unpacking can run.
        config.sessionSendsLaunchEvents = true
        #endif
        // a transfer that is not finished in 6 hours fails instead of waiting the default 7 days
        config.timeoutIntervalForResource = 6 * 3600
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    @objc func existing(_ call: CAPPluginCall) {
        do {
            try unpackIfNeeded()
            call.resolve(["path": DgLibrary.singlePresent ? DgLibrary.dbURL.path : NSNull()])
        } catch {
            call.reject("could not unpack the downloaded archive: \(error.localizedDescription)")
        }
    }

    // The sha256 the unpacked database must have, kept across launches: the transfer may end while the app is not running,
    // and existing() unpacks the archive at the next launch. A file beside the archive, not UserDefaults: UserDefaults is
    // one of Apple's required-reason APIs, and this app declares none (build-app.yml's check).
    private static var expectedShaURL: URL { DgLibrary.archiveURL.appendingPathExtension("sha256") }

    @objc func start(_ call: CAPPluginCall) {
        if let files = call.getString("files"), let base = call.getString("base") {
            startPacks(call, base: base, files: files)
            return
        }
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("no url")
            return
        }
        try? (call.getString("sha256") ?? "").write(to: Self.expectedShaURL, atomically: true, encoding: .utf8)
        // A second start while one is running joins the running transfer instead of racing it: the
        // page can be reloaded (or the app relaunched) mid-download. After a relaunch the plugin is new
        // (task == nil) while the system's background session may still be carrying the previous run's
        // transfer: that one is joined too, never a second 216 MB download beside it.
        if task != nil {
            waiting.append(call)
            return
        }
        session.getAllTasks { tasks in
            DispatchQueue.main.async {
                if self.task != nil {
                    self.waiting.append(call)
                    return
                }
                self.waiting = [call]
                self.unpackError = nil
                if let running = tasks.compactMap({ $0 as? URLSessionDownloadTask })
                    .first(where: { ($0.state == .running || $0.state == .suspended) && !Self.isVoice($0) }) {
                    self.task = running
                    running.resume()
                    return
                }
                let newTask = self.session.downloadTask(with: url)
                self.task = newTask
                newTask.resume()
            }
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let calls = self.waiting + self.packWaiting
            self.waiting = []
            self.packWaiting = []
            self.packTasks = [:]
            self.packError = nil
            try? FileManager.default.removeItem(at: Self.packPlanURL)
            self.task = nil
            // Every transfer of the session, also one a previous run of the app started.
            self.session.getAllTasks { tasks in tasks.filter { !Self.isVoice($0) }.forEach { $0.cancel() } }
            calls.forEach { $0.reject("cancelled") }
            call.resolve()
        }
    }

    private func finish(error: Error?) {
        let calls = waiting
        waiting = []
        task = nil
        if let error = error ?? unpackError {
            calls.forEach { $0.reject("download failed: \(error.localizedDescription)") }
            return
        }
        guard DgLibrary.singlePresent else {
            calls.forEach { $0.reject("download failed: no library on disk afterwards") }
            return
        }
        calls.forEach { $0.resolve(["path": DgLibrary.dbURL.path]) }
    }

    // MARK: - Packs

    // One entry per file of the running set, by its URL; kept in a file beside the packs too, because the system may finish
    // the transfers while the app is not running and relaunch it with only the URLs.
    struct PackFile: Codable { let url: String; let name: String; let sha256: String; let bytes: Int64 }
    private var packTasks: [Int: PackFile] = [:]     // main thread: running task id -> its file
    private var packWritten: [Int: Int64] = [:]      // main thread: bytes so far, per task
    private var packTries: [String: Int] = [:]       // main thread: breaks of the network in this set, by url
    private var packTotal: Int64 = 0
    private var packWaiting: [CAPPluginCall] = []
    private var packError: Error?
    private var justInstalled: Set<String> = []      // installQueue: packs checked and put in place since the last start asked
    private var preparing = false                    // main thread: startPacks is still finding out what to download
    private var installing = 0                       // main thread: packs being checked and unpacked
    private static let installQueue = DispatchQueue(label: "gift.dhamma.mobile.packs.install")
    private static var packPlanURL: URL { DgLibrary.packsDirectory().appendingPathComponent("pending.json") }

    private static func savedPlan() -> [PackFile] {
        guard let data = try? Data(contentsOf: packPlanURL) else { return [] }
        return (try? JSONDecoder().decode([PackFile].self, from: data)) ?? []
    }

    private func startPacks(_ call: CAPPluginCall, base: String, files: String) {
        guard let data = files.data(using: .utf8),
              let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else {
            call.reject("bad file list")
            return
        }
        let root = base.hasSuffix("/") ? base : base + "/"
        var plan: [PackFile] = []
        for f in list {
            guard let path = f["path"] as? String, let url = URL(string: path, relativeTo: URL(string: root)) else { continue }
            // root-ms.<build>.db.gz -> root-ms.<build>.db; the manifest keeps its name
            let file = (path as NSString).lastPathComponent
            let name = file.hasSuffix(".gz") ? String(file.dropLast(3)) : file
            guard DgLibrary.safeName(name) else { continue }
            plan.append(PackFile(url: url.absoluteString, name: name, sha256: f["sha256"] as? String ?? "",
                                 bytes: (f["bytes"] as? NSNumber)?.int64Value ?? 0))
        }
        let asked = plan
        DispatchQueue.main.async {
            // A second start while a set is running - or still being set up: packTasks fills only in getAllTasks' callback
            // below - joins it (a reload, a relaunch, two presses: the page's own call and the consent sheet's Download
            // two seconds apart overwrote the first call, which then waited forever - simulator, 2026-11-07).
            if !self.packTasks.isEmpty || !self.packWaiting.isEmpty {
                self.packWaiting.append(call)
                return
            }
            self.packWaiting = [call]
            self.preparing = true
            // Packs that finished while the app was not running are being unpacked right now (seconds): waited for, and what is in
            // place then is not downloaded a second time - the page asked before they were. Only those, and only once: any other
            // file already there is asked for because the page could not use it.
            Self.installQueue.async {
              let dir = DgLibrary.packsDirectory()
              let set = asked.filter { !self.justInstalled.contains($0.name) || !FileManager.default.fileExists(atPath: dir.appendingPathComponent($0.name).path) }
              self.justInstalled = []
              self.session.getAllTasks { tasks in
                DispatchQueue.main.async {
                    guard self.packWaiting.first === call else { return }   // cancelled meanwhile, or cancelled and started again
                    self.preparing = false
                    self.packError = nil
                    self.packWritten = [:]
                    self.packTries = [:]
                    self.packTotal = set.reduce(0) { $0 + $1.bytes }
                    try? JSONEncoder().encode(set).write(to: Self.packPlanURL, options: .atomic)
                    let running = tasks.compactMap { $0 as? URLSessionDownloadTask }
                        .filter { ($0.state == .running || $0.state == .suspended) && !Self.isVoice($0) }
                    // a transfer an earlier run left that this set does not need (another build, the single library)
                    for t in running where !set.contains(where: { $0.url == t.originalRequest?.url?.absoluteString }) { t.cancel() }
                    for entry in set {
                        if let t = running.first(where: { $0.originalRequest?.url?.absoluteString == entry.url }) {
                            self.packTasks[t.taskIdentifier] = entry
                            t.resume()
                        } else if let url = URL(string: entry.url) {
                            let t = self.session.downloadTask(with: url)
                            self.packTasks[t.taskIdentifier] = entry
                            t.resume()
                        }
                    }
                    if self.packTasks.isEmpty { self.settlePacks() } else { self.watch() }
                }
              }
            }
        }
    }

    // No byte in 90 s: the transfer is not going to start (a stuck background service, no network). Better a clear
    // failure the page can retry than a progress card that waits forever.
    private var watchdog: DispatchWorkItem?
    private func watch() {
        watchdog?.cancel()
        let before = packWritten.values.reduce(0, +)
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, !self.packTasks.isEmpty else { return }
            if self.packWritten.values.reduce(0, +) > before { self.watch(); return }
            self.packError = self.packError ?? DgSqlError("no data arrived in 90 s")
            let ids = Set(self.packTasks.keys)
            self.session.getAllTasks { tasks in tasks.filter { ids.contains($0.taskIdentifier) }.forEach { $0.cancel() } }
        }
        watchdog = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 90, execute: item)
    }

    // main thread. One break of the network threw the whole library away (the simulator run of 2026-12-24: 3 of 171 MB, "The
    // network connection was lost", and nothing more in 30 minutes). The file goes on from where it stopped, or from its
    // beginning when the system left no word of that; its checksum tells whether the halves are one file. A few times in a
    // row, later each time: the system does the waiting (earliestBeginDate), so it holds with the app away too.
    private static let packRetries = 5
    private func retryPack(_ entry: PackFile, after id: Int, _ error: Error, _ half: Data?) -> Bool {
        let e = error as NSError, tried = packTries[entry.url] ?? 0
        let network = [NSURLErrorTimedOut, NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost,
                       NSURLErrorDNSLookupFailed, NSURLErrorNotConnectedToInternet, NSURLErrorSecureConnectionFailed]
        guard e.domain == NSURLErrorDomain, network.contains(e.code), tried < Self.packRetries, let url = URL(string: entry.url) else { return false }
        packTries[entry.url] = tried + 1
        let resumable = entry.sha256.isEmpty ? nil : half
        let t = resumable.map { session.downloadTask(withResumeData: $0) } ?? session.downloadTask(with: url)
        t.earliestBeginDate = Date().addingTimeInterval(Double(tried) * 5 + 1)
        packTasks[t.taskIdentifier] = entry
        packWritten[t.taskIdentifier] = resumable == nil ? 0 : packWritten[id] ?? 0
        packWritten[id] = nil
        t.resume()
        watch()   // counts from here: a file started over has fewer bytes than before
        return true
    }

    private func packEntry(for task: URLSessionTask) -> PackFile? {
        guard let url = task.originalRequest?.url?.absoluteString else { return nil }
        return Self.savedPlan().first(where: { $0.url == url })
    }

    // Called on the session's queue from didFinishDownloadingTo: the temporary file is gone once that returns.
    private func installPack(_ entry: PackFile, from location: URL) throws {
        let fm = FileManager.default
        let dir = DgLibrary.packsDirectory()
        if !entry.sha256.isEmpty {
            let actual = try Self.sha256(of: location)
            if actual.lowercased() != entry.sha256.lowercased() { throw DgSqlError("the downloaded pack \(entry.name) is damaged (checksum)") }
        }
        if !entry.name.hasSuffix(".db") {   // the manifest
            let target = dir.appendingPathComponent(entry.name)
            try? fm.removeItem(at: target)
            try fm.moveItem(at: location, to: target)
            return
        }
        let tmp = dir.appendingPathComponent(entry.name + ".tmp")
        try? fm.removeItem(at: tmp)
        do { try Self.gunzip(location, to: tmp, progress: { _ in }, output: { _ in }) } catch {
            try? fm.removeItem(at: tmp)   // up to 290 MB that nothing else would take away from a full disk
            throw error
        }
        let target = dir.appendingPathComponent(entry.name)
        try? fm.removeItem(at: target)
        try fm.moveItem(at: tmp, to: target)
        justInstalled.insert(entry.name)
    }

    private static func sha256(of url: URL) throws -> String {
        let input = try FileHandle(forReadingFrom: url)
        defer { try? input.close() }
        var hasher = SHA256()
        while true {
            let chunk = input.readData(ofLength: 1 << 20)
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // main thread. Only a set somebody waits for is finished: packs that arrived while the app was not running are installed at its
    // launch, before the page has asked, and finishing there removed the plan the rest of them are recognised by.
    private func settlePacks() {
        if packTasks.isEmpty && installing == 0 && !preparing && !packWaiting.isEmpty { finishPacks() }
    }

    // main thread
    private func finishPacks() {
        Self.installQueue.async { self.justInstalled = [] }   // told to the page now: asked for again, they are downloaded again
        watchdog?.cancel()
        watchdog = nil
        let calls = packWaiting
        packWaiting = []
        packTasks = [:]
        try? FileManager.default.removeItem(at: Self.packPlanURL)
        if let error = packError {
            packError = nil
            calls.forEach { $0.reject("download failed: \(error.localizedDescription)") }
            return
        }
        calls.forEach { $0.resolve(["path": DgLibrary.packsDirectory().path]) }
    }

    // MARK: - Offline voices

    // A task carries its file as its description, which the system keeps with it: after a relaunch that is all there is to go by.
    struct VoiceFile: Codable { let path: String; let bytes: Int64; let sha256: String; let urls: [String] }
    private static let voiceMark = "dg-voice "
    // Main thread, all of these
    private var voices: [String: [VoiceFile]] = [:]          // id -> its files, until they are all here
    private var voiceWaiting: [String: [CAPPluginCall]] = [:]
    private var voiceTasks: [Int: VoiceFile] = [:]
    private var voiceWritten: [String: Int64] = [:]          // by path, as the three below
    private var voiceErrors: [String: Error] = [:]
    private var voiceInstalling: Set<String> = []
    private var voiceDropped: Set<String> = []               // cancelled: one that arrives all the same is deleted

    // The app's own directory, not the library's: nothing in it is ever listed as a pack or read by the share extension.
    private static func voicesDirectory() -> URL {
        var dir = DgLibrary.legacyDirectory().deletingLastPathComponent().appendingPathComponent("dg-voices", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? dir.setResourceValues(values)
        }
        return dir
    }
    private static func voiceHere(_ path: String) -> Bool {
        return FileManager.default.fileExists(atPath: voicesDirectory().appendingPathComponent(path).path)
    }
    private static func isVoice(_ task: URLSessionTask) -> Bool { return task.taskDescription?.hasPrefix(voiceMark) == true }
    private static func voiceFile(of task: URLSessionTask) -> VoiceFile? {
        guard isVoice(task), let data = task.taskDescription?.dropFirst(voiceMark.count).data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(VoiceFile.self, from: data)
    }

    @objc func voice(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let data = call.getString("files")?.data(using: .utf8),
              let files = try? JSONDecoder().decode([VoiceFile].self, from: data), !files.isEmpty,
              files.allSatisfy({ DgLibrary.safeName($0.path) }) else {
            call.reject("bad file list")
            return
        }
        DispatchQueue.main.async {
            self.voiceWaiting[id, default: []].append(call)
            self.voices[id] = files
            for file in files {
                self.voiceErrors[file.path] = nil
                self.voiceDropped.remove(file.path)
            }
            // (after what voiceClear is still deleting)
            Self.installQueue.async { self.session.getAllTasks { tasks in
                DispatchQueue.main.async {
                    guard self.voices[id] != nil else { return }   // cancelled meanwhile
                    for file in files {
                        if Self.voiceHere(file.path) { self.voiceWritten[file.path] = file.bytes; continue }
                        // on its way for another voice, or since before a reload or a relaunch: joined
                        if self.voiceInstalling.contains(file.path) || self.voiceTasks.values.contains(where: { $0.path == file.path }) { continue }
                        if let task = tasks.first(where: { ($0.state == .running || $0.state == .suspended) && Self.voiceFile(of: $0)?.path == file.path }) {
                            self.voiceTasks[task.taskIdentifier] = Self.voiceFile(of: task)
                            task.resume()
                        } else { self.fetchVoice(file) }
                    }
                    self.settleVoices()
                }
            } }
        }
    }

    // main thread. The first of the file's servers; from where a transfer stopped, if the system left word of it and the
    // checksum can tell whether the two halves are one file.
    private func fetchVoice(_ file: VoiceFile) {
        guard let url = file.urls.first.flatMap({ URL(string: $0) }), let description = try? JSONEncoder().encode(file) else {
            voiceErrors[file.path] = DgSqlError("no server for \(file.path)")
            return
        }
        let half = Self.voicesDirectory().appendingPathComponent(file.path + ".resume")
        let task: URLSessionDownloadTask
        if let data = try? Data(contentsOf: half) {
            task = session.downloadTask(withResumeData: data)
            try? FileManager.default.removeItem(at: half)
        } else {
            var request = URLRequest(url: url)
            request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")   // the size asked about is the file's own
            task = session.downloadTask(with: request)
        }
        task.taskDescription = Self.voiceMark + String(decoding: description, as: UTF8.self)
        voiceTasks[task.taskIdentifier] = file
        voiceWritten[file.path] = 0
        task.resume()
    }

    // main thread
    private func voiceFailed(_ file: VoiceFile, _ error: Error) {
        if voiceDropped.contains(file.path) { return }
        if file.urls.count > 1 {
            fetchVoice(VoiceFile(path: file.path, bytes: file.bytes, sha256: file.sha256, urls: Array(file.urls.dropFirst())))
        } else { voiceErrors[file.path] = error }
    }

    // main thread: the voices whose files are all here, or cannot be had
    private func settleVoices() {
        for (id, files) in voices {
            let error = files.compactMap { voiceErrors[$0.path] }.first
            if error == nil && !files.allSatisfy({ Self.voiceHere($0.path) }) { continue }
            voices[id] = nil
            let calls = voiceWaiting.removeValue(forKey: id) ?? []
            if let error = error { calls.forEach { $0.reject("download failed: \(Self.plain(error))") } }
            else { calls.forEach { $0.resolve(["path": Self.voicesDirectory().path]) } }
        }
    }

    // A full disk in words the page knows, whatever language the phone speaks
    private static func plain(_ error: Error) -> String {
        let e = error as NSError
        let full = (e.domain == NSPOSIXErrorDomain && e.code == 28) || (e.domain == NSCocoaErrorDomain && e.code == 640)
            || (e.domain == NSURLErrorDomain && (e.code == -3000 || e.code == -3003))
        if full { return "no space left on the device" }
        return (e.domain == NSURLErrorDomain ? "network: " : "") + error.localizedDescription
    }

    // The session's queue: the temporary file is gone once this returns
    private func voiceArrived(_ file: VoiceFile, _ task: URLSessionDownloadTask, _ location: URL) {
        let target = Self.voicesDirectory().appendingPathComponent(file.path)
        let held = target.appendingPathExtension("download")
        let id = task.taskIdentifier
        var refused: Error?
        do {
            if let http = task.response as? HTTPURLResponse, http.statusCode != 200 && http.statusCode != 206 {
                throw DgSqlError("HTTP \(http.statusCode) for \(file.path)")
            }
            try? FileManager.default.removeItem(at: held)
            try FileManager.default.moveItem(at: location, to: held)
        } catch { refused = error }
        DispatchQueue.main.async {
            self.voiceTasks[id] = nil
            if let error = refused { self.voiceFailed(file, error); self.settleVoices(); return }
            self.voiceInstalling.insert(file.path)
            Self.installQueue.async {
                var failure: Error?
                do {
                    if !file.sha256.isEmpty {
                        if try Self.sha256(of: held).lowercased() != file.sha256.lowercased() { throw DgSqlError("\(file.path) is damaged (checksum)") }
                    } else {
                        let handle = try FileHandle(forReadingFrom: held)
                        defer { try? handle.close() }
                        if handle.seekToEndOfFile() != UInt64(file.bytes) { throw DgSqlError("the connection ended before the end of \(file.path)") }
                    }
                    try? FileManager.default.removeItem(at: target)
                    try FileManager.default.moveItem(at: held, to: target)
                } catch { failure = error }
                try? FileManager.default.removeItem(at: held)
                DispatchQueue.main.async {
                    self.voiceInstalling.remove(file.path)
                    if self.voiceDropped.contains(file.path) { try? FileManager.default.removeItem(at: target) }
                    else if let failure = failure { self.voiceFailed(file, failure) }
                    else { self.voiceWritten[file.path] = file.bytes }
                    self.settleVoices()
                }
            }
        }
    }

    @objc func voiceClear(_ call: CAPPluginCall) {
        let names = (call.getString("keep") ?? "[]").data(using: .utf8).flatMap { try? JSONDecoder().decode([String].self, from: $0) }
        let keep = Set(names ?? [])
        DispatchQueue.main.async {
            for (id, files) in self.voices where !files.allSatisfy({ keep.contains($0.path) }) {
                self.voices[id] = nil
                self.voiceDropped.formUnion(files.map { $0.path }.filter { !keep.contains($0) })
                (self.voiceWaiting.removeValue(forKey: id) ?? []).forEach { $0.reject("cancelled") }
            }
            self.voiceTasks = self.voiceTasks.filter { keep.contains($0.value.path) }
            self.session.getAllTasks { tasks in
                // (asked for again since: not in voiceDropped any more)
                DispatchQueue.main.async {
                    let mine = Set(self.voiceTasks.keys)
                    for task in tasks {
                        if let file = Self.voiceFile(of: task), !keep.contains(file.path), !mine.contains(task.taskIdentifier) { task.cancel() }
                    }
                }
            }
            Self.installQueue.async {
                let dir = Self.voicesDirectory()
                for name in (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [] {
                    var file = name
                    for tail in [".download", ".resume"] where file.hasSuffix(tail) { file = String(file.dropLast(tail.count)) }
                    if !keep.contains(file) { try? FileManager.default.removeItem(at: dir.appendingPathComponent(name)) }
                }
            }
            call.resolve()
        }
    }

    // MARK: - Unpacking

    // An archive in the library directory, or one an earlier build left in Application Support,
    // becomes dg.db; the archive is deleted once the file is complete. Nothing to do when dg.db is
    // already there and no newer archive waits beside it.
    private func unpackIfNeeded() throws {
        let fm = FileManager.default
        let target = DgLibrary.archiveURL
        let legacy = DgLibrary.legacyDirectory().appendingPathComponent(DgLibrary.archiveName)
        if !fm.fileExists(atPath: target.path), legacy != target, fm.fileExists(atPath: legacy.path) {
            try fm.moveItem(at: legacy, to: target)
            try? fm.removeItem(at: DgLibrary.legacyDirectory())
        }
        guard fm.fileExists(atPath: target.path) else { return }
        try unpack(archive: target, expectedBytes: 0)
    }

    private func unpack(archive: URL, expectedBytes: Int64) throws {
        let fm = FileManager.default
        let tmp = DgLibrary.dbURL.appendingPathExtension("tmp")
        try? fm.removeItem(at: tmp)
        var hasher = SHA256()
        try Self.gunzip(archive, to: tmp, progress: { loaded in
            self.notifyListeners("unpack", data: ["loaded": loaded, "total": expectedBytes])
        }, output: { hasher.update(data: $0) })
        // The manifest's checksum, before anything replaces the working library (an archive an older build left has none).
        let expected = ((try? String(contentsOf: Self.expectedShaURL, encoding: .utf8)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !expected.isEmpty {
            let actual = hasher.finalize().map { String(format: "%02x", $0) }.joined()
            if actual.lowercased() != expected.lowercased() {
                try? fm.removeItem(at: tmp)
                try? fm.removeItem(at: archive)
                try? fm.removeItem(at: Self.expectedShaURL)
                throw DgSqlError("the downloaded library is damaged (checksum)")
            }
        }
        // Replace, not remove-then-move: a reader (or the extension) holding the old file keeps
        // reading it, and there is never a moment without a library.
        if fm.fileExists(atPath: DgLibrary.dbURL.path) {
            _ = try fm.replaceItemAt(DgLibrary.dbURL, withItemAt: tmp)
        } else {
            try fm.moveItem(at: tmp, to: DgLibrary.dbURL)
        }
        try? fm.removeItem(at: archive)
        try? fm.removeItem(at: Self.expectedShaURL)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutable = DgLibrary.dbURL
        try? mutable.setResourceValues(values)
    }

    // gzip = a 10-byte header (+ optional fields), a raw deflate stream, an 8-byte trailer. The
    // Compression framework decodes raw deflate (COMPRESSION_ZLIB); the header is skipped here
    // and the trailer is never reached — the stream ends at the deflate end marker.
    private static func gunzip(_ source: URL, to destination: URL, progress: (Int64) -> Void, output emit: (Data) -> Void) throws {
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        let header = input.readData(ofLength: 10)
        guard header.count == 10, header[0] == 0x1f, header[1] == 0x8b, header[2] == 8 else {
            throw DgSqlError("not a gzip archive")
        }
        let flags = header[3]
        if flags & 0x04 != 0 {
            let extra = input.readData(ofLength: 2)
            guard extra.count == 2 else { throw DgSqlError("truncated gzip header") }
            _ = input.readData(ofLength: Int(extra[0]) | Int(extra[1]) << 8)
        }
        for bit in [UInt8(0x08), UInt8(0x10)] where flags & bit != 0 {
            while let byte = input.readData(ofLength: 1).first, byte != 0 {}
        }
        if flags & 0x02 != 0 { _ = input.readData(ofLength: 2) }

        guard FileManager.default.createFile(atPath: destination.path, contents: nil) else {
            throw DgSqlError("cannot create \(destination.lastPathComponent)")
        }
        let output = try FileHandle(forWritingTo: destination)
        defer { try? output.close() }

        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) != COMPRESSION_STATUS_ERROR else {
            throw DgSqlError("cannot start the decoder")
        }
        defer { compression_stream_destroy(stream) }

        let bufferSize = 1 << 20
        let out = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
        defer { out.deallocate() }
        var chunk = [UInt8]()
        var offset = 0
        var eof = false
        var consumed: Int64 = 10
        while true {
            if offset == chunk.count && !eof {
                chunk = [UInt8](input.readData(ofLength: bufferSize))
                offset = 0
                eof = chunk.isEmpty
            }
            let status: compression_status = chunk.withUnsafeBufferPointer { buffer in
                stream.pointee.src_ptr = (buffer.baseAddress ?? UnsafePointer(out)) + offset
                stream.pointee.src_size = chunk.count - offset
                stream.pointee.dst_ptr = out
                stream.pointee.dst_size = bufferSize
                let result = compression_stream_process(stream, eof ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0)
                let used = chunk.count - offset - stream.pointee.src_size
                offset += used
                consumed += Int64(used)
                return result
            }
            let produced = bufferSize - stream.pointee.dst_size
            if produced > 0 {
                let piece = Data(bytesNoCopy: out, count: produced, deallocator: .none)
                try output.write(contentsOf: piece)   // write(_:) raises an exception Swift cannot catch when the disk is full: the app died
                emit(piece)
            }
            progress(consumed)
            if status == COMPRESSION_STATUS_END { return }
            guard status == COMPRESSION_STATUS_OK else { throw DgSqlError("the archive is damaged") }
            if eof && produced == 0 && stream.pointee.src_size == 0 { throw DgSqlError("the archive ended early") }
        }
    }

    // MARK: - URLSessionDownloadDelegate

    public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                           didFinishDownloadingTo location: URL) {
        if let file = Self.voiceFile(of: downloadTask) { voiceArrived(file, downloadTask, location); return }
        // A pack: checked, unpacked and in place before this returns (the temporary file goes then).
        if let entry = packEntry(for: downloadTask) {
            // Only the move happens here (the temporary file goes when this returns): the checksum of ~110 MB and the
            // unpacking to ~290 MB run on their own queue, and the set is done when they are (finishPacks waits).
            let held = DgLibrary.packsDirectory().appendingPathComponent(entry.name + ".download")
            do {
                // 206: the system went on after a break of the network by itself (Range); the file is whole, and its checksum is checked.
                if let http = downloadTask.response as? HTTPURLResponse, http.statusCode != 200 && http.statusCode != 206 {
                    throw DgSqlError("HTTP \(http.statusCode) for \(entry.name)")
                }
                try? FileManager.default.removeItem(at: held)
                try FileManager.default.moveItem(at: location, to: held)
            } catch {
                DispatchQueue.main.async { self.packError = self.packError ?? error }
                return
            }
            DispatchQueue.main.async { self.installing += 1 }
            Self.installQueue.async {
                var failure: Error?
                do { try self.installPack(entry, from: held) } catch { failure = error }
                try? FileManager.default.removeItem(at: held)
                DispatchQueue.main.async {
                    if let failure = failure { self.packError = self.packError ?? failure }
                    self.installing -= 1
                    self.settlePacks()
                }
            }
            return
        }
        // A pack whose plan is gone (the download was cancelled as it finished): dropped. Unpacked below, it became dg.db, "the library".
        guard downloadTask.originalRequest?.url?.lastPathComponent == DgLibrary.archiveName else { return }
        // Called before didCompleteWithError, and the temporary file is deleted the moment this
        // returns — so the move happens here, synchronously; and so does the unpacking, which the
        // system's background time for a finished transfer covers. If it does not, the archive is
        // still on disk and existing() unpacks it at the next launch.
        let archive = DgLibrary.archiveURL
        do {
            if FileManager.default.fileExists(atPath: archive.path) {
                try FileManager.default.removeItem(at: archive)
            }
            try FileManager.default.moveItem(at: location, to: archive)
            try unpack(archive: archive, expectedBytes: downloadTask.countOfBytesReceived)
            notifyListeners("done", data: ["path": DgLibrary.dbURL.path])
        } catch {
            unpackError = error
            notifyListeners("failed", data: ["error": error.localizedDescription])
        }
    }

    public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                           didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                           totalBytesExpectedToWrite: Int64) {
        let id = downloadTask.taskIdentifier
        if let file = Self.voiceFile(of: downloadTask) {
            DispatchQueue.main.async {
                self.voiceWritten[file.path] = totalBytesWritten
                for (id, files) in self.voices where files.contains(where: { $0.path == file.path }) {
                    self.notifyListeners("voice", data: ["id": id, "loaded": files.reduce(0) { $0 + min(self.voiceWritten[$1.path] ?? 0, $1.bytes) },
                                                         "total": files.reduce(0) { $0 + $1.bytes }])
                }
            }
            return
        }
        DispatchQueue.main.async {
            if self.packTasks[id] != nil {
                // one bar over the whole set
                self.packWritten[id] = totalBytesWritten
                let loaded = self.packWritten.values.reduce(0, +)
                self.notifyListeners("progress", data: ["loaded": loaded, "total": max(self.packTotal, loaded)])
                return
            }
            self.notifyListeners("progress", data: [
                "loaded": totalBytesWritten,
                "total": totalBytesExpectedToWrite
            ])
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let file = Self.voiceFile(of: task) {
            guard let error = error else { return }   // whole: voiceArrived has it
            // Stopped half-way by the system or the network (a cancelled one leaves no such word): the next try goes on from there
            let half = (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data
            DispatchQueue.main.async {
                if let half = half, !file.sha256.isEmpty, !self.voiceDropped.contains(file.path) {
                    try? half.write(to: Self.voicesDirectory().appendingPathComponent(file.path + ".resume"))
                }
                // not one of this run's: the app was closed in the middle; the page asks for it again
                if self.voiceTasks.removeValue(forKey: task.taskIdentifier) != nil { self.voiceFailed(file, error) }
                self.settleVoices()
            }
            return
        }
        let half = (error as NSError?)?.userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        DispatchQueue.main.async {
            if let entry = self.packTasks.removeValue(forKey: task.taskIdentifier) {
                if let error = error {
                    if self.packError == nil && self.retryPack(entry, after: task.taskIdentifier, error, half) { return }
                    self.packError = self.packError ?? error
                }
                self.settlePacks()
                return
            }
            // A cancelled transfer reports here after the next one may have started: it must not settle that one.
            if let current = self.task, current.taskIdentifier != task.taskIdentifier { return }
            self.finish(error: error)
        }
    }

    // The system's own "you may go back to sleep" signal for a background session, and the reason
    // AppDelegate has to park the handler this plugin is given: iOS relaunches the app for a
    // finished transfer, hands it a completion handler, and expects it called or the app is killed.
    public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard let handler = Self.backgroundCompletionHandler else { return }
        Self.backgroundCompletionHandler = nil
        // After the packs that have just arrived are unpacked: "back to sleep" before that stopped the app in the middle of it.
        Self.installQueue.async { DispatchQueue.main.async { handler() } }
    }
}
