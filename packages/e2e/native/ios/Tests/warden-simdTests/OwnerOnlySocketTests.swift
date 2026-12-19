import Darwin
import Foundation
import XCTest

@testable import WardenStream

/// The stream socket is owner-only from the moment `bind` creates its file, whatever the process umask.
final class OwnerOnlySocketTests: XCTestCase {
  private var path = ""
  private var savedMask: mode_t = 0

  override func setUp() {
    path = "/tmp/wos-\(UUID().uuidString.prefix(8)).sock"
    savedMask = umask(0o022)
  }

  override func tearDown() {
    umask(savedMask)
    unlink(path)
  }

  private func mode(_ path: String) -> mode_t? {
    var info = stat()
    guard stat(path, &info) == 0 else { return nil }
    return info.st_mode & 0o7777
  }

  private func currentMask() -> mode_t {
    let mask = umask(0o022)
    umask(mask)
    return mask
  }

  func testBindCreatesTheFileOwnerOnlyAndPutsTheUmaskBack() throws {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    XCTAssertGreaterThanOrEqual(fd, 0)
    defer { Darwin.close(fd) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { raw in raw.copyBytes(from: Array(path.utf8)) }
    let outcome = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        OwnerOnlySocket.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    XCTAssertEqual(outcome.result, 0, "errno \(outcome.error)")
    XCTAssertEqual(mode(path), 0o600, "no chmod after bind: the file is born 0600")
    XCTAssertEqual(currentMask(), 0o022)
  }

  func testAFailedBindReportsItsErrnoAndPutsTheUmaskBack() {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    defer { Darwin.close(fd) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let missing = "/tmp/wos-missing-\(UUID().uuidString.prefix(8))/s.sock"
    withUnsafeMutableBytes(of: &address.sun_path) { raw in raw.copyBytes(from: Array(missing.utf8)) }
    let outcome = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        OwnerOnlySocket.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    XCTAssertEqual(outcome.result, -1)
    XCTAssertEqual(outcome.error, ENOENT)
    XCTAssertEqual(currentMask(), 0o022)
  }

  func testTheStreamSocketIsOwnerOnlyUnderAPermissiveUmask() throws {
    let socket = try AUSocket(path: path, onNeedKeyframe: {})
    defer { socket.close() }
    XCTAssertEqual(mode(path), 0o600)
    XCTAssertEqual(currentMask(), 0o022)
  }
}
