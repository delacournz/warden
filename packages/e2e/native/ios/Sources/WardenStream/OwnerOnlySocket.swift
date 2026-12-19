import Darwin
import Foundation

/// `bind` for a unix listener whose socket file is `0600` from the moment it exists.
///
/// Darwin refuses `fchmod` on an AF_UNIX socket (`EINVAL`), so the mode cannot be set on the descriptor before
/// `bind`: the file `bind` creates takes `0777 & ~umask`. The umask is set to `0o177` for that one call and put back
/// straight after, so the file is never wider than `0600`, with no window where another user could connect.
///
/// The umask is process-wide. Every listener in the helpers binds through here, so the static lock keeps two binds
/// from interleaving their save and restore (which could leave the process at `0o177`, or restore a permissive mask
/// just before the other bind). It cannot stop another thread creating a file during the call; that file comes out
/// tighter than asked (owner-only), never looser, and the window is one syscall.
package enum OwnerOnlySocket {
  private static let lock = NSLock()

  /// `bind(fd, address, length)` under umask `0o177`. `error` is the `errno` of a failed bind, read before the umask
  /// is restored.
  package static func bind(_ fd: Int32, _ address: UnsafePointer<sockaddr>, _ length: socklen_t) -> (
    result: Int32, error: Int32
  ) {
    lock.withLock {
      let previous = umask(0o177)
      let result = Darwin.bind(fd, address, length)
      let error = result == 0 ? 0 : errno
      umask(previous)
      return (result, error)
    }
  }
}
