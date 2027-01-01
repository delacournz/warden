---
"@delacour/warden": patch
---

- `warden host doctor <name>` has an `ssh-forwarding` check for an ssh host: it warns (exit code unchanged) when the host's sshd allows remote Unix-socket forwards (`AllowStreamLocalForwarding` is not `no` or `local`), which a grant's `authorized_keys` line cannot limit, or when the host's sshd configuration cannot be read. The fix is `AllowStreamLocalForwarding no` in the host's `/etc/ssh/sshd_config`.
- On the host, `warden doctor` shows the same finding as an `sshd-stream-forward` row when `~/.ssh/authorized_keys` holds a warden grant.
