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

Use an `ap` client with `workspace list` and `preview list`, and an Agent Plane installation configured for previews. In the same operator `client.json`, set the existing `preview_origin` field to the deployed preview gateway's base origin (for example, `https://previews.example-preview.net`, with no path or trailing slash). Use a dedicated registrable domain for previews, separate from the control plane and other trusted services. Preview IDs are subdomains of the configured origin. A local installation can use `http://localhost:19451` if the gateway is reachable from your browser. Restart the T3 server after changing the configuration.

Start your app in the workspace as usual. In the same interactive T3 thread, send `/preview 3000` as the entire message, with no attachment. Use the app's port (1024-65535, without leading zeroes). The adapter requires exactly one workspace listed as running for the thread's Agent Plane session. It looks up that workspace with `ap preview list SESSION SANDBOX` and shows the recorded, unexpired URLs for the requested port. This is not a check that the app, workspace, or gateway is reachable. Copy HTTPS URLs from the code span into the browser. T3 Code 0.1.13 can send the hostname of an auto-linked public address to Google's favicon service, so the adapter only emits clickable links for loopback previews.

If there is no matching record, the reply shows the scoped `ap preview start SESSION SANDBOX PORT` command. Run it in your operator terminal, then send `/preview PORT` again. For an existing record, the reply shows the scoped `ap preview revoke SESSION ID` command. Sending `/preview revoke PREVIEW_ID` as the entire message only prints the terminal command; it does not revoke anything or contact Agent Plane. Run start and revoke in the operator terminal using the same client home (add `--home /absolute/path/to/client` before `preview` if needed).

If a terminal start fails to return a confirmed URL, keep the preview ID and scoped revoke command that the CLI prints before submission. An empty list does not rule out an active lease: the reply may have been lost before the Dispatcher recorded it. Revoke using the original ID or wait for the lease to expire before starting another preview. If the browser prompts for sign-in, verify the preview URL and follow the gateway's instructions in the operator terminal. Never paste a login challenge or response into T3.

T3 sends human, agent-authored, and scheduled slash prompts in the same form. The adapter only performs read-only discovery and never runs `ap preview start`, `ap preview revoke`, or `ap preview login`. It does not send direct preview turns to Pi, but T3 history handoff (for example, a fork or fresh-session recovery) can include those commands, URLs, and IDs in a later Pi prompt. Historical quotes do not run preview commands. A preview URL is not a sign-in credential.

Preview lookups do not start an app, start or wake a workspace, or retry a request. Each lookup subprocess is limited to 35 seconds. Cancelling, closing, or disconnecting stops the active local lookup.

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
