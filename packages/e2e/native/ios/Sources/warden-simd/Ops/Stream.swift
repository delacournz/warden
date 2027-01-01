import Foundation

enum StreamOps {
  static let ops: [String: Dispatcher<Session>.OpHandler] = [
    "stream.start": { session, params in
      try await session.streams.start(session: session, request: StreamStartRequest(params))
    },
    "stream.keyframe": { session, _ in
      try session.streams.keyframe()
    },
    "stream.stats": { session, _ in
      try session.streams.stats()
    },
    "stream.stop": { session, _ in
      .object(["stopped": .bool(session.streams.stop())])
    },
  ]
}

/// `stream.start{fps?, bitrate?, maxEdge?, keepaliveMs?, path?}`: H.264 of the main display onto a unix socket.
/// `fps` 1–60 (default 60) caps the rate, frames only follow renders; `bitrate` bits/s 100 000–20 000 000 (default
/// 4 000 000); `maxEdge` caps the long side in pixels (default 1280; 0 = device pixels); `keepaliveMs` 100–10 000
/// (default 1000) repeats a still screen; `path` is the socket (default under the helper's temp dir).
struct StreamStartRequest: Equatable, Sendable {
  struct Size: Equatable, Sendable {
    var width: Int
    var height: Int
  }

  var fps: Int
  var bitrate: Int
  var maxEdge: Int
  var keepaliveMs: Int
  var path: String?

  init(fps: Int, bitrate: Int, maxEdge: Int, keepaliveMs: Int, path: String?) {
    self.fps = fps
    self.bitrate = bitrate
    self.maxEdge = maxEdge
    self.keepaliveMs = keepaliveMs
    self.path = path
  }

  init(_ params: JSON) throws {
    func int(_ key: String, default value: Int, in range: ClosedRange<Int>, or extra: Int? = nil) throws -> Int {
      guard let raw = params[key], raw != .null else { return value }
      guard let number = raw.intValue, range.contains(number) || number == extra else {
        let zero = extra.map { " (or \($0))" } ?? ""
        throw WireError(.badRequest, "\"\(key)\" must be an integer in \(range.lowerBound)...\(range.upperBound)\(zero)")
      }
      return number
    }
    fps = try int("fps", default: 60, in: 1...60)
    bitrate = try int("bitrate", default: 4_000_000, in: 100_000...20_000_000)
    maxEdge = try int("maxEdge", default: 1280, in: 160...8192, or: 0)
    keepaliveMs = try int("keepaliveMs", default: 1000, in: 100...10_000)
    if let raw = params["path"], raw != .null {
      guard let value = raw.stringValue, !value.isEmpty else {
        throw WireError(.badRequest, "\"path\" must be a non-empty string")
      }
      path = value
    } else {
      path = nil
    }
  }

  /// The encode size for a `width`×`height` display: the long side capped at `maxEdge` (0 = no cap), aspect kept,
  /// both sides even (4:2:0).
  static func encodeSize(width: Int, height: Int, maxEdge: Int) -> Size {
    let long = max(width, height)
    let scale = maxEdge > 0 && long > maxEdge ? Double(maxEdge) / Double(long) : 1
    func even(_ value: Int) -> Int { max(2, Int((Double(value) * scale).rounded(.down)) & ~1) }
    return Size(width: even(width), height: even(height))
  }
}

