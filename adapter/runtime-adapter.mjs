import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, open, readFile, cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 2;

function validateProvider(provider) {
  if (!provider || typeof provider.baseUrl !== "string" || typeof provider.model !== "object") {
    throw new TypeError("provider must include baseUrl and model configuration");
  }
}

function parseEnvelope(stdout) {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}

function usageFrom(envelope) {
  const usage = envelope?.usage;
  const inputTokens = Number.isFinite(usage?.input) ? usage.input : null;
  const outputTokens = Number.isFinite(usage?.output) ? usage.output : null;
  const totalTokens = Number.isFinite(usage?.total)
    ? usage.total
    : inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const amount = Number.isFinite(usage?.cost?.total) && usage.cost.total >= 0
    ? usage.cost.total
    : null;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cost: { amount, currency: amount === null ? null : "USD", status: amount === null ? "unknown" : "known" }
  };
}

function isRetryable(envelope, stderr) {
  const detail = `${envelope?.error?.message || ""} ${stderr}`.toLowerCase();
  return /\b(429|500|502|503|504)\b|rate.?limit|temporar|timeout/u.test(detail);
}

export class OpenClawRuntimeAdapter {
  constructor({
    provider,
    model,
    workspace,
    allowedTools = ["read"],
    openclawBin = "openclaw",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = 0
  }) {
    validateProvider(provider);
    if (!model || !workspace) throw new TypeError("model and workspace are required");
    if (!Array.isArray(allowedTools) || allowedTools.some((tool) => typeof tool !== "string" || !tool)) {
      throw new TypeError("allowedTools must be an array of non-empty names");
    }
    this.provider = provider;
    this.model = model;
    this.workspace = workspace;
    this.allowedTools = [...new Set(allowedTools)];
    this.openclawBin = openclawBin;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.validateLimits(timeoutMs, maxRetries);
  }

