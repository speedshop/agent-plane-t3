import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(NodeChildProcess.execFile);

interface AgentPlaneClientConfig {
  readonly homeDir: string;
  readonly dispatcherUrl: string;
  readonly brokerUrl: string;
  readonly mcpGatewayUrl: string;
  readonly operatorToken: string;
  readonly apBin: string;
}

interface AgentPlaneStubMeta {
  readonly project?: string;
  readonly repository?: string;
  readonly session_id?: string;
  readonly sandbox_id?: string;
}

interface ResolvedSession {
  readonly sessionId: string;
  readonly sandboxId: string;
  readonly fetchedAt: number;
}

interface CachedMcpToken {
  readonly token: string;
  readonly expiresAt: number;
}

const sessionCache = new Map<string, ResolvedSession>();
const inFlightResolutions = new Map<string, Promise<ResolvedSession | null>>();
const mcpTokenCache = new Map<string, CachedMcpToken>();
const unwakeableSandboxes = new Set<string>();
let lastResolvedSession: ResolvedSession | null = null;
let wakeInFlight: Promise<ResolvedSession | null> | null = null;
const SESSION_CACHE_TTL_MS = 30_000;

function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function loadClientConfig(): AgentPlaneClientConfig | null {
  const homeDir =
    process.env["AP_CLIENT_HOME"]?.trim() ||
    NodePath.join(NodeOS.homedir(), ".agent-plane-homelab");
  const clientJsonPath = NodePath.join(homeDir, "client.json");
  const tokenPath = NodePath.join(homeDir, "operator.token");
  if (!NodeFS.existsSync(clientJsonPath) || !NodeFS.existsSync(tokenPath)) {
    return null;
  }
  const raw = JSON.parse(NodeFS.readFileSync(clientJsonPath, "utf8")) as Record<string, unknown>;
  const dispatcherUrl = (
    process.env["AP_DISPATCHER_URL"]?.trim() ||
    String(raw["dispatcher_url"] ?? "")
  ).replace(/\/+$/, "");
  const brokerUrl = (
    process.env["AP_BROKER_URL"]?.trim() ||
    String(raw["broker_url"] ?? "")
  ).replace(/\/+$/, "");
  const mcpGatewayUrl = (
    process.env["AP_MCP_GATEWAY_URL"]?.trim() ||
    String(raw["mcp_gateway_url"] ?? "").trim() ||
    "http://127.0.0.1:8443"
  ).replace(/\/+$/, "");
  const operatorToken =
    process.env["AP_OPERATOR_TOKEN"]?.trim() || NodeFS.readFileSync(tokenPath, "utf8").trim();
  const apBin = process.env["AP_BIN"]?.trim() || NodePath.join(NodeOS.homedir(), ".local/bin/ap");
  if (!dispatcherUrl || !brokerUrl || !operatorToken) return null;
  return { homeDir, dispatcherUrl, brokerUrl, mcpGatewayUrl, operatorToken, apBin };
}

export function readAgentPlaneStub(cwd: string): AgentPlaneStubMeta | null {
  try {
    const marker = NodePath.join(cwd, ".agent-plane.json");
    if (!NodeFS.existsSync(marker)) return null;
    const parsed = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as AgentPlaneStubMeta;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return null;
  }
}

export function normalizeSandboxPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("/workspace/repo/")) return trimmed.slice("/workspace/repo/".length);
  if (trimmed === "/workspace/repo") return ".";
  if (trimmed.startsWith("/workspace/")) return trimmed.slice("/workspace/".length);
  return trimmed.replace(/^\.\//, "");
}

export function isAgentPlaneSandboxPath(rawPath: string): boolean {
  return (
    (rawPath === "/workspace/repo" || rawPath.startsWith("/workspace/repo/")) &&
    loadClientConfig() !== null
  );
}

export function hasAgentPlaneClientConfig(): boolean {
  return loadClientConfig() !== null;
}