/// One running value where only the latest `start` wins. Every `start` and `stop` takes a new generation: a start
/// whose open finishes after a later start or a stop stops what it opened and throws, so overlapping starts never
/// leave an encoder orphaned and a stop sent mid-start keeps that stream from coming up. Opens run one at a time (a
/// loser's stop unlinks the shared default socket path, so it must finish before the next open binds it), and a
/// start superseded while it waited never opens.
final class StreamSlot<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value?
  private var generation = 0
  private var starting = 0
  /// ends when the latest start is done with its open (kept, stopped or failed)
  private var openTail: Task<Void, Never>?
  private let stopValue: (Value) -> Void

  init(stop: @escaping (Value) -> Void) {
    stopValue = stop
  }

  var current: Value? { lock.withLock { value } }

  /// Starts that took a generation and are not done with their open yet (tests order racing starts on it).
  var startsInFlight: Int { lock.withLock { starting } }

  func start(_ open: () async throws -> Value) async throws -> Value {
    let (turns, myTurn) = AsyncStream<Void>.makeStream()
    let turnOver = Task { for await _ in turns {} }
    defer { myTurn.finish() }
    let (mine, previous, before) = lock.withLock { () -> (Int, Value?, Task<Void, Never>?) in
      generation += 1
      starting += 1
      defer {
        value = nil
        openTail = turnOver
      }
      return (generation, value, openTail)
    }
    if let previous { stopValue(previous) }
    // One open at a time: the start before this one has stopped what it opened (and unlinked its socket) first.
    await before?.value
    if lock.withLock({ generation != mine }) {
      lock.withLock { starting -= 1 }
      throw Self.superseded
    }
    let opened: Value
    do {
      opened = try await open()
    } catch {
      lock.withLock { starting -= 1 }
      throw error
    }
    let kept = lock.withLock { () -> Bool in
      starting -= 1
      guard generation == mine else { return false }
      value = opened
      return true
    }
    guard kept else {
      stopValue(opened)
      throw Self.superseded
    }
    return opened
  }

  private static var superseded: WireError {
    WireError(.badRequest, "stream.start was superseded by a later stream.start or stream.stop")
  }

  /// True when a value was running or a start was in flight (that start then stops what it opens).
  func stop() -> Bool {
    let (previous, wasStarting) = lock.withLock { () -> (Value?, Bool) in
      generation += 1
      defer { value = nil }
      return (value, starting > 0)
    }
    if let previous { stopValue(previous) }
    return previous != nil || wasStarting
  }
}

/// One `StreamSlot` per client connection (`ServedConnection.id`): every call acts on the calling client's own value, so
/// one client starting or stopping never touches another's.
final class ClientStreams<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var slots: [String: StreamSlot<Value>] = [:]
  private let stopValue: (Value) -> Void

  init(stop: @escaping (Value) -> Void) {
    stopValue = stop
  }

  var current: Value? { lock.withLock { slots[ServedConnection.id] }?.current }

  func start(_ open: () async throws -> Value) async throws -> Value {
    let slot = lock.withLock { () -> StreamSlot<Value> in
      if let own = slots[ServedConnection.id] { return own }
      let made = StreamSlot<Value>(stop: stopValue)
      slots[ServedConnection.id] = made
      return made
    }
    return try await slot.start(open)
  }

  /// True when the caller's value was running or starting.
  func stop() -> Bool {
    lock.withLock { slots[ServedConnection.id] }?.stop() ?? false
  }

  /// `connection` is gone: end what it had, also a start still in flight.
  func disconnected(_ connection: String) {
    _ = lock.withLock { slots.removeValue(forKey: connection) }?.stop()
  }

  func stopAll() {
    let all = lock.withLock {
      defer { slots = [:] }
      return Array(slots.values)
    }
    for slot in all { _ = slot.stop() }
  }
}

/// The display's streams, one per client: each viewer has its own encoder and socket, so one that falls behind never
/// slows or resets another's picture. A new `stream.start` from the same client replaces its running one
/// (`StreamSlot`); a client that disconnects ends its own.
final class StreamHolder: @unchecked Sendable {
  private let slot = ClientStreams<StreamSession>(stop: { $0.stop() })

  func start(session: Session, request: StreamStartRequest) async throws -> JSON {
    let defaultPath = (NSTemporaryDirectory() as NSString).appendingPathComponent(
      "wsimd-\(session.udid.prefix(8))-\(ServedConnection.id).sock")
    guard let display = session.display else {
      throw WireError(.unsupported, "this helper's device backend has no display stream")
    }
    let stream = try await slot.start {
      try await StreamSession.start(display: display, request: request, defaultPath: defaultPath)
    }
    let size = stream.size
    return .object([
      "path": .string(stream.socket.path), "width": .int(size.width), "height": .int(size.height),
      "fps": .int(request.fps), "bitrate": .int(request.bitrate),
      "framing": .string("u32 length, u8 flags (1 key, 2 config), u64 pts_us, Annex-B; big-endian"),
    ])
  }

  func keyframe() throws -> JSON {
    guard let stream = slot.current else { throw WireError(.badRequest, "no stream is running") }
    stream.forceKeyframe()
    return .object([:])
  }

  func stats() throws -> JSON {
    guard let stream = slot.current else { throw WireError(.badRequest, "no stream is running") }
    return stream.stats
  }

  /// True when the caller's stream was running or starting.
  func stop() -> Bool {
    slot.stop()
  }

  func disconnected(_ connection: String) {
    slot.disconnected(connection)
  }

  /// The helper is closing.
  func stopAll() {
    slot.stopAll()
  }
}