  validateLimits(timeoutMs, maxRetries) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES) {
      throw new RangeError(`maxRetries must be between 0 and ${MAX_RETRIES}`);
    }
  }

  async healthCheck({ signal } = {}) {
    const startedAt = Date.now();
    const runId = randomUUID();
    const result = await this.execute("Reply with the single word HEALTHY.", {
      runId,
      sessionId: `health-${runId}`,
      timeoutMs: Math.min(this.timeoutMs, 10_000),
      maxRetries: 0,
      signal
    });
    return { ...result, latencyMs: Date.now() - startedAt };
  }

  async run({ text, sessionId = randomUUID(), timeoutMs = this.timeoutMs, maxRetries = this.maxRetries, signal }) {
    if (typeof text !== "string" || !text.trim()) throw new TypeError("text must be a non-empty string");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new TypeError("sessionId must be a non-empty string");
    this.validateLimits(timeoutMs, maxRetries);
    return this.execute(text, { runId: randomUUID(), sessionId, timeoutMs, maxRetries, signal });
  }

  async execute(text, { runId, sessionId, timeoutMs, maxRetries, signal }) {
    const startedAt = Date.now();
    let attempts = 0;
    let latest;

    while (attempts <= maxRetries) {
      attempts += 1;
      latest = await this.invoke(text, { runId, sessionId, timeoutMs, signal });
      if (latest.status !== "error" || attempts > maxRetries || !latest.retryable || signal?.aborted) break;
    }

    return {
      contractVersion: "1",
      runId,
      sessionId,
      status: latest.status,
      output: latest.output,
      error: latest.error,
      usage: latest.usage,
      attempts,
      startedAt: new Date(startedAt).toISOString(),
      durationMs: Date.now() - startedAt
    };
  }

  async invoke(text, { runId, sessionId, timeoutMs, signal }) {
    const tempDir = await mkdtemp(join(tmpdir(), "prodino-agent-adapter-"));
    const configPath = join(tempDir, "openclaw.json");
    const runWorkspace = join(tempDir, "workspace");
    const started = Date.now();
    const config = {
      models: {
        mode: "replace",
        providers: {
          adapter: {
            baseUrl: this.provider.baseUrl,
            apiKey: this.provider.apiKey || "mock-placeholder",
            api: this.provider.api || "openai-completions",
            models: [this.provider.model]
          }
        }
      },
      agents: { defaults: { model: { primary: `adapter/${this.model}` }, workspace: runWorkspace, contextInjection: "never", compaction: { memoryFlush: { enabled: false } } } },
      tools: {
        profile: "coding",
        allow: this.allowedTools,
        deny: ["exec", "process", "code_execution", "browser", "web_search", "web_fetch",
          "write", "edit", "apply_patch", "group:memory", "group:sessions", "group:github",
          "group:web", "group:ui", "group:messaging", "group:nodes", "group:plugins", "message", "gateway"]
      },
      telemetry: { enabled: false }, update: { checkOnStart: false }
    };

    try {
      await mkdir(runWorkspace, { mode: 0o700 });
      await cp(this.workspace, runWorkspace, { recursive: true });
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
      const args = ["agent", "exec", text, "--config", configPath, "--cwd", runWorkspace,
        "--model", `adapter/${this.model}`, "--json", "--timeout", String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      ];
      const { code, signal: childSignal, timedOut, cancelled } = await this.spawn(args, timeoutMs, signal, tempDir, runWorkspace);
      const stdout = await readFile(join(tempDir, "stdout.log"), "utf8");
      const stderr = await readFile(join(tempDir, "stderr.log"), "utf8");
      const envelope = parseEnvelope(stdout);
      const status = cancelled ? "cancelled" : timedOut || envelope?.status === "timeout" ? "timeout" :
        envelope?.status === "ok" && code === 0 ? "succeeded" : "error";
      const final = envelope?.final;
      let output = final ?? null;
      if (typeof final === "string") {
        try { output = JSON.parse(final); } catch { output = final; }
      }
      const error = status === "error" ? {
        code: envelope?.error?.kind || (childSignal ? "process_signal" : "provider_error"),
        message: envelope?.error?.message || stderr.trim().slice(-1000) || `OpenClaw exited with code ${code}`
      } : status === "timeout" ? { code: "timeout", message: "Run exceeded its time limit" } : null;
      return {
        status, output, error, usage: usageFrom(envelope), retryable: status === "error" && isRetryable(envelope, stderr),
        elapsedMs: Date.now() - started
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async spawn(args, timeoutMs, signal, isolatedHome, runWorkspace = this.workspace) {
    const outPath = join(isolatedHome, "stdout.log");
    const errPath = join(isolatedHome, "stderr.log");
    const out = await open(outPath, "w+", 0o600);
    const err = await open(errPath, "w+", 0o600);
    try { return await new Promise((resolve) => {
      const child = spawn(this.openclawBin, args, {
        cwd: runWorkspace,
        env: { PATH: process.env.PATH, HOME: isolatedHome, TMPDIR: isolatedHome, OPENCLAW_NO_AUTO_UPDATE: "1", DO_NOT_TRACK: "1" },
        stdio: ["ignore", out.fd, err.fd],
        detached: process.platform !== "win32"
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let cancelled = false;
      let finished = false;
      const timer = setTimeout(() => { timedOut = true; stop("SIGTERM"); }, timeoutMs);
      const onAbort = () => { cancelled = true; stop("SIGTERM"); };
      signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (error) => finish({ code: null, signal: null, error }));
      child.once("close", (code, childSignal) => finish({ code, signal: childSignal }));

      function stop(sig) {
        try { if (process.platform !== "win32") process.kill(-child.pid, sig); else child.kill(sig); } catch { /* already stopped */ }
      }
      function finish(result) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ ...result, stdout, stderr, timedOut, cancelled });
      }
    });
    } finally { await out.close(); await err.close(); }
  }
}
