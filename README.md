# Agent Plane for T3 Code

Run a T3 Code thread against a hosted Pi session. The ACP agent uses the public `ap` client, not a checkout or the appliance management API. T3 owns the thread. Agent Plane owns the conversation and remote workspace.

## Connect one operator

Use T3 Code 0.1.13, a matching `agent-plane-t3` archive for the T3 server, and `ap` with `new --defer`, `discard` and `resume --interface rpc --tail`. Extract the archive on the T3 server. It includes Node; you do not need a separate Node installation.

Choose a private client directory readable only by the T3 operator. It needs `client.json` with a repository and `models.pi`, `operator.token`, `operator-private.pem`, and access to the configured Dispatcher. It must be writable for session recovery. Do not give T3 the appliance home, Broker configuration or provider credentials. Anyone who controls this T3 instance acts with the client's authority.

From the extracted `agent-plane-t3` directory, print the provider configuration:

```fish
./bin/node bin/ap-t3.mjs --ap /absolute/path/to/ap --home /absolute/path/to/client --provider
```

Merge the printed `providerInstances.ap_pi` entry into the T3 server's `userdata/settings.json` while the server is stopped. Keep other settings. The entry contains absolute paths, not secrets. Regenerate it if you move the installation. Restart T3 and choose **Agent Plane Pi** and its advertised model.

Every thread using this provider targets the configured repository, regardless of T3's project folder. Use an empty T3 project. No files are copied to or from that folder. Ask Pi to read and edit a file without committing. Restart T3, reopen the thread and ask Pi to run `git diff` in the sandbox.

## Open and revoke an operator preview

Use an `ap` client with `workspace list` and `preview start`/`revoke`, and an Agent Plane installation configured for previews. In the same operator `client.json`, set `preview_origin` to the deployed preview gateway's base origin (for example, `https://previews.example.com`, with no path or trailing slash). A local installation can use `http://localhost:19451` if the gateway is reachable from your browser. Restart the T3 server after changing the configuration.

Start your app in the workspace as usual. In the same interactive T3 thread, send `/preview 3000` as the entire message, with no attachment. Use the app's port (1024-65535, without leading zeroes). The adapter looks up the thread's Agent Plane session and requires exactly one workspace listed as running. On success, the reply contains the preview URL and a `/preview revoke PREVIEW_ID` command. Send that command as the entire message in the same thread to revoke the preview, even if its workspace has stopped.

If the browser prompts for sign-in, verify that you are at the preview URL and follow the gateway's instructions using the operator's `ap` client in a terminal. Never paste a login challenge or response into T3. The adapter never runs `ap preview login`. Preview commands and results stay out of the Pi conversation; the URL and preview ID are visible in the T3 thread.

Preview commands do not start an app, start or wake a workspace, or retry a request. Each client command is limited to 35 seconds. Cancelling or closing the T3 turn stops the local client but cannot undo a request Agent Plane may already have received. If the outcome is unclear, check it outside T3 before trying again.

## Behavior and limits

- Discovery creates a local intent, not compute. `session/delete` discards only an intent that has never started. An abandoned intent can be removed with `ap discard SESSION_ID` in the same client home.
- T3's session ID is the Agent Plane session ID. Resuming defers the connection check until the next prompt. A fresh state request fences old pane output. If a connection fails after submission, inspect the workspace before sending another prompt. The agent never retries input.
- One text prompt at a time, up to 32 KiB including JSON framing. The agent keeps T3's interaction mode and user request but omits instructions for unavailable host tools. It does not serve T3's background title or commit generation, local MCP servers, attachments, or model switching.
- Cancel and explicit close request cancellation of an active turn. Losing the client detaches it; it does not suspend or archive the remote workspace. Compute and model limits still apply.

## Build locally

From a trusted checkout on the target platform, use the official Node 26.14.0 distribution, including its sibling `LICENSE`, and an existing empty output directory. No application dependencies are required.

```fish
node --test
node tools/bundle.mjs /absolute/path/to/output
```

The archive contains the adapter and Node runtime with its license. It does not include `ap`, T3, client state or any model provider. These are development bundles, not signed releases.
