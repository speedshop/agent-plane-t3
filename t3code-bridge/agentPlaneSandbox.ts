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
const negativeCache = new Map<string, number>();
const inFlightResolutions = new Map<string, Promise<ResolvedSession | null>>();
const mcpTokenCache = new Map<string, CachedMcpToken>();
const unwakeableSandboxes = new Map<string, number>();
const wakeInFlightByKey = new Map<string, Promise<ResolvedSession | null>>();
let lastResolvedSession: ResolvedSession | null = null;
const SESSION_CACHE_TTL_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 15_000;
const UNWAKEABLE_TTL_MS = 60_000;

function isUnwakeable(sandboxId: string): boolean {
  const until = unwakeableSandboxes.get(sandboxId);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    unwakeableSandboxes.delete(sandboxId);
    return false;
  }
  return true;
}

function markUnwakeable(sandboxId: string): void {
  unwakeableSandboxes.set(sandboxId, Date.now() + UNWAKEABLE_TTL_MS);
}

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

export class AgentPlaneSandboxUnavailableError extends Error {
  readonly _tag = "AgentPlaneSandboxUnavailableError";
  readonly code: "no_running_sandbox" | "sandbox_conflict";

  constructor(message: string, code: "no_running_sandbox" | "sandbox_conflict") {
    super(message);
    this.name = "AgentPlaneSandboxUnavailableError";
    this.code = code;
  }
}

function isSandboxConflictMessage(msg: string): boolean {
  return /\b(?:HTTP\s+409|status\s+409|409)\b|operation_conflict|sandbox\s+(?:is\s+)?(?:suspended|not\s+running|stopped|unavailable)|no\s+running\s+agent\s+plane\s+sandbox/i.test(
    msg,
  );
}

function isMissingForgeCredentialMessage(msg: string): boolean {
  return /No GitHub credential on the server|GitHub is not authenticated|GitHub has no working credential/i.test(
    msg,
  );
}

export function isAgentPlaneSandboxUnavailableError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current == null || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof AgentPlaneSandboxUnavailableError) return true;
    if (typeof current === "string") {
      if (isSandboxConflictMessage(current)) return true;
      continue;
    }
    if (typeof current === "object") {
      const obj = current as Record<string, unknown>;
      if (obj["_tag"] === "AgentPlaneSandboxUnavailableError") return true;
      if (typeof obj["message"] === "string" && isSandboxConflictMessage(obj["message"])) {
        return true;
      }
      if (typeof obj["detail"] === "string" && isSandboxConflictMessage(obj["detail"])) {
        return true;
      }
      if ("cause" in obj && obj["cause"] !== undefined) queue.push(obj["cause"]);
      if ("error" in obj && obj["error"] !== undefined) queue.push(obj["error"]);
      if ("defect" in obj && obj["defect"] !== undefined) queue.push(obj["defect"]);
    }
  }
  return false;
}

export function isMissingForgeCredentialError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current == null || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === "string") {
      if (isMissingForgeCredentialMessage(current)) return true;
      continue;
    }
    if (typeof current === "object") {
      const obj = current as Record<string, unknown>;
      if (
        obj["_tag"] === "PullRequestUnavailableError" &&
        (obj["reason"] === "cli-missing" || obj["reason"] === "cli-unauthenticated")
      ) {
        return true;
      }
      if (
        obj["_tag"] === "GitHubCliMissingError" ||
        obj["_tag"] === "GitHubNotSignedInError" ||
        obj["_tag"] === "GitHubApiAuthenticationError"
      ) {
        return true;
      }
      if (obj["reason"] === "missing-tool" || obj["reason"] === "unauthenticated") {
        return true;
      }
      if (typeof obj["message"] === "string" && isMissingForgeCredentialMessage(obj["message"])) {
        return true;
      }
      if (typeof obj["detail"] === "string" && isMissingForgeCredentialMessage(obj["detail"])) {
        return true;
      }
      if (
        typeof obj["requirement"] === "string" &&
        isMissingForgeCredentialMessage(obj["requirement"])
      ) {
        return true;
      }
      if ("cause" in obj && obj["cause"] !== undefined) queue.push(obj["cause"]);
      if ("error" in obj && obj["error"] !== undefined) queue.push(obj["error"]);
      if ("defect" in obj && obj["defect"] !== undefined) queue.push(obj["defect"]);
    }
  }
  return false;
}

