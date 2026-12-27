---
"@delacour/warden": patch
---

- Plain-text output no longer carries control characters from an app or a host to the terminal. `warden ui logs` (for a host's device too), `warden ui network`, `warden ui eval`, `warden perf logs` and `warden dev logs` print app, device-log and Metro text without escape sequences other than colour, C0 / C1 controls or bidi overrides; a multi-line console entry or body continues on indented lines and a line break inside a URL, header or error shows as `\n`. `--json` output is unchanged.
- `warden host run` / `warden --host <name> <command>` shows the host's output without title, clipboard, hyperlink or cursor-addressing sequences (colour and a live display's redraw still pass); a `--json` command's stdout is passed through unchanged. Error and status lines that quote a host are printed the same way.
- `warden ui snapshot` quotes an `id=` that is not printable ASCII, and writes control and bidi characters in a quoted name, id or value as `\uXXXX`.
- A host refuses a `--label` that holds a C1 control, U+2028 / U+2029 or a bidi override.
