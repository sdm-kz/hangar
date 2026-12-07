---
description: Read, add to or rewrite THIS Hangar session's notes (the Notes tab) via GET/POST /api/self/notes — what is left, where the work was left, what to ask about
argument-hint: [what to note — "replace: <text>" to rewrite them; "show" to read them; omit to note where the work stands]
allowed-tools: Bash, PowerShell
---

# This session's notes

Every Hangar session has notes: a Markdown file the user keeps beside the conversation, shown in the
session's **Notes** tab, on its row in the sidebar, and on the closed session's page. They outlive the
process — a stopped session's notes stay editable, and a reopen (which resumes the conversation) finds
them where they were. This command reads them, adds to them, or rewrites them.

Request: **$ARGUMENTS**

Use it when the user asks — "note down what's left before I stop you", "put that in the notes", "what
do my notes say?" — or invoked this command. Don't write notes on your own initiative: they are the
user's page, not a log.

## Step 1 — Decide what to do

- **`show`** (or "what do my notes say", "read the notes"): read them — step 3 — and answer from them.
- **`replace: <text>`** (or the user asks to rewrite / clean up / reorganise them): read them first,
  then write the whole new text with `"mode":"replace"`. Keep everything the user wrote unless told to
  drop it; tidying is not deleting.
- **Anything else**: that text is what to add (`"mode":"append"`, the default): it goes after what is
  there, a blank line between.
- **Empty**: note where the work stands, so the user (or a later session) can pick it up cold:

  ```markdown
  ## Left off — <date>
  - Done: <what was finished, in a line or two>
  - [ ] <each thing still to do, as a task the user can tick>
  - Open question: <anything waiting on the user>
  ```

Write in Markdown. `- [ ] …` makes a task the user ticks in the Notes tab's preview. Keep it short: these
are notes, not a report.

## Step 2 — Check you're in a Hangar session

The credentials arrive as environment variables that only exist in a session Hangar launched:

```bash
echo "url=[$HANGAR_URL] id=[$HANGAR_SESSION_ID] token=[${HANGAR_HOOK_TOKEN:+present}]"
```

- `HANGAR_SESSION_ID` empty → this session wasn't launched by Hangar. Stop and say so; there are no
  Hangar notes to write. (Offer to put it in a file in the project instead, if that helps.)
- `HANGAR_URL` empty but the id is set → fall back to `http://127.0.0.1:5099` and mention you did.

## Step 3 — Read them

```bash
curl -s -w '\n%{http_code}\n' "${HANGAR_URL:-http://127.0.0.1:5099}/api/self/notes" \
  -H "X-Session-Id: $HANGAR_SESSION_ID" \
  -H "X-Hook-Token: $HANGAR_HOOK_TOKEN"
```

`200` → `{"text":"…","rev":1765090000000,"path":".hangar/notes/<conversation>.md"}`; `text` is `""` when
there are none yet. `path` is the file, relative to the session's folder: the user can point you at it
with `@<path>` too.

## Step 4 — Write them

`$TEXT` must be JSON-escaped (`\` → `\\`, `"` → `\"`, newlines → `\n`). For anything longer than a line,
let a tool build the JSON rather than escaping by hand:

```bash
python - <<'PY' | curl -s -w '\n%{http_code}\n' -X POST "${HANGAR_URL:-http://127.0.0.1:5099}/api/self/notes" \
  -H "X-Session-Id: $HANGAR_SESSION_ID" -H "X-Hook-Token: $HANGAR_HOOK_TOKEN" \
  -H "Content-Type: application/json" --data-binary @-
import json
print(json.dumps({"mode": "append", "text": """<THE TEXT>"""}))
PY
```

PowerShell equivalent:

```powershell
$url = if ($env:HANGAR_URL) { $env:HANGAR_URL } else { 'http://127.0.0.1:5099' }
$body = @{ mode = 'append'; text = @'
<THE TEXT>
'@ } | ConvertTo-Json -Compress
Invoke-RestMethod "$url/api/self/notes" -Method Post `
  -Headers @{ 'X-Session-Id' = $env:HANGAR_SESSION_ID; 'X-Hook-Token' = $env:HANGAR_HOOK_TOKEN } `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

`mode` is `append` (the default) or `replace`. Read the status code — the body alone is not the result:

| Code | Meaning | What to do |
| --- | --- | --- |
| `200` | Saved: `{"id":"…","mode":"append","rev":…,"path":"…"}` | Report it |
| `400` | Empty text to append, an unknown mode, or over 256 K characters | Fix the request and retry once |
| `401` | Headers missing or wrong | Re-check step 2; do not retry blindly |
| `404` | No session with that id | The session is gone from the app — say so |
| connection refused | Hangar isn't running | Say so; nothing to do from here |

The endpoint only ever touches **this** session's notes. The Notes tab picks the change up by itself on
every device; a browser with edits of its own not yet saved is shown that the notes changed underneath it
and asked which to keep, so nothing either side wrote is lost.

## Step 5 — Report

One line: what was added (or that they were rewritten, or what they say), and that it is in the session's
Notes tab. Nothing else changes — no files in the repo, no git state.