export function isAgentPlaneWorkspace(cwd: string): boolean {
  return (readAgentPlaneStub(cwd) !== null || isAgentPlaneSandboxPath(cwd)) && loadClientConfig() !== null;
}

export async function resolveAgentPlaneSession(cwd: string): Promise<ResolvedSession | null> {
  const stub = readAgentPlaneStub(cwd);
  const cfg = loadClientConfig();
  if ((!stub && !isAgentPlaneSandboxPath(cwd)) || !cfg) return null;

  const cacheKey = NodePath.resolve(cwd);
  const cached = sessionCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SESSION_CACHE_TTL_MS) {
    return cached;
  }
  if (
    !stub &&
    isAgentPlaneSandboxPath(cwd) &&
    lastResolvedSession &&
    Date.now() - lastResolvedSession.fetchedAt < SESSION_CACHE_TTL_MS
  ) {
    return lastResolvedSession;
  }

  const existing = inFlightResolutions.get(cacheKey);
  if (existing) return existing;

  const promise = resolveAgentPlaneSessionUncached(cwd, cacheKey, stub, cfg).finally(() => {
    inFlightResolutions.delete(cacheKey);
  });
  inFlightResolutions.set(cacheKey, promise);
  return promise;
}

async function resolveAgentPlaneSessionUncached(
  cwd: string,
  cacheKey: string,
  stub: AgentPlaneStubMeta | null,
  cfg: AgentPlaneClientConfig,
): Promise<ResolvedSession | null> {

  if (stub?.session_id && stub?.sandbox_id && /^[0-9a-f]{32}$/.test(stub.sandbox_id)) {
    const direct: ResolvedSession = {
      sessionId: stub.session_id,
      sandboxId: stub.sandbox_id,
      fetchedAt: Date.now(),
    };
    sessionCache.set(cacheKey, direct);
    return direct;
  }

  const res = await fetch(`${cfg.dispatcherUrl}/v1/sessions`, {
    headers: { Authorization: `Bearer ${cfg.operatorToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { sessions?: Array<Record<string, unknown>> };
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  const preferredSessionId = process.env["AP_SPIKE_SESSION_ID"]?.trim() || stub?.session_id;

  const candidates = sessions.filter((s) => {
    const sid = String(s["session_id"] ?? "");
    const sandboxId = String(s["sandbox_id"] ?? "");
    const status = String(s["status"] ?? "");
    if (!sid || !/^[0-9a-f]{32}$/.test(sandboxId)) return false;
    if (status !== "running") return false;
    if (preferredSessionId) return sid === preferredSessionId;
    if (stub?.project && s["project"] && String(s["project"]) !== stub.project) return false;
    if (stub?.repository && s["repository"] && String(s["repository"]) !== stub.repository) {
      return false;
    }
    return true;
  });

  const match = candidates[0];
  if (match) {
    const resolved: ResolvedSession = {
      sessionId: String(match["session_id"]),
      sandboxId: String(match["sandbox_id"]),
      fetchedAt: Date.now(),
    };
    sessionCache.set(cacheKey, resolved);
    return resolved;
  }

  let after: string | null = null;
  let newestRunning: ResolvedSession | null = null;
  const suspendedCandidates: ResolvedSession[] = [];
  for (let page = 0; page < 20; page += 1) {
    const qs = after ? `?after=${encodeURIComponent(after)}` : "";
    const wsRes = await fetch(`${cfg.dispatcherUrl}/v1/workspaces${qs}`, {
      headers: { Authorization: `Bearer ${cfg.operatorToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!wsRes.ok) break;
    const wsBody = (await wsRes.json()) as {
      workspaces?: Array<Record<string, unknown>>;
      next_after?: string | null;
    };
    const workspaces = Array.isArray(wsBody.workspaces) ? wsBody.workspaces : [];
    for (const w of workspaces) {
      const sid = String(w["session_id"] ?? "");
      const sandboxId = String(w["sandbox_id"] ?? "");
      const status = String(w["status"] ?? "");
      if (!sid || !/^[0-9a-f]{32}$/.test(sandboxId)) continue;
      if (status !== "running" && status !== "suspended") continue;
      const repos = Array.isArray(w["repositories"]) ? w["repositories"].map(String) : [];
      if (stub?.repository && repos.length > 0 && !repos.includes(stub.repository)) continue;
      if (stub?.project && w["project"] && String(w["project"]) !== stub.project && !repos.includes(stub.project)) continue;
      const candidate: ResolvedSession = { sessionId: sid, sandboxId, fetchedAt: Date.now() };
      if (status === "running") {
        newestRunning = candidate;
      } else {
        suspendedCandidates.push(candidate);
      }
    }
    if (!wsBody.next_after) break;
    after = String(wsBody.next_after);
  }
  if (newestRunning) {
    sessionCache.set(cacheKey, newestRunning);
    lastResolvedSession = newestRunning;
    return newestRunning;
  }
  if (wakeInFlight) {
    const woken = await wakeInFlight;
    if (woken) {
      sessionCache.set(cacheKey, woken);
      return woken;
    }
  }
  const doWake = async (): Promise<ResolvedSession | null> => {
    for (const candidate of suspendedCandidates.slice(-5).reverse()) {
      if (unwakeableSandboxes.has(candidate.sandboxId)) continue;
      try {
        const wakeRes = await fetch(
          `${cfg.dispatcherUrl}/v1/sessions/${encodeURIComponent(candidate.sessionId)}/sandbox/wake`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cfg.operatorToken}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ reason: "operator_inspect" }),
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (wakeRes.ok) {
          const wakeBody = (await wakeRes.json()) as Record<string, unknown>;
          const wokenSandboxId = String(wakeBody["sandbox_id"] ?? candidate.sandboxId);
          if (/^[0-9a-f]{32}$/.test(wokenSandboxId)) {
            console.log(`[ap-sandbox] woke via HTTP session=${candidate.sessionId} sandbox=${wokenSandboxId}`);
            const resolved: ResolvedSession = {
              sessionId: candidate.sessionId,
              sandboxId: wokenSandboxId,
              fetchedAt: Date.now(),
            };
            sessionCache.set(cacheKey, resolved);
            lastResolvedSession = resolved;
            return resolved;
          }
        } else if (wakeRes.status === 409) {
          unwakeableSandboxes.add(candidate.sandboxId);
          continue;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[ap-sandbox] HTTP sandbox/wake failed session=${candidate.sessionId}: ${msg}`);
      }
      if (!NodeFS.existsSync(cfg.apBin) || cfg.apBin.endsWith("ap-noop")) continue;
      try {
        const { stdout, stderr } = await execFileAsync(
          cfg.apBin,
          ["--home", cfg.homeDir, "workspace", "wake", candidate.sessionId, candidate.sandboxId],
          { timeout: 30_000 },
        );
        const combined = `${stdout}\n${stderr}`;
        const idMatch =
          /Sandbox:\s*([0-9a-f]{32})/i.exec(combined) ??
          /\b([0-9a-f]{32})\s+running\b/i.exec(combined);
        const wokenSandboxId = idMatch?.[1];
        if (!wokenSandboxId) {
          console.error(`[ap-sandbox] could not parse woken sandbox id from output: ${combined.slice(0, 200)}`);
          continue;
        }
        console.log(`[ap-sandbox] woke session=${candidate.sessionId} sandbox=${wokenSandboxId}`);
        const resolved: ResolvedSession = {
          sessionId: candidate.sessionId,
          sandboxId: wokenSandboxId,
          fetchedAt: Date.now(),
        };
        sessionCache.set(cacheKey, resolved);
        lastResolvedSession = resolved;
        return resolved;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/409|operation_conflict/i.test(msg)) {
          unwakeableSandboxes.add(candidate.sandboxId);
        }
        console.error(`[ap-sandbox] workspace wake failed session=${candidate.sessionId} sandbox=${candidate.sandboxId}: ${msg}`);
      }
    }
    const repo = stub?.repository || stub?.project;
    if (repo && NodeFS.existsSync(cfg.apBin) && !cfg.apBin.endsWith("ap-noop")) {
      try {
        const { stdout, stderr } = await execFileAsync(
          cfg.apBin,
          ["--home", cfg.homeDir, "workspace", "start", "--github", repo],
          { timeout: 45_000 },
        );
        const combined = `${stdout}\n${stderr}`;
        const sessMatch = /Session:\s*([0-9a-f]{32})/i.exec(combined);
        const sbMatch =
          /Sandbox:\s*([0-9a-f]{32})/i.exec(combined) ??
          /\b([0-9a-f]{32})\s+running\b/i.exec(combined);
        if (sessMatch?.[1] && sbMatch?.[1]) {
          console.log(`[ap-sandbox] started fresh session=${sessMatch[1]} sandbox=${sbMatch[1]} repo=${repo}`);
          const resolved: ResolvedSession = {
            sessionId: sessMatch[1],
            sandboxId: sbMatch[1],
            fetchedAt: Date.now(),
          };
          sessionCache.set(cacheKey, resolved);
          lastResolvedSession = resolved;
          return resolved;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[ap-sandbox] workspace start failed repo=${repo}: ${msg}`);
      }
    }
    return null;
  };
  wakeInFlight = doWake().finally(() => {
    wakeInFlight = null;
  });
  return wakeInFlight;
  return null;
}

