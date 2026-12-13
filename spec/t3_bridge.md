# Agent Plane T3 Code Bridge Spec

`agent-plane-t3` adapts unmodded T3 Code to Agent Plane via ACP, keeping T3 Code responsible for the thread UI while Agent Plane owns the session, harness, sandbox, and credentials.

## Harnesses and ACP providers

- **Hosted Pi over ACP:** `ap-t3.mjs` runs hosted Pi sessions via the public `ap` client (`new --defer`, `discard`, `resume --interface rpc --tail`), mapping T3 session IDs to Agent Plane session IDs and fencing stale pane output on resume.
- **Claude Code, Codex, and agy over ACP:** `agent-plane-t3` exposes ACP provider instances for `claude`, `codex`, and `agy` alongside `pi`, streaming uniform structured events from Agent Plane's harness adapters into T3 Code.
- **Relocatable bundled distribution:** `tools/bundle.mjs` packages the adapter alongside a pinned Node runtime and prints relocatable `providerInstances` entries for T3 Code's `userdata/settings.json` with no secrets embedded.

## Multi-project sync and dynamic models

- **Workspace stub sync:** Declared projects from Agent Plane's Dispatcher are synced into T3 Code as lightweight empty workspace directories mapped to their repository or project slug, storing zero source code or credentials on the T3 server host.
- **Dynamic model picker:** Each ACP provider advertises the live intersection of models returned by Agent Plane's Dispatcher for the thread's project, template model set, inference policy, and `allowed_harnesses` (supporting model and thinking-level switching without redeploying T3 Code).
- **Up-front validation:** Invalid `(harness, model, thinking_level)` selections are rejected before launching or corrupting a T3 thread.

## Prompt sanitization and T3 UI tools

- **Prompt sanitization:** The adapter keeps T3's interaction mode and user text while stripping or rewriting unwired local host instructions and rejecting hidden prompt injections.
- **Inline HTML preview and render:** `html_preview` and `html_render` validate that HTML is inline-only, rejecting local file paths and external `https://` image URLs (allowing only `data:` images to prevent data exfiltration) and rendering identically across `pi`, `claude`, `codex`, and `agy`.
- **Thread-scoped T3 UI tools:** Safe thread-scoped tools (`link_pull_request`, `unlink_pull_request`, `list_thread_pull_requests`, `send_to_user`, `t3_thread_organize`, `t3_thread_update`, and read-only `t3_queue`) are strictly allowlisted and scoped to the current thread.
- **Thread titles, attachments, and usage graphs:** The adapter forwards image attachments, emits `session_info_update` thread title updates without triggering unnecessary thinking, and syncs Agent Plane usage logs into T3 Code's usage graphs.

## Handoff, forking, and operator previews

- **In-place cross-harness handoff:** Triggering a T3 provider handoff switches the underlying Agent Plane session's harness in place (preserving the existing sandbox workspace) while keeping the T3 thread continuous.
- **Context forking:** Forking a T3 thread launches a new isolated Agent Plane session seeded with the forked context and zero inherited grants.
- **Read-only operator preview commands:** Sending `/preview PORT` or `/preview revoke PREVIEW_ID` performs read-only lookup via `ap preview list`, suppresses auto-linked remote hostnames (preventing favicon leaks), and prints scoped terminal commands without ever running `ap preview start`, `revoke`, or `login` from T3.
