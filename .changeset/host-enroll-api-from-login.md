---
"@delacour/warden": minor
---

- `warden host enroll` asks the warden-api your `warden login` account uses when neither `--api` nor `$WARDEN_API_URL` is set (before: always the hosted one), and prints which one before it reads the code.
- A refused enrollment code names the warden-api that refused it, gives that API's reason, and says to pass `--api` when the code was made on another warden.
