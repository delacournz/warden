---
"@delacour/warden": patch
---

- `warden install` prints its notes (for example a leftover agent-device or argent rule) on stderr with the other status lines, so stdout holds only the step results.
- `warden claim`, `warden doctor`, `warden skill show`, `warden perf native` and the `--physical` device pick print their errors, warnings and hints through the same status lines as every other command: a `✗` / `!` / `·` glyph at a terminal, plain text when piped.
