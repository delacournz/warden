---
"@delacour/warden": minor
---

- A Mac runner can report its golden simulators and the iPhone and iPad models it can make one of, and builds one when an owner asks for it through the relay. It builds one at a time and reports `waiting`, `creating`, `created` or `failed` with a short reason; the full error stays in `warden host logs`. `WARDEN_GOLDEN=0 warden host service start` turns it off.
