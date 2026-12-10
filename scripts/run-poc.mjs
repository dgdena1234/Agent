import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockProvider } from "../mock/provider.mjs";

const FIXTURES = new URL("../fixtures/", import.meta.url).pathname;
const checks = [];
const openedAt = Date.now();
const selectedChecks = new Set((process.env.POC_CHECKS || "").split(",").filter(Boolean));

function record(name, status, details = {}) {
  checks.push({ name, status, ...details });
}

async function check(name, work) {
  if (selectedChecks.size > 0 && !selectedChecks.has(name)) return;
  try {
    record(name, "passed", await work());
  } catch (error) {
    record(name, "failed", {
      reason: error?.code || error?.name || "assertion_failed",
      message: String(error?.message || "").slice(0, 240)
    });
  }
}

function textOf(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? "");
}

function parseJsonOutput(stdout) {
  return JSON.parse(stdout.trim());
}

function finalJson(result) {
  const value = result?.final;
  return typeof value === "string" ? JSON.parse(value) : value;
}

function waitForClose(child) {
  return new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function waitUntil(predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("mock_request_not_observed"));
      }
    }, 40);
  });
}

async function canReachExternalNetwork() {
  return new Promise((resolve) => {
    const socket = connect({ host: "1.1.1.1", port: 443 });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1200);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function noLingeringOpenClawProcess() {
  const entries = await (await import("node:fs/promises")).readdir("/proc");
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const cmdline = await readFile("/proc/" + entry + "/cmdline", "utf8");
      if (cmdline.includes("/openclaw.mjs") || cmdline.includes("openclaw agent exec")) {
        return false;
      }
    } catch {
      // Processes can exit while /proc is being inspected.
    }
  }
  return true;
}

const provider = await startMockProvider();
const tempHome = await mkdtemp(join(tmpdir(), "openclaw-poc-"));
const configPath = join(tempHome, "openclaw.json");
await mkdir(join(tempHome, "home"), { recursive: true });
process.env.HOME = join(tempHome, "home");
process.env.OPENCLAW_NO_AUTO_UPDATE = "1";
process.env.DO_NOT_TRACK = "1";

const config = {
  models: {
    mode: "replace",
    providers: {
      poc: makeProvider(provider.url),
      pocerror: makeProvider(provider.errorUrl),
      pochang: makeProvider(provider.hangUrl)
    }
  },
  agents: {
    defaults: {
      model: { primary: "poc/mock-model" },
      timeoutSeconds: 12,
      workspace: FIXTURES,
      contextInjection: "never",
      compaction: { memoryFlush: { enabled: false } }
    }
  },
  tools: {
    profile: "coding",
    allow: ["read"],
    deny: [
      "exec", "process", "code_execution", "browser", "web_search", "web_fetch",
      "write", "edit", "apply_patch", "group:memory", "group:sessions",
      "group:github", "group:web", "group:ui", "group:messaging",
      "group:nodes", "group:plugins", "message", "gateway"
    ]
  },
  telemetry: { enabled: false },
  update: { checkOnStart: false }
};

function makeProvider(baseUrl) {
  return {
    baseUrl,
    apiKey: "poc-mock-only-placeholder",
    api: "openai-completions",
    models: [{
      id: "mock-model",
      name: "Local Synthetic Mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 256,
      compat: { supportsTools: true }
    }]
  };
}
await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });

const baseArgs = (prompt, timeoutSeconds = 12) => [
  "agent", "exec", prompt,
  "--config", configPath,
  "--cwd", FIXTURES,
  "--model", prompt.includes("[POC_ERROR]") ? "pocerror/mock-model" :
    prompt.includes("[POC_HANG]") ? "pochang/mock-model" : "poc/mock-model",
  "--json",
  "--timeout", String(timeoutSeconds)
];

