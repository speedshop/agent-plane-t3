# frozen_string_literal: true

require_relative "spec_rules"

module T3BridgeSteps
  Rule = SpecRules::Rule

  RULES = SpecRules.register([
    Rule.new(
      id: "T3-ACP-PI",
      spec: "spec/t3_bridge.md#harnesses-and-acp-providers",
      sentences: [
        "`ap-t3.mjs` runs hosted Pi sessions via the public `ap` client (`new --defer`, `discard`, `resume --interface rpc --tail`), mapping T3 session IDs to Agent Plane session IDs and fencing stale pane output on resume."
      ],
      status: :implemented,
      files: ["bin/ap-t3.mjs", "lib/pi.mjs", "lib/wire.mjs", "test/acp.test.mjs"],
      note: "Implemented in PR #1 (build/acp)."
    ),
    Rule.new(
      id: "T3-ACP-ALL-HARNESSES",
      spec: "spec/t3_bridge.md#harnesses-and-acp-providers",
      sentences: [
        "`agent-plane-t3` exposes ACP provider instances for `claude`, `codex`, and `agy` alongside `pi`, streaming uniform structured events from Agent Plane's harness adapters into T3 Code."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "test/multi_harness.test.mjs"],
      note: "Implemented --harness pi|claude|codex|agy, --provider/--provider-all, and Dispatcher GUI SSE/NDJSON event streaming."
    ),
    Rule.new(
      id: "T3-BUNDLE-DISTRIBUTION",
      spec: "spec/t3_bridge.md#harnesses-and-acp-providers",
      sentences: [
        "`tools/bundle.mjs` packages the adapter alongside a pinned Node runtime and prints relocatable `providerInstances` entries for T3 Code's `userdata/settings.json` with no secrets embedded."
      ],
      status: :implemented,
      files: ["tools/bundle.mjs", "bin/ap-t3.mjs"],
      note: "Implemented in PR #1 (build/acp)."
    ),
    Rule.new(
      id: "T3-WORKSPACE-STUB-SYNC",
      spec: "spec/t3_bridge.md#multi-project-sync-and-dynamic-models",
      sentences: [
        "Declared projects from Agent Plane's Dispatcher are synced into T3 Code as lightweight empty workspace directories mapped to their repository or project slug, storing zero source code or credentials on the T3 server host."
      ],
      status: :implemented,
      tags: [:t3_blocker],
      files: ["lib/sync.mjs", "bin/ap-t3.mjs", "test/onboarding_sync_install.test.mjs"],
      note: "ap-t3 --sync-projects syncs Dispatcher /v1/projects into lightweight .agent-plane.json and /gh/owner/repo stubs, and ap-t3 also routes local git checkouts via .git/config."
    ),
    Rule.new(
      id: "T3-DYNAMIC-MODEL-PICKER",
      spec: "spec/t3_bridge.md#multi-project-sync-and-dynamic-models",
      sentences: [
        "Each ACP provider advertises the live intersection of models returned by Agent Plane's Dispatcher for the thread's project, template model set, inference policy, and `allowed_harnesses` (supporting model and thinking-level switching without redeploying T3 Code)."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "test/multi_harness.test.mjs"],
      note: "Queries GET /v1/models?harness=<h> (with offline static fallback) and supports model and thinking_level switching."
    ),
    Rule.new(
      id: "T3-UPFRONT-MODEL-VALIDATION",
      spec: "spec/t3_bridge.md#multi-project-sync-and-dynamic-models",
      sentences: [
        "Invalid `(harness, model, thinking_level)` selections are rejected before launching or corrupting a T3 thread."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "test/multi_harness.test.mjs"],
      note: "Validates (harness, model, thinking_level) via POST /v1/models/validate before session creation or switching."
    ),
    Rule.new(
      id: "T3-PROMPT-SANITIZATION",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "The adapter keeps T3's interaction mode and user text while stripping or rewriting unwired local host instructions and rejecting hidden prompt injections."
      ],
      status: :implemented,
      tags: [:every_harness],
      files: ["bin/ap-t3.mjs", "lib/pi.mjs", "lib/dispatcher.mjs", "test/acp.test.mjs", "test/multi_harness.test.mjs"],
      note: "Applies hostedPrompt sanitization uniformly across pi, claude, codex, and agy."
    ),
    Rule.new(
      id: "T3-HTML-PREVIEW-AND-RENDER",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "`html_preview` and `html_render` validate that HTML is inline-only, rejecting local file paths and external `https://` image URLs (allowing only `data:` images to prevent data exfiltration) and rendering identically across `pi`, `claude`, `codex`, and `agy`."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["lib/html_sanitize.mjs", "lib/dispatcher.mjs", "lib/pi.mjs", "test/multi_harness.test.mjs"],
      note: "Enforces inline-only HTML and data:-only image policy across all 4 harnesses."
    ),
    Rule.new(
      id: "T3-SAFE-UI-TOOLS",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "Safe thread-scoped tools (`link_pull_request`, `unlink_pull_request`, `list_thread_pull_requests`, `send_to_user`, `t3_thread_organize`, `t3_thread_update`, and read-only `t3_queue`) are strictly allowlisted and scoped to the current thread."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["lib/t3_mcp_proxy.mjs", "lib/dispatcher.mjs", "bin/ap-t3.mjs", "test/t3_mcp_proxy.test.mjs", "test/handoff_fork_and_oaths.test.mjs"],
      note: "T3McpProxy enforces strict tool allowlist, strips cross-thread/environment keys, restricts t3_queue to list/read, and bridges Dispatcher client_tool_request events."
    ),
    Rule.new(
      id: "T3-TITLES-ATTACHMENTS-USAGE",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "The adapter forwards image attachments, emits `session_info_update` thread title updates without triggering unnecessary thinking, and syncs Agent Plane usage logs into T3 Code's usage graphs."
      ],
      status: :implemented,
      tags: [:every_harness],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "lib/errors.mjs", "lib/html_sanitize.mjs", "lib/usage-log.mjs", "lib/sync.mjs", "test/usage-log.test.mjs", "test/preview_and_rename.test.mjs", "test/handoff_fork_and_oaths.test.mjs"],
      note: "Forwards data:image/* attachments, emits session_info_update titles via local derivation and t3_thread_update without extra thinking invocations, and syncs usage logs to native T3 directories/SQLite for pi, claude, codex, and agy."
    ),
    Rule.new(
      id: "T3-IN-PLACE-HANDOFF",
      spec: "spec/t3_bridge.md#handoff-forking-and-operator-previews",
      sentences: [
        "Triggering a T3 provider handoff switches the underlying Agent Plane session's harness in place (preserving the existing sandbox workspace) while keeping the T3 thread continuous."
      ],
      status: :implemented,
      tags: [:t3_blocker, :every_harness],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "lib/thread_registry.mjs", "test/handoff_fork_and_oaths.test.mjs"],
      note: "Wired ACP session/handoff and cross-process T3 provider handoff (via shared thread registry) to POST /v1/sessions/:id/handoff, preserving sandbox workspace and thread continuity."
    ),
    Rule.new(
      id: "T3-CONTEXT-FORK",
      spec: "spec/t3_bridge.md#handoff-forking-and-operator-previews",
      sentences: [
        "Forking a T3 thread launches a new isolated Agent Plane session seeded with the forked context and zero inherited grants."
      ],
      status: :implemented,
      tags: [:t3_blocker],
      files: ["bin/ap-t3.mjs", "lib/dispatcher.mjs", "lib/thread_registry.mjs", "test/handoff_fork_and_oaths.test.mjs"],
      note: "Wired ACP session/fork and /btw side-chat context forks to POST /v1/sessions/:id/fork with isolated session identity, null sandbox_endpoint_id, and zero inherited grants or parent T3 MCP credentials."
    ),
    Rule.new(
      id: "T3-READONLY-PREVIEWS",
      spec: "spec/t3_bridge.md#handoff-forking-and-operator-previews",
      sentences: [
        "Sending `/preview PORT` or `/preview revoke PREVIEW_ID` performs read-only lookup via `ap preview list`, suppresses auto-linked remote hostnames (preventing favicon leaks), and prints scoped terminal commands without ever running `ap preview start`, `revoke`, or `login` from T3."
      ],
      status: :implemented,
      files: ["lib/preview.mjs", "bin/ap-t3.mjs", "test/acp.test.mjs"],
      note: "Implemented in PR #2 (build/operator-preview)."
    )
  ])

  ALIASES = [].freeze
end

by_sentence = Hash.new { |h, k| h[k] = [] }
T3BridgeSteps::RULES.each_value do |rule|
  rule.sentences.each { |sentence| by_sentence[sentence] << rule.id }
end
T3BridgeSteps::ALIASES.each do |al|
  al.sentences.each { |sentence| by_sentence[sentence] << al.rule_id }
end

steps(-> { {} }) do
  by_sentence.each do |sentence, ids|
    sensor(SpecRules.escape_cucumber(sentence)) do |_state, *slots|
      ids.each { |id| SpecRules.verify!(id) }
      slots.empty? ? nil : (slots.size == 1 ? slots.first : slots)
    end
  end
end
