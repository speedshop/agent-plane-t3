# agent-plane-t3

Use T3 Code as a GUI for [agent-plane](https://github.com/speedshop/agent-plane).

## Why use it?

- **Keep T3's UI, move the agents off your laptop.** Run Claude, Pi, Codex, or agy inside isolated Agent Plane sandboxes while chatting, switching models and thinking levels, and attaching images in T3 Code.
- **No secrets or repo checkouts on the T3 host.** Agent Plane owns the remote workspace and credentials; T3 only talks to your Agent Plane client over ACP.
- **Sessions survive restarts.** Close T3, restart it, or reconnect later—your conversation and uncommitted changes stay intact in the remote workspace.

## Prerequisites

- T3 Code `0.1.13`+
- A working [agent-plane](https://github.com/speedshop/agent-plane) client (`ap` binary and a private client directory containing `client.json`, `operator.token`, and `operator-private.pem`)
- Node.js `>= 24` (or a standalone bundle built with `node tools/bundle.mjs`)

## Setup

### 1. Generate the T3 provider config

Print provider entries for all supported harnesses (`pi`, `claude`, `codex`, `agy`):

```sh
node bin/ap-t3.mjs \
  --ap /absolute/path/to/ap \
  --home /absolute/path/to/client \
  --provider-all
```

Or generate just one harness:

```sh
node bin/ap-t3.mjs \
  --ap /absolute/path/to/ap \
  --home /absolute/path/to/client \
  --harness claude \
  --provider
```

If you extracted a standalone bundle, replace `node` with `./bin/node`.

### 2. Add it to T3 Code

1. Stop the T3 server.
2. Merge the printed `providerInstances` block into T3's `userdata/settings.json` (keeping your existing settings).
3. Restart T3.

### 3. Start a thread

1. Open an empty project in T3 Code (local files are not synced; Agent Plane checks out the configured repository in the remote sandbox).
2. Select **Agent Plane Claude**, **Agent Plane Pi**, **Agent Plane Codex**, or **Agent Plane agy** and pick a model.
3. Prompt as usual.

## Preview URLs

If your Agent Plane deployment has previews enabled, set `preview_origin` in `client.json` (for example, `https://previews.example.com` or `http://localhost:19451`) and restart T3.

Start your app in the workspace, then send `/preview 3000` (using your app's port) in the T3 thread to look up its active preview URL. Preview lookup is read-only—if no preview is running yet, the reply prints the exact `ap preview start` (or `ap preview revoke`) command to run in your terminal.

## Development & bundling

```sh
npm test
AP_CLIENT_HOME=/path/to/client AP_BIN=/path/to/ap npm run test:e2e
AP_CLIENT_HOME=/path/to/client AP_BIN=/path/to/ap npm run test:contracts
node tools/bundle.mjs /absolute/path/to/output
```

`test:e2e` boots a pinned real T3 Code server (`t3 serve --mode web`) and drives it with Playwright against a real Agent Plane stack. `tools/bundle.mjs` packages the adapter alongside the Node runtime into a standalone archive.

## License

[MIT](LICENSE)
