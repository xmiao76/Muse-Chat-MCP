# Contributing

Thanks for helping! This project automates a real browser, so a few invariants matter.

## Dev setup

```bash
git clone https://github.com/xmiao76/Muse-Chat-MCP.git
cd Muse-Chat-MCP
npm ci
npm test
```

## Layout

| File | Role |
| --- | --- |
| `muse-driver.mjs` | Playwright driver: selectors, `_run`/`chat`/`chatStream`, `_serial` queue, persistent launch with CDP fallback |
| `muse-server.mjs` | MCP stdio server (12 tools) and optional HTTP shim |
| `muse-video.mjs` | Video request recognition, approval checks and upload recovery |
| `setup-codex.mjs` | Optional user-level registration for Codex |
| `muse-openai-shim.mjs` | OpenAI-compatible HTTP shim (SSE, tool parsing, `SHAPE_RULES`) |
| `muse-cli.mjs` | Thin CLI over the shim |

## Invariants (please keep these true)

- **Never kill the user's browser.** A CDP-attached session must `disconnect` only on `close()`.
- **One shared thread, serialized.** All browser actions go through `driver._serial`.
- **Streaming stays correct.** Emit only monotonic, stability-quieted text (`STREAM_QUIET_MS`); a mid-message draft rewrite must not duplicate in the append-only SSE stream.
- **Exactly one `finish_reason` chunk** per streamed completion.
- **Tool calling is prompt-injected and decision-only** ("do not execute") — otherwise Muse tries to actually perform the action and hangs.
- **Prompts go out verbatim.** Never wrap a message in `### USER/### ASSISTANT` roleplay markers or a "continue the conversation" wrapper — Muse detects that as prompt-injection and refuses. Attachments are set on the hidden composer `input[type="file"]`.
- **No secrets in the repo, ever.** No Chrome profiles, no captures (`*.har`), no tokens.

## Verify

Run `npm test` with Node.js 22 or newer and Chrome installed. For Edge,
set `MUSE_CHANNEL=msedge` in your shell first. The suite uses a temporary
Codex home, tests MCP over stdio, and mocks Muse in a headless browser.
It requires no live account. Use `npm run selftest` only for a local browser
and sign-in check with your chosen profile.

For streaming/shape regressions, start `startShim()` on a spare port and assert the
concatenated SSE equals the final reply (no duplicated draft).

## Pull requests

- Keep changes focused; match the surrounding style.
- Add no comments unless they explain non-obvious *why*.
- Describe what you verified (command + observed output).