function invalidateSessionCache(cwd: string, session?: ResolvedSession): void {
  const cacheKey = NodePath.resolve(cwd);
  sessionCache.delete(cacheKey);
  negativeCache.delete(`${cacheKey}:wake`);
  negativeCache.delete(`${cacheKey}:nowake`);
  if (session) {
    mcpTokenCache.delete(`${session.sessionId}:${session.sandboxId}`);
    if (lastResolvedSession?.sandboxId === session.sandboxId) {
      lastResolvedSession = null;
    }
  }
}

export async function resolveAgentPlaneSession(
  cwd: string,
  options?: { readonly allowWake?: boolean },
): Promise<ResolvedSession | null> {
  const allowWake = options?.allowWake ?? true;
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

  if (!stub && isAgentPlaneSandboxPath(cwd)) {
    return null;
  }

  const flightKey = `${cacheKey}:${allowWake ? "wake" : "nowake"}`;
  const negUntil = negativeCache.get(flightKey);
  if (negUntil !== undefined) {
    if (Date.now() < negUntil) return null;
    negativeCache.delete(flightKey);
  }
  const existing = inFlightResolutions.get(flightKey);
  if (existing) return existing;

  const promise = resolveAgentPlaneSessionUncached(cwd, cacheKey, stub, cfg, allowWake)
    .then((resolved) => {
      if (resolved) {
        negativeCache.delete(`${cacheKey}:wake`);
        negativeCache.delete(`${cacheKey}:nowake`);
      } else {
        negativeCache.set(flightKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
      }
      return resolved;
    })
    .finally(() => {
      inFlightResolutions.delete(flightKey);
    });
  inFlightResolutions.set(flightKey, promise);
  return promise;
}

async function resolveAgentPlaneSessionUncached(
  cwd: string,
  cacheKey: string,
  stub: AgentPlaneStubMeta | null,
  cfg: AgentPlaneClientConfig,
  allowWake: boolean,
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
  if (!allowWake) {
    return null;
  }
  const existingWake = wakeInFlightByKey.get(cacheKey);
  if (existingWake) {
    return existingWake;
  }
  const doWake = async (): Promise<ResolvedSession | null> => {
    for (const candidate of suspendedCandidates.slice(-5).reverse()) {
      if (isUnwakeable(candidate.sandboxId)) continue;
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
          markUnwakeable(candidate.sandboxId);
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
          markUnwakeable(candidate.sandboxId);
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
  const wakePromise = doWake().finally(() => {
    wakeInFlightByKey.delete(cacheKey);
  });
  wakeInFlightByKey.set(cacheKey, wakePromise);
  return wakePromise;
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
  options?: { readonly allowWake?: boolean; readonly retried?: boolean },
): Promise<Record<string, unknown>> {
  const allowWake = options?.allowWake ?? true;
  const retried = options?.retried ?? false;
  const cfg = loadClientConfig();
  if (!cfg) throw new Error("Agent Plane client config unavailable");
  const session = await resolveAgentPlaneSession(cwd, { allowWake });
  if (!session) {
    if (allowWake) {
      console.error(`[ap-sandbox] no session for cwd=${cwd} tool=${toolName}`);
    }
    throw new AgentPlaneSandboxUnavailableError(
      `No running Agent Plane sandbox found for ${cwd}`,
      "no_running_sandbox",
    );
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
    if (res.status === 409 || isSandboxConflictMessage(errText)) {
      invalidateSessionCache(cwd, session);
      if (allowWake && !retried) {
        return callSandboxMcpTool(cwd, toolName, args, { allowWake: true, retried: true });
      }
      throw new AgentPlaneSandboxUnavailableError(
        `MCP gateway /mcp/sandbox returned HTTP ${res.status}: ${errText.slice(0, 200)}`,
        "sandbox_conflict",
      );
    }
    console.error(`[ap-sandbox] HTTP ${res.status} tool=${toolName} session=${session.sessionId} sandbox=${session.sandboxId} body=${errText.slice(0, 120)}`);
    throw new Error(`MCP gateway /mcp/sandbox returned HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const body = (await res.json()) as {
    error?: { message?: string };
    result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
  };
  if (body.error) {
    const errMsg = body.error.message ?? "MCP gateway JSON-RPC error";
    if (isSandboxConflictMessage(errMsg)) {
      invalidateSessionCache(cwd, session);
      if (allowWake && !retried) {
        return callSandboxMcpTool(cwd, toolName, args, { allowWake: true, retried: true });
      }
      throw new AgentPlaneSandboxUnavailableError(errMsg, "sandbox_conflict");
    }
    throw new Error(errMsg);
  }
  const result = body.result ?? {};
  if (result.structuredContent && typeof result.structuredContent === "object") {
    if (result.isError) {
      const errMsg = String(
        result.structuredContent["message"] ?? result.structuredContent["error"] ?? "Sandbox tool error",
      );
      if (isSandboxConflictMessage(errMsg)) {
        invalidateSessionCache(cwd, session);
        if (allowWake && !retried) {
          return callSandboxMcpTool(cwd, toolName, args, { allowWake: true, retried: true });
        }
        throw new AgentPlaneSandboxUnavailableError(errMsg, "sandbox_conflict");
      }
      throw new Error(errMsg);
    }
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text ?? "{}";
  if (result.isError) {
    if (isSandboxConflictMessage(text)) {
      invalidateSessionCache(cwd, session);
      if (allowWake && !retried) {
        return callSandboxMcpTool(cwd, toolName, args, { allowWake: true, retried: true });
      }
      throw new AgentPlaneSandboxUnavailableError(text, "sandbox_conflict");
    }
    throw new Error(text);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export async function runSandboxCommand(
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  stdin?: string,
  options?: { readonly allowWake?: boolean },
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
  const result = await callSandboxMcpTool(cwd, "exec", { command: wrapped, timeout_seconds: 25 }, options);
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

const CATALOG_SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const CATALOG_GITHUB_URL_RE = /(?:github\.com[/:])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

export interface SyncedCatalogProject {
  readonly name: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly template?: string;
}

function extractCatalogGithubSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(CATALOG_GITHUB_URL_RE);
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2];
    if (
      owner &&
      repo &&
      CATALOG_SAFE_SEGMENT.test(owner) &&
      CATALOG_SAFE_SEGMENT.test(repo) &&
      owner !== "." &&
      owner !== ".." &&
      repo !== "." &&
      repo !== ".."
    ) {
      return `${owner}/${repo}`;
    }
    return null;
  }

  const parts = trimmed.split("/");
  if (
    parts.length === 2 &&
    CATALOG_SAFE_SEGMENT.test(parts[0]!) &&
    CATALOG_SAFE_SEGMENT.test(parts[1]!) &&
    parts[0] !== "." &&
    parts[0] !== ".." &&
    parts[1] !== "." &&
    parts[1] !== ".."
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return null;
}

function catalogProjectDirSlug(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (
    parts.length > 2 ||
    parts.some((part) => !CATALOG_SAFE_SEGMENT.test(part) || part === "." || part === "..")
  ) {
    return null;
  }
  return trimmed;
}

function pruneStaleCatalogProjectStubs(
  resolvedProjectsRoot: string,
  expectedDirs: ReadonlySet<string>,
): void {
  const visit = (dir: string, depth: number) => {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const child = NodePath.resolve(dir, entry.name);
      if (!child.startsWith(resolvedProjectsRoot + NodePath.sep)) continue;
      if (depth < 2) {
        visit(child, depth + 1);
      }

      if (expectedDirs.has(child)) continue;

      let childEntries: NodeFS.Dirent[];
      try {
        childEntries = NodeFS.readdirSync(child, { withFileTypes: true });
      } catch {
        continue;
      }

      if (
        childEntries.length === 1 &&
        childEntries[0]!.isFile() &&
        childEntries[0]!.name === ".agent-plane.json"
      ) {
        try {
          NodeFS.unlinkSync(NodePath.join(child, ".agent-plane.json"));
          NodeFS.rmdirSync(child);
        } catch {
          // Ignore races with concurrent readers/writers.
        }
      } else if (childEntries.length === 0) {
        try {
          NodeFS.rmdirSync(child);
        } catch {
          // Ignore non-empty or concurrent changes.
        }
      }
    }
  };

  visit(resolvedProjectsRoot, 1);
}

export async function syncAgentPlaneCatalogProjects(
  baseDir: string,
): Promise<SyncedCatalogProject[]> {
  const cfg = loadClientConfig();
  if (!cfg) return [];

  const response = await fetch(`${cfg.dispatcherUrl}/v1/projects`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${cfg.operatorToken}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Dispatcher /v1/projects returned HTTP ${response.status}`);
  }
  const body = (await response.json()) as { projects?: unknown };
  if (!Array.isArray(body?.projects)) {
    throw new Error("Dispatcher /v1/projects returned a malformed payload");
  }

  const projectsRoot = NodePath.join(baseDir, "projects");
  NodeFS.mkdirSync(projectsRoot, { recursive: true });
  const resolvedProjectsRoot = NodePath.resolve(projectsRoot);
  const synced: SyncedCatalogProject[] = [];
  const expectedDirs = new Set<string>();

  for (const rawProject of body.projects) {
    if (!rawProject || typeof rawProject !== "object") continue;
    const project = rawProject as Record<string, unknown>;
    const name = typeof project["name"] === "string" ? project["name"].trim() : "";
    const dirSlug = catalogProjectDirSlug(name);
    if (!dirSlug) continue;

    const target = NodePath.resolve(projectsRoot, dirSlug);
    if (!target.startsWith(resolvedProjectsRoot + NodePath.sep)) continue;

    const repoCandidates: unknown[] = [
      project["repository"],
      ...(Array.isArray(project["repositories"])
        ? project["repositories"].map((r) =>
            typeof r === "string"
              ? r
              : r && typeof r === "object"
                ? (r as Record<string, unknown>)["url"]
                : null,
          )
        : []),
    ];
    let primaryRepo: string | undefined;
    for (const candidate of repoCandidates) {
      const slug = extractCatalogGithubSlug(candidate);
      if (slug) {
        primaryRepo = slug;
        break;
      }
    }

    const rawTitle = typeof project["title"] === "string" ? project["title"].trim() : "";
    const title = rawTitle || name;
    const template =
      typeof project["default_template"] === "string" && project["default_template"].trim()
        ? project["default_template"].trim()
        : undefined;

    NodeFS.mkdirSync(target, { recursive: true });
    const meta: Record<string, string> = { project: name };
    if (rawTitle) meta["title"] = rawTitle;
    if (primaryRepo) meta["repository"] = primaryRepo;
    if (template) meta["template"] = template;

    const markerPath = NodePath.join(target, ".agent-plane.json");
    const serialized = `${JSON.stringify(meta, null, 2)}\n`;
    let current: string | null = null;
    try {
      if (NodeFS.existsSync(markerPath)) {
        current = NodeFS.readFileSync(markerPath, "utf8");
      }
    } catch {
      current = null;
    }
    if (current !== serialized) {
      NodeFS.writeFileSync(markerPath, serialized, "utf8");
    }

    expectedDirs.add(target);
    synced.push({
      name,
      title,
      workspaceRoot: target,
      ...(primaryRepo ? { repository: primaryRepo } : {}),
      ...(template ? { template } : {}),
    });
  }

  pruneStaleCatalogProjectStubs(resolvedProjectsRoot, expectedDirs);
  return synced;
}