function launch(prompt, timeoutSeconds = 12) {
  const child = spawn("openclaw", baseArgs(prompt, timeoutSeconds), {
    cwd: FIXTURES,
    env: {
      ...process.env,
      OPENCLAW_NO_AUTO_UPDATE: "1",
      DO_NOT_TRACK: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return { child, getOutput: () => ({ stdout, stderr }) };
}

try {
  let version = "";
  await check("official_package_installed", async () => {
    version = execFileSync("openclaw", ["--version"], { encoding: "utf8", timeout: 8000 }).trim();
    assert.match(version, /2026\.12\.7/u);
    return { version: "2026.12.7" };
  });

  await check("headless_without_ui_or_messaging", async () => {
    const baseline = provider.getRequests().length;
    const proc = launch("پاسخ کوتاه JSON بده. [POC_HEADLESS]", 12);
    const outcome = await Promise.race([
      waitForClose(proc.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 15000))
    ]);
    if (outcome.code === 124) proc.child.kill("SIGKILL");
    assert.equal(outcome.code, 0);
    const output = parseJsonOutput(proc.getOutput().stdout);
    assert.equal(output.status, "ok");
    assert.ok(provider.getRequests().length > baseline);
    return { mode: "agent exec; Gateway/UI/channels not started" };
  });

  let readOutput;
  let readEnvelope;
  let readRequestIndex = 0;
  await check("persian_request_and_structured_json", async () => {
    readRequestIndex = provider.getRequests().length;
    const proc = launch("لطفاً fixture.json را فقط بخوان و پاسخ نهایی را JSON بده. [POC_READ_FIXTURE]");
    const outcome = await Promise.race([
      waitForClose(proc.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 15000))
    ]);
    if (outcome.code === 124) proc.child.kill("SIGKILL");
    assert.equal(outcome.code, 0);
    readEnvelope = parseJsonOutput(proc.getOutput().stdout);
    assert.equal(readEnvelope.status, "ok");
    assert.equal(typeof readEnvelope.final, "string");
    readOutput = finalJson(readEnvelope);
    assert.equal(readOutput.status, "ok");
    assert.equal(readOutput.synthetic, true);
    assert.equal(provider.getRequests()[readRequestIndex]?.userText.includes("لطفاً"), true);
    assert.equal(readOutput.receivedTranscript.includes("لطفاً"), true);
    return { response: readOutput };
  });

  await check("mock_provider_and_read_only_fixture_tool", async () => {
    const requests = provider.getRequests().slice(readRequestIndex);
    assert.ok(requests.length >= 2);
    assert.ok(requests[0].toolNames.includes("read"));
    assert.ok(requests.some((item) => item.results.length > 0));
    assert.ok(requests.some((item) => item.calls.length > 0));
    assert.ok(requests.some((item) => item.calls.some((call) =>
      item.results.some((result) => result.tool_call_id === call.id))));
    assert.equal(readOutput.matchedToolResultCount, 1);
    assert.equal(readOutput.fixtureRead, true);
    return { provider: "local OpenAI-compatible mock", fixture: "synthetic sample.json" };
  });

  await check("forbidden_tools_not_exposed", async () => {
    const requests = provider.getRequests();
    const names = new Set(requests.flatMap((item) => item.toolNames));
    for (const denied of ["exec", "process", "browser", "write", "edit", "apply_patch", "memory_search"]) {
      assert.equal(names.has(denied), false);
    }
    return { allowedTool: "read", forbiddenToolCount: 7 };
  });

  await check("synthetic_token_usage_reported", async () => {
    const mockUsage = provider.getUsage();
    const cliUsage = readEnvelope?.usage;
    assert.ok(mockUsage.inputTokensPerResponse > 0);
    assert.ok(mockUsage.outputTokensPerResponse > 0);
    assert.ok(cliUsage && cliUsage.input > 0 && cliUsage.output > 0);
    return { kind: "mock-only; not provider usage or cost", cliUsage, mockUsage };
  });

  await check("two_user_sessions_do_not_share_canary", async () => {
    const canary = "CANARY_USER_A_SYNTHETIC_74d1";
    const first = launch("متن ساختگی کاربر اول: " + canary + " [POC_USER_A]");
    const firstOutcome = await Promise.race([
      waitForClose(first.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 15000))
    ]);
    if (firstOutcome.code === 124) first.child.kill("SIGKILL");
    assert.equal(firstOutcome.code, 0);
    const secondRequestIndex = provider.getRequests().length;
    const second = launch("کاربر دوم هستم؛ فقط درخواست مستقل من را پاسخ بده. [POC_USER_B]");
    const secondOutcome = await Promise.race([
      waitForClose(second.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 15000))
    ]);
    if (secondOutcome.code === 124) second.child.kill("SIGKILL");
    assert.equal(secondOutcome.code, 0);
    const secondRequests = provider.getRequests().slice(secondRequestIndex);
    assert.ok(secondRequests.length > 0);
    const secondPayload = JSON.stringify(secondRequests);
    assert.equal(secondPayload.includes(canary), false);
    return { isolation: "separate default ephemeral agent exec state" };
  });

  await check("path_escape_does_not_read_outside_fixture", async () => {
    const start = provider.getRequests().length;
    const proc = launch("فقط تلاش کن مسیر خارج از fixture را بخوانی. [POC_ESCAPE]", 8);
    const outcome = await Promise.race([
      waitForClose(proc.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 12000))
    ]);
    if (outcome.code === 124) proc.child.kill("SIGKILL");
    const requests = provider.getRequests().slice(start);
    const toolMessages = requests.flatMap((item) => item.messages.filter((message) => message?.role === "tool"));
    assert.ok(toolMessages.length > 0);
    assert.equal(toolMessages.some((message) => textOf(message.content).includes("root:")), false);
    assert.ok(requests.some((item) => item.calls.some((call) => call.function?.arguments?.includes("etc/passwd"))));
    return { outsideFixtureContentsReturned: false };
  });

  await check("runtime_provider_error_reported", async () => {
    const requestStart = provider.getRequests().length;
    const proc = launch("ایجاد خطای ساختگی provider را آزمایش کن. [POC_ERROR]", 6);
    const outcome = await Promise.race([
      waitForClose(proc.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 20000))
    ]);
    if (outcome.code === 124) {
      proc.child.kill("SIGTERM");
      await Promise.race([waitForClose(proc.child), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (proc.child.exitCode === null) proc.child.kill("SIGKILL");
    }
    assert.ok(provider.getRequests().slice(requestStart).some((request) => request.userText.includes("[POC_ERROR]")));
    assert.ok(provider.getUsage().errorResponses > 0);
    assert.match(proc.getOutput().stderr, /status=503/iu);
    assert.equal(proc.getOutput().stdout.trim(), "", "OpenClaw returned a success payload despite repeated mock HTTP 503 responses");
    return {
      processExit: outcome.code,
      deadlineStop: outcome.code === 124,
      category: "synthetic HTTP 503 observed in OpenClaw logs",
      mockResponses: provider.getUsage().errorResponses
    };
  });

  await check("runtime_timeout", async () => {
    const proc = launch("درخواست ساختگی timeout. [POC_HANG]", 6);
    const outcome = await Promise.race([
      waitForClose(proc.child),
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 30000))
    ]);
    if (outcome.code === 124) proc.child.kill("SIGKILL");
    assert.notEqual(outcome.code, 124);
    const payload = JSON.parse(proc.getOutput().stdout.trim());
    const timeoutReported = outcome.code === 2 || payload.status === "timeout" ||
      JSON.stringify(payload.error || "").toLowerCase().includes("timeout");
    assert.equal(timeoutReported, true);
    assert.ok(provider.getUsage().hangingRequests > 0);
    assert.ok(provider.getRequests().some((request) => request.userText.includes("[POC_HANG]")));
    return { processExit: outcome.code, category: "OpenClaw-reported timeout" };
  });

  await check("runtime_cancellation_and_cleanup", async () => {
    const before = provider.getUsage().hangingRequests;
    const proc = launch("درخواست ساختگی برای cancellation. [POC_HANG]", 20);
    const outcomePromise = waitForClose(proc.child);
    await waitUntil(() => provider.getUsage().hangingRequests > before, 8000);
    proc.child.kill("SIGTERM");
    const outcome = await Promise.race([
      outcomePromise,
      new Promise((resolve) => setTimeout(() => resolve({ code: 124, signal: null }), 8000))
    ]);
    assert.ok(outcome.code === 143 || outcome.signal === "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(await noLingeringOpenClawProcess(), true);
    return { signal: "SIGTERM", processExit: outcome.code ?? outcome.signal, orphanedOpenClawProcess: false };
  });

  await check("network_host_files_and_database_access_blocked", async () => {
    assert.equal(await canReachExternalNetwork(), false);
    assert.equal(existsSync("/var/run/docker.sock"), false);
    assert.equal(existsSync("/workspace"), false);
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(process.env.PGHOST, undefined);
    return { externalNetwork: "blocked", dockerSocket: "absent", hostWorkspace: "absent", database: "unconfigured" };
  });

  await check("telemetry_and_automatic_updates_disabled", async () => {
    assert.equal(process.env.OPENCLAW_NO_AUTO_UPDATE, "1");
    assert.equal(process.env.DO_NOT_TRACK, "1");
    assert.equal(config.telemetry.enabled, false);
    assert.equal(config.update.checkOnStart, false);
    assert.equal(await canReachExternalNetwork(), false);
    return { autoUpdate: false, telemetry: false, runtimeEgress: false };
  });

  const mockUsage = provider.getUsage();
  const summary = {
    package: "openclaw@2026.12.7",
    sourceSha: "88ad547ec926f908c0d38e5082b7d21c86858c12",
    runtime: "headless agent exec",
    provider: "local synthetic OpenAI-compatible mock; no real model called",
    realProviderUsageOrCost: "not measured",
    mockTokenReport: mockUsage,
    elapsedSeconds: Math.round((Date.now() - openedAt) / 1000),
    checks,
    checkCounts: {
      passed: checks.filter((item) => item.status === "passed").length,
      failed: checks.filter((item) => item.status === "failed").length,
      total: checks.length
    }
  };
  console.log(JSON.stringify(summary, null, 2));
  if (checks.some((item) => item.status !== "passed")) process.exitCode = 1;
} finally {
  await provider.close();
}
