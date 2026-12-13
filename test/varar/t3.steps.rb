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
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Only lib/pi.mjs exists today; needs claude, codex, and agy adapters."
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
      status: :todo,
      tags: [:t3_blocker],
      note: "Currently targets a single configured repository in client.json; needs multi-project stub sync."
    ),
    Rule.new(
      id: "T3-DYNAMIC-MODEL-PICKER",
      spec: "spec/t3_bridge.md#multi-project-sync-and-dynamic-models",
      sentences: [
        "Each ACP provider advertises the live intersection of models returned by Agent Plane's Dispatcher for the thread's project, template model set, inference policy, and `allowed_harnesses` (supporting model and thinking-level switching without redeploying T3 Code)."
      ],
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Currently advertises a single static models.pi entry from client.json."
    ),
    Rule.new(
      id: "T3-UPFRONT-MODEL-VALIDATION",
      spec: "spec/t3_bridge.md#multi-project-sync-and-dynamic-models",
      sentences: [
        "Invalid `(harness, model, thinking_level)` selections are rejected before launching or corrupting a T3 thread."
      ],
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Needs up-front validation against Dispatcher model catalog."
    ),
    Rule.new(
      id: "T3-PROMPT-SANITIZATION",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "The adapter keeps T3's interaction mode and user text while stripping or rewriting unwired local host instructions and rejecting hidden prompt injections."
      ],
      status: :implemented,
      tags: [:every_harness],
      files: ["lib/pi.mjs", "test/acp.test.mjs"],
      note: "Implemented for Pi in PR #1; needs to apply uniformly across claude, codex, and agy."
    ),
    Rule.new(
      id: "T3-HTML-PREVIEW-AND-RENDER",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "`html_preview` and `html_render` validate that HTML is inline-only, rejecting local file paths and external `https://` image URLs (allowing only `data:` images to prevent data exfiltration) and rendering identically across `pi`, `claude`, `codex`, and `agy`."
      ],
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Needs inline HTML bridge with data:-only image policy."
    ),
    Rule.new(
      id: "T3-SAFE-UI-TOOLS",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "Safe thread-scoped tools (`link_pull_request`, `unlink_pull_request`, `list_thread_pull_requests`, `send_to_user`, `t3_thread_organize`, `t3_thread_update`, and read-only `t3_queue`) are strictly allowlisted and scoped to the current thread."
      ],
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Port thread-scoped T3McpProxy allowlist."
    ),
    Rule.new(
      id: "T3-TITLES-ATTACHMENTS-USAGE",
      spec: "spec/t3_bridge.md#prompt-sanitization-and-t3-ui-tools",
      sentences: [
        "The adapter forwards image attachments, emits `session_info_update` thread title updates without triggering unnecessary thinking, and syncs Agent Plane usage logs into T3 Code's usage graphs."
      ],
      status: :todo,
      tags: [:every_harness],
      note: "README explicitly notes attachments, background titles, and usage sync are not yet implemented."
    ),
    Rule.new(
      id: "T3-IN-PLACE-HANDOFF",
      spec: "spec/t3_bridge.md#handoff-forking-and-operator-previews",
      sentences: [
        "Triggering a T3 provider handoff switches the underlying Agent Plane session's harness in place (preserving the existing sandbox workspace) while keeping the T3 thread continuous."
      ],
      status: :todo,
      tags: [:t3_blocker, :every_harness],
      note: "Option A in-place harness swap wired into T3 provider handoff."
    ),
    Rule.new(
      id: "T3-CONTEXT-FORK",
      spec: "spec/t3_bridge.md#handoff-forking-and-operator-previews",
      sentences: [
        "Forking a T3 thread launches a new isolated Agent Plane session seeded with the forked context and zero inherited grants."
      ],
      status: :todo,
      tags: [:t3_blocker],
      note: "Wire T3 context fork to Agent Plane session fork."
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

  ALIASES = [
    SpecRules.alias_rule(
      "T3-ACP-PI",
      spec: "README.md",
      sentences: [
        "Run a T3 Code thread against a hosted Pi session.",
        "The ACP agent uses the public `ap` client, not a checkout or the appliance management API."
      ]
    ),
    SpecRules.alias_rule(
      "T3-READONLY-PREVIEWS",
      spec: "README.md#open-and-revoke-an-operator-preview",
      sentences: [
        "The adapter only performs read-only discovery and never runs `ap preview start`, `ap preview revoke`, or `ap preview login`."
      ]
    )
  ].freeze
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
