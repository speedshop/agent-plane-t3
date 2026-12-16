# AGENTS.md

`agent-plane-t3` bridges T3 Code to Agent Plane over ACP and T3's local MCP server. Keep T3 conventions in this repository and keep `agent-plane` core client-neutral.

## Testing

Follow `agent-plane`'s canonical testing architecture (`docs/adr/0001-testing-architecture.md` in `speedshop/agent-plane`).

- **Two tiers owned here:**
  - **E2E (`test/e2e/`):** Drive a pinned real `T3 Code` server (`t3 serve --mode web`) with Playwright → real `ap-t3` (`--install`, `--sync-projects`, ACP) → real `agent-plane` stack (Control Plane + `ap-runtime` + real `claude`/`pi`/`codex` harnesses + `smolvm` sandboxes + Outside-World VCR/scripted inference). Assert only on what a T3 user observes in the browser UI.
  - **Contract (`test/contracts/`):** Run real `ap-t3` over ACP stdio against a real `agent-plane` Dispatcher/Broker stack to verify wire contracts, Ed25519 JWS launch/resume signing, model discovery/validation, prompt sanitization, `/preview` read-only CLI behavior, and bundle distribution.
- **No fake peers:** Do not add fake Dispatchers (`createContractDispatcher`), fake T3 MCP servers (`createFakeT3McpServer`), or synthetic Dispatcher event injection (`drivePromptTurn`). Stub only the Outside World behind the real `agent-plane` stack.
- **`agy` carve-out:** `agy` uses Google host-auth without an inference base-URL override, so skip hermetic VCR inference turns for `agy` in E2E.
- **Varar spec checks:** Run `bundle exec ruby test/varar_test.rb` when changing `spec/t3_bridge.md` or `test/varar/t3.steps.rb`.