async function getOperatorMcpToken(
  cfg: AgentPlaneClientConfig,
  sessionId: string,
  sandboxId: string,
): Promise<string> {
  const key = `${sessionId}:${sandboxId}`;
  const cached = mcpTokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 30_000) {
    return cached.token;
  }

  const res = await fetch(`${cfg.brokerUrl}/v1/mcp/operator_tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.operatorToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ session_id: sessionId, sandbox_id: sandboxId, ttl_seconds: 900 }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`Broker /v1/mcp/operator_tokens failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { token?: string; expires_at?: string };
  if (!body.token) {
    throw new Error("Broker did not return an operator MCP token");
  }
  const expiresAt = body.expires_at ? Date.parse(body.expires_at) : Date.now() + 600_000;
  mcpTokenCache.set(key, { token: body.token, expiresAt });
  return body.token;
}

async function callSandboxMcpTool(
  cwd: string,
  toolName: "exec" | "read_file" | "write_file",
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const cfg = loadClientConfig();
  if (!cfg) throw new Error("Agent Plane client config unavailable");
  const session = await resolveAgentPlaneSession(cwd);
  if (!session) {
    console.error(`[ap-sandbox] no session for cwd=${cwd} tool=${toolName}`);
    throw new Error(`No running Agent Plane sandbox found for ${cwd}`);
  }
  const token = await getOperatorMcpToken(cfg, session.sessionId, session.sandboxId);

  const res = await fetch(`${cfg.mcpGatewayUrl}/mcp/sandbox`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: { sandbox_id: session.sandboxId, ...args } },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error(`[ap-sandbox] HTTP ${res.status} tool=${toolName} session=${session.sessionId} sandbox=${session.sandboxId} body=${errText.slice(0, 120)}`);
    throw new Error(`MCP gateway /mcp/sandbox returned HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const body = (await res.json()) as {
    error?: { message?: string };
    result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
  };
  if (body.error) {
    throw new Error(body.error.message ?? "MCP gateway JSON-RPC error");
  }
  const result = body.result ?? {};
  if (result.structuredContent && typeof result.structuredContent === "object") {
    if (result.isError) {
      throw new Error(String(result.structuredContent["message"] ?? result.structuredContent["error"] ?? "Sandbox tool error"));
    }
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text ?? "{}";
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as Record<string, unknown>;
}

export async function runSandboxCommand(
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  stdin?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const normCwd = NodePath.resolve(cwd).replace(/\/+$/, "");
  const mappedArgs = args.map((arg) => {
    if (arg === cwd || arg === normCwd) return "/workspace/repo";
    if (arg.startsWith(`${normCwd}/`)) return `/workspace/repo/${arg.slice(normCwd.length + 1)}`;
    if (arg.startsWith(`${cwd}/`)) return `/workspace/repo/${arg.slice(cwd.length + 1)}`;
    return arg;
  });
  const fullCmd = [command, ...mappedArgs].map(shellQuote).join(" ");
  const wrapped =
    stdin !== undefined
      ? `printf %s ${shellQuote(Buffer.from(stdin, "utf8").toString("base64"))} | base64 -d | ${fullCmd}`
      : fullCmd;
  const result = await callSandboxMcpTool(cwd, "exec", { command: wrapped, timeout_seconds: 25 });
  const rawStdout = String(result["stdout"] ?? "");
  const stdout = rawStdout.replaceAll("/workspace/repo", normCwd);
  return {
    exitCode: Number(result["exit_code"] ?? 1),
    stdout,
    stderr: String(result["stderr"] ?? ""),
  };
}

export async function readSandboxFile(
  cwd: string,
  relativePath: string,
): Promise<{ exists: boolean; contents: string; byteLength: number }> {
  const rel = normalizeSandboxPath(relativePath);
  try {
    const result = await callSandboxMcpTool(cwd, "read_file", { path: rel });
    const contents = String(result["content"] ?? "");
    return {
      exists: true,
      contents,
      byteLength: Number(result["size_bytes"] ?? Buffer.byteLength(contents, "utf8")),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/not found|no such file|enoent/i.test(msg)) {
      return { exists: false, contents: "", byteLength: 0 };
    }
    throw err;
  }
}

export async function writeSandboxFile(
  cwd: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  await callSandboxMcpTool(cwd, "write_file", { path: normalizeSandboxPath(relativePath), content: contents });
}

export async function listSandboxDirectory(
  cwd: string,
  directoryPath?: string,
): Promise<Array<{ path: string; kind: "file" | "directory"; parentPath?: string }>> {
  const rel = (directoryPath ?? "").replace(/^\/+|\/+$/g, "");
  const target = rel ? shellQuote(rel) : ".";
  const script = `find ${target} -maxdepth 1 -mindepth 1 -not -name .git -printf '%y\\t%p\\n' 2>/dev/null | sort`;
  const result = await callSandboxMcpTool(cwd, "exec", { command: script, timeout_seconds: 15 });
  const stdout = String(result["stdout"] ?? "");
  const entries: Array<{ path: string; kind: "file" | "directory"; parentPath?: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [typeChar, rawPath] = line.split("\t", 2);
    if (!rawPath) continue;
    const clean = rawPath.replace(/^\.\//, "");
    const kind: "file" | "directory" = typeChar === "d" ? "directory" : "file";
    const parent = NodePath.posix.dirname(clean);
    entries.push({
      path: clean,
      kind,
      ...(parent && parent !== "." ? { parentPath: parent } : {}),
    });
  }
  return entries;
}

export async function resolveTerminalAttachCommand(
  cwd: string,
): Promise<{ shell: string; args: string[] } | null> {
  const cfg = loadClientConfig();
  if (!cfg || !NodeFS.existsSync(cfg.apBin) || cfg.apBin.endsWith("ap-noop")) return null;
  const session = await resolveAgentPlaneSession(cwd);
  if (!session) return null;
  return {
    shell: cfg.apBin,
    args: ["--home", cfg.homeDir, "resume", session.sessionId],
  };
}
