import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import express from "express";
import httpProxy from "http-proxy";
import * as tar from "tar";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Fly.io injects PORT via internal_port in fly.toml (default 3000 for our setup).
const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);

const STATE_DIR =
  process.env.OPENCLAW_STATE_DIR?.trim() ||
  path.join(os.homedir(), ".openclaw");

const WORKSPACE_DIR =
  process.env.OPENCLAW_WORKSPACE_DIR?.trim() ||
  path.join(STATE_DIR, "workspace");

// Protect /setup with a user-provided password (set via `fly secrets set`).
const SETUP_PASSWORD = process.env.SETUP_PASSWORD?.trim();

// Gateway admin token — stable across restarts.
function resolveGatewayToken() {
  const envTok = process.env.OPENCLAW_GATEWAY_TOKEN?.trim();
  if (envTok) return envTok;

  const tokenPath = path.join(STATE_DIR, "gateway.token");
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing) return existing;
  } catch {
    // ignore
  }

  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(tokenPath, generated, { encoding: "utf8", mode: 0o600 });
  } catch {
    // best-effort
  }
  return generated;
}

const OPENCLAW_GATEWAY_TOKEN = resolveGatewayToken();
process.env.OPENCLAW_GATEWAY_TOKEN = OPENCLAW_GATEWAY_TOKEN;

// Internal gateway (CLI WebSocket connections).
const INTERNAL_GATEWAY_PORT = Number.parseInt(process.env.INTERNAL_GATEWAY_PORT ?? "18789", 10);
const INTERNAL_GATEWAY_HOST = process.env.INTERNAL_GATEWAY_HOST ?? "127.0.0.1";
const GATEWAY_TARGET = `http://${INTERNAL_GATEWAY_HOST}:${INTERNAL_GATEWAY_PORT}`;

// Browser Control UI server (dashboard + browser-friendly auth).
const INTERNAL_CONTROL_PORT = Number.parseInt(process.env.INTERNAL_CONTROL_PORT ?? "18791", 10);
const CONTROL_TARGET = `http://${INTERNAL_GATEWAY_HOST}:${INTERNAL_CONTROL_PORT}`;

// OpenClaw CLI entry point.
const OPENCLAW_ENTRY = process.env.OPENCLAW_ENTRY?.trim() || "/openclaw/dist/entry.js";
const OPENCLAW_NODE = process.env.OPENCLAW_NODE?.trim() || "node";

function clawArgs(args) {
  return [OPENCLAW_ENTRY, ...args];
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function resolveConfigCandidates() {
  const explicit = process.env.OPENCLAW_CONFIG_PATH?.trim();
  if (explicit) return [explicit];
  return [path.join(STATE_DIR, "openclaw.json")];
}

function configPath() {
  const candidates = resolveConfigCandidates();
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return candidates[0] || path.join(STATE_DIR, "openclaw.json");
}

function isConfigured() {
  try {
    return resolveConfigCandidates().some((c) => fs.existsSync(c));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Gateway process management
// ---------------------------------------------------------------------------

let gatewayProc = null;
let gatewayStarting = null;
let lastGatewayError = null;
let lastGatewayExit = null;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForGatewayReady(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${GATEWAY_TARGET}/`, { method: "GET" });
      if (res) return true;
    } catch {
      // not ready
    }
    await sleep(250);
  }
  return false;
}

async function startGateway() {
  if (gatewayProc) return;
  if (!isConfigured()) throw new Error("Gateway cannot start: not configured");

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

  // Ensure allowedOrigins is set every time the gateway starts
  const flyAppName = process.env.FLY_APP_NAME?.trim();
  const origins = ["*"];
  if (flyAppName) origins.push(`https://${flyAppName}.fly.dev`);
  await runCmd(
    OPENCLAW_NODE,
    clawArgs(["config", "set", "--json", "gateway.controlUi.allowedOrigins", JSON.stringify(origins)]),
  );

  const args = [
    "gateway",
    "run",
    "--bind", "loopback",
    "--port", String(INTERNAL_GATEWAY_PORT),
    "--auth", "trusted-proxy",
  ];

  gatewayProc = childProcess.spawn(OPENCLAW_NODE, clawArgs(args), {
    stdio: "inherit",
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: STATE_DIR,
      OPENCLAW_WORKSPACE_DIR: WORKSPACE_DIR,
    },
  });

  gatewayProc.on("error", (err) => {
    const msg = `[gateway] spawn error: ${String(err)}`;
    console.error(msg);
    lastGatewayError = msg;
    gatewayProc = null;
  });

  gatewayProc.on("exit", (code, signal) => {
    const msg = `[gateway] exited code=${code} signal=${signal}`;
    console.error(msg);
    lastGatewayExit = { code, signal, at: new Date().toISOString() };
    gatewayProc = null;
  });
}

async function ensureGatewayRunning() {
  if (!isConfigured()) return { ok: false, reason: "not configured" };
  if (gatewayProc) return { ok: true };
  if (!gatewayStarting) {
    gatewayStarting = (async () => {
      try {
        lastGatewayError = null;
        await startGateway();
        const ready = await waitForGatewayReady({ timeoutMs: 20_000 });
        if (!ready) {
          throw new Error("Gateway did not become ready in time");
        }
      } catch (err) {
        lastGatewayError = `[gateway] start failure: ${String(err)}`;
        throw err;
      }
    })().finally(() => {
      gatewayStarting = null;
    });
  }
  await gatewayStarting;
  return { ok: true };
}

async function restartGateway() {
  if (gatewayProc) {
    try { gatewayProc.kill("SIGTERM"); } catch {}
    await sleep(750);
    gatewayProc = null;
  }
  return ensureGatewayRunning();
}

// ---------------------------------------------------------------------------
// Command runner (safe subprocess execution)
// ---------------------------------------------------------------------------

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 120_000;

    const proc = childProcess.spawn(cmd, args, {
      ...opts,
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: STATE_DIR,
        OPENCLAW_WORKSPACE_DIR: WORKSPACE_DIR,
      },
    });

    let out = "";
    proc.stdout?.on("data", (d) => (out += d.toString("utf8")));
    proc.stderr?.on("data", (d) => (out += d.toString("utf8")));

    let killTimer;
    const timer = setTimeout(() => {
      try { proc.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
      }, 2_000);
      out += `\n[timeout] Command exceeded ${timeoutMs}ms and was terminated.\n`;
      resolve({ code: 124, output: out });
    }, timeoutMs);

    proc.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      out += `\n[spawn error] ${String(err)}\n`;
      resolve({ code: 127, output: out });
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code: code ?? 0, output: out });
    });
  });
}

function redactSecrets(text) {
  if (!text) return text;
  return String(text)
    .replace(/(sk-[A-Za-z0-9_-]{10,})/g, "[REDACTED]")
    .replace(/(gho_[A-Za-z0-9_]{10,})/g, "[REDACTED]")
    .replace(/(xox[baprs]-[A-Za-z0-9-]{10,})/g, "[REDACTED]")
    .replace(/(\d{5,}:[A-Za-z0-9_-]{10,})/g, "[REDACTED]")
    .replace(/(AA[A-Za-z0-9_-]{10,}:\S{10,})/g, "[REDACTED]");
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

function requireSetupAuth(req, res, next) {
  if (!SETUP_PASSWORD) {
    return res
      .status(500)
      .type("text/plain")
      .send("SETUP_PASSWORD is not set. Set it with: fly secrets set SETUP_PASSWORD=yourpassword -a YOUR_APP");
  }

  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme !== "Basic" || !encoded) {
    res.set("WWW-Authenticate", 'Basic realm="OpenClaw Setup"');
    return res.status(401).send("Auth required");
  }
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const idx = decoded.indexOf(":");
  const password = idx >= 0 ? decoded.slice(idx + 1) : "";
  if (password !== SETUP_PASSWORD) {
    res.set("WWW-Authenticate", 'Basic realm="OpenClaw Setup"');
    return res.status(401).send("Invalid password");
  }
  return next();
}

// ---------------------------------------------------------------------------
// Auth provider groups (matches OpenClaw onboarding options)
// ---------------------------------------------------------------------------

const AUTH_GROUPS = [
  { value: "anthropic", label: "Anthropic", hint: "Claude API key", options: [
    { value: "apiKey", label: "Anthropic API key" },
    { value: "token", label: "Anthropic token (paste setup-token)" },
  ]},
  { value: "openai", label: "OpenAI", hint: "API key", options: [
    { value: "openai-api-key", label: "OpenAI API key" },
  ]},
  { value: "google", label: "Google", hint: "Gemini API key", options: [
    { value: "gemini-api-key", label: "Google Gemini API key" },
  ]},
  { value: "openrouter", label: "OpenRouter", hint: "API key", options: [
    { value: "openrouter-api-key", label: "OpenRouter API key" },
  ]},
  { value: "ai-gateway", label: "Vercel AI Gateway", hint: "API key", options: [
    { value: "ai-gateway-api-key", label: "Vercel AI Gateway API key" },
  ]},
  { value: "moonshot", label: "Moonshot AI", hint: "Kimi K2 + Kimi Code", options: [
    { value: "moonshot-api-key", label: "Moonshot AI API key" },
    { value: "kimi-code-api-key", label: "Kimi Code API key" },
  ]},
  { value: "minimax", label: "MiniMax", hint: "M2.1", options: [
    { value: "minimax-api", label: "MiniMax M2.1" },
    { value: "minimax-api-lightning", label: "MiniMax M2.1 Lightning" },
  ]},
  { value: "synthetic", label: "Synthetic", hint: "Anthropic-compatible (multi-model)", options: [
    { value: "synthetic-api-key", label: "Synthetic API key" },
  ]},
];

// ---------------------------------------------------------------------------
// Onboarding args builder
// ---------------------------------------------------------------------------

function buildOnboardArgs(payload) {
  const args = [
    "onboard",
    "--non-interactive",
    "--accept-risk",
    "--json",
    "--no-install-daemon",
    "--skip-health",
    "--workspace", WORKSPACE_DIR,
    "--gateway-bind", "loopback",
    "--gateway-port", String(INTERNAL_GATEWAY_PORT),
    "--gateway-auth", "token",
    "--gateway-token", OPENCLAW_GATEWAY_TOKEN,
    "--flow", payload.flow || "quickstart",
  ];

  if (payload.authChoice) {
    args.push("--auth-choice", payload.authChoice);

    const secret = (payload.authSecret || "").trim();
    const map = {
      "openai-api-key": "--openai-api-key",
      "apiKey": "--anthropic-api-key",
      "openrouter-api-key": "--openrouter-api-key",
      "ai-gateway-api-key": "--ai-gateway-api-key",
      "moonshot-api-key": "--moonshot-api-key",
      "kimi-code-api-key": "--kimi-code-api-key",
      "gemini-api-key": "--gemini-api-key",
      "minimax-api": "--minimax-api-key",
      "minimax-api-lightning": "--minimax-api-key",
      "synthetic-api-key": "--synthetic-api-key",
    };

    const flag = map[payload.authChoice];
    if (flag && !secret) {
      throw new Error(`Missing API key for authChoice=${payload.authChoice}`);
    }
    if (flag) {
      args.push(flag, secret);
    }

    if (payload.authChoice === "token") {
      if (!secret) throw new Error("Missing auth secret for authChoice=token");
      args.push("--token-provider", "anthropic", "--token", secret);
    }
  }

  return args;
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

// Health endpoint (no auth) — Fly.io health checks hit this.
app.get("/healthz", async (_req, res) => {
  let gatewayReachable = false;
  if (isConfigured()) {
    try {
      const net = await import("node:net");
      gatewayReachable = await new Promise((resolve) => {
        const sock = net.createConnection({
          host: INTERNAL_GATEWAY_HOST,
          port: INTERNAL_GATEWAY_PORT,
          timeout: 750,
        });
        const done = (ok) => {
          try { sock.destroy(); } catch {}
          resolve(ok);
        };
        sock.on("connect", () => done(true));
        sock.on("timeout", () => done(false));
        sock.on("error", () => done(false));
      });
    } catch {
      gatewayReachable = false;
    }
  }

  res.json({
    ok: true,
    wrapper: {
      configured: isConfigured(),
      stateDir: STATE_DIR,
      workspaceDir: WORKSPACE_DIR,
    },
    gateway: {
      target: GATEWAY_TARGET,
      reachable: gatewayReachable,
      lastError: lastGatewayError,
      lastExit: lastGatewayExit,
    },
  });
});

// ---------------------------------------------------------------------------
// Setup wizard UI
// ---------------------------------------------------------------------------

app.get("/setup/app.js", requireSetupAuth, (_req, res) => {
  res.type("application/javascript");
  res.send(fs.readFileSync(path.join(import.meta.dirname, "setup-app.js"), "utf8"));
});

app.get("/setup", requireSetupAuth, (_req, res) => {
  res.type("html").send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenClaw Setup &mdash; Fly.io</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 0; padding: 2rem;
      max-width: 900px; margin: 0 auto;
      color: #1a1a2e; background: #f8f9fc;
    }
    h1 { margin-bottom: 0.25rem; }
    .subtitle { color: #666; margin-top: 0; margin-bottom: 2rem; }
    .card {
      background: #fff;
      border: 1px solid #e2e4e9;
      border-radius: 12px;
      padding: 1.5rem;
      margin: 1rem 0;
      box-shadow: 0 1px 3px rgba(0,0,0,0.04);
    }
    .card h2 { margin-top: 0; }
    label { display: block; margin-top: 0.75rem; font-weight: 600; }
    input, select, textarea {
      width: 100%; padding: 0.6rem; margin-top: 0.25rem;
      border: 1px solid #d1d5db; border-radius: 8px;
      font-size: 0.95rem;
    }
    textarea { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    button {
      padding: 0.7rem 1.2rem; border-radius: 8px; border: 0;
      background: #6e42c1; color: #fff; font-weight: 700;
      cursor: pointer; font-size: 0.95rem;
    }
    button:hover { opacity: 0.9; }
    .btn-secondary { background: #374151; }
    .btn-danger { background: #991b1b; }
    code { background: #f3f4f6; padding: 0.15rem 0.4rem; border-radius: 4px; font-size: 0.9em; }
    .muted { color: #666; }
    pre { white-space: pre-wrap; background: #f9fafb; padding: 0.75rem; border-radius: 8px; overflow-x: auto; }
    a { color: #6e42c1; }
    .fly-badge {
      display: inline-block; background: #6e42c1; color: #fff;
      padding: 0.15rem 0.5rem; border-radius: 4px; font-size: 0.8em; font-weight: 600;
    }
  </style>
</head>
<body>
  <h1>OpenClaw Setup <span class="fly-badge">Fly.io</span></h1>
  <p class="subtitle">Configure OpenClaw from the browser &mdash; no SSH required.</p>

  <div class="card">
    <h2>Status</h2>
    <div id="status">Loading...</div>
    <div id="statusDetails" class="muted" style="margin-top:0.5rem"></div>
    <div style="margin-top: 0.75rem">
      <a href="/openclaw" target="_blank">Open OpenClaw UI</a>
      &nbsp;|&nbsp;
      <a href="/setup/export" target="_blank">Download backup (.tar.gz)</a>
    </div>

    <div style="margin-top: 0.75rem">
      <div class="muted" style="margin-bottom:0.25rem"><strong>Import backup</strong> (advanced): restores into <code>/data</code> and restarts the gateway.</div>
      <input id="importFile" type="file" accept=".tar.gz,application/gzip" />
      <button id="importRun" class="btn-danger" style="margin-top:0.5rem">Import</button>
      <pre id="importOut"></pre>
    </div>
  </div>

  <div class="card">
    <h2>Debug console</h2>
    <p class="muted">Run a small allowlist of safe commands. Useful for debugging without SSH.</p>
    <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap">
      <select id="consoleCmd" style="flex: 1; min-width: 200px">
        <option value="gateway.restart">gateway.restart</option>
        <option value="gateway.stop">gateway.stop</option>
        <option value="gateway.start">gateway.start</option>
        <option value="openclaw.status">openclaw status</option>
        <option value="openclaw.health">openclaw health</option>
        <option value="openclaw.doctor">openclaw doctor</option>
        <option value="openclaw.logs.tail">openclaw logs --tail N</option>
        <option value="openclaw.config.get">openclaw config get &lt;path&gt;</option>
        <option value="openclaw.version">openclaw --version</option>
        <option value="openclaw.devices.list">openclaw devices list</option>
        <option value="openclaw.devices.approve">openclaw devices approve &lt;requestId&gt;</option>
        <option value="openclaw.plugins.list">openclaw plugins list</option>
        <option value="openclaw.plugins.enable">openclaw plugins enable &lt;name&gt;</option>
      </select>
      <input id="consoleArg" placeholder="Optional arg" style="flex: 1; min-width: 150px" />
      <button id="consoleRun" class="btn-secondary">Run</button>
    </div>
    <pre id="consoleOut"></pre>
  </div>

  <div class="card">
    <h2>Config editor</h2>
    <p class="muted">Edit the full config file on disk (JSON). Saving creates a <code>.bak</code> backup and restarts the gateway.</p>
    <div class="muted" id="configPath"></div>
    <textarea id="configText" style="height: 260px;"></textarea>
    <div style="margin-top:0.5rem">
      <button id="configReload" class="btn-secondary">Reload</button>
      <button id="configSave" style="margin-left:0.5rem">Save &amp; Restart</button>
    </div>
    <pre id="configOut"></pre>
  </div>

  <div class="card">
    <h2>1) Model / Auth Provider</h2>
    <label>Provider group</label>
    <select id="authGroup"><option>Loading providers...</option></select>

    <label>Auth method</label>
    <select id="authChoice"><option>Loading methods...</option></select>

    <label>Key / Token</label>
    <input id="authSecret" type="password" placeholder="Paste API key or token" />

    <label>Wizard flow</label>
    <select id="flow">
      <option value="quickstart">quickstart</option>
      <option value="advanced">advanced</option>
      <option value="manual">manual</option>
    </select>
  </div>

  <div class="card">
    <h2>2) Channels (optional)</h2>
    <p class="muted">Add messaging channels now or later from the OpenClaw UI.</p>

    <label>Telegram bot token</label>
    <input id="telegramToken" type="password" placeholder="123456:ABC..." />
    <div class="muted" style="margin-top:0.25rem">From <code>@BotFather</code> on Telegram.</div>

    <label>Discord bot token</label>
    <input id="discordToken" type="password" placeholder="Bot token" />
    <div class="muted" style="margin-top:0.25rem">From Discord Developer Portal. Enable <strong>MESSAGE CONTENT INTENT</strong>.</div>

    <label>Slack bot token</label>
    <input id="slackBotToken" type="password" placeholder="xoxb-..." />

    <label>Slack app token</label>
    <input id="slackAppToken" type="password" placeholder="xapp-..." />
  </div>

  <div class="card">
    <h2>3) Run Setup</h2>
    <button id="run">Run setup</button>
    <button id="pairingApprove" class="btn-secondary" style="margin-left:0.5rem">Approve pairing</button>
    <button id="reset" class="btn-danger" style="margin-left:0.5rem">Reset setup</button>
    <pre id="log"></pre>

    <details style="margin-top: 0.75rem">
      <summary><strong>Pairing helper</strong></summary>
      <p class="muted">List and approve pending device requests without SSH.</p>
      <button id="devicesRefresh" class="btn-secondary">Refresh pending devices</button>
      <div id="devicesList" class="muted" style="margin-top:0.5rem"></div>
    </details>
  </div>

  <script src="/setup/app.js"></script>
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// Setup API routes
// ---------------------------------------------------------------------------

app.get("/setup/api/status", requireSetupAuth, async (_req, res) => {
  const version = await runCmd(OPENCLAW_NODE, clawArgs(["--version"]));
  const channelsHelp = await runCmd(OPENCLAW_NODE, clawArgs(["channels", "add", "--help"]));

  res.json({
    configured: isConfigured(),
    gatewayTarget: GATEWAY_TARGET,
    openclawVersion: version.output.trim(),
    channelsAddHelp: channelsHelp.output,
    authGroups: AUTH_GROUPS,
  });
});

app.get("/setup/api/auth-groups", requireSetupAuth, (_req, res) => {
  res.json({ ok: true, authGroups: AUTH_GROUPS });
});

app.post("/setup/api/run", requireSetupAuth, async (req, res) => {
  try {
    const respondJson = (status, body) => {
      if (res.writableEnded || res.headersSent) return;
      res.status(status).json(body);
    };

    if (isConfigured()) {
      await ensureGatewayRunning();
      return respondJson(200, {
        ok: true,
        output: "Already configured.\nUse Reset setup if you want to rerun onboarding.\n",
      });
    }

    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

    const payload = req.body || {};

    let onboardArgs;
    try {
      onboardArgs = buildOnboardArgs(payload);
    } catch (err) {
      return respondJson(400, { ok: false, output: `Setup input error: ${String(err)}` });
    }

    const prefix = "[setup] running openclaw onboard...\n";
    const onboard = await runCmd(OPENCLAW_NODE, clawArgs(onboardArgs));

    let extra = "";
    const ok = onboard.code === 0 && isConfigured();

    if (ok) {
      // Write gateway config so Control UI can authenticate.
      await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.auth.mode", "token"]));
      await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.auth.token", OPENCLAW_GATEWAY_TOKEN]));
      await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.remote.token", OPENCLAW_GATEWAY_TOKEN]));
      await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.bind", "loopback"]));
      await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.port", String(INTERNAL_GATEWAY_PORT)]));

      // Fly.io runs behind a reverse proxy. Trust loopback as a proxy hop.
      await runCmd(
        OPENCLAW_NODE,
        clawArgs(["config", "set", "--json", "gateway.trustedProxies", JSON.stringify(["127.0.0.1"])]),
      );

      // Allow the Fly.io public URL as a Control UI origin
      const flyAppName = process.env.FLY_APP_NAME?.trim();
      const wizardOrigins = ["*"];
      if (flyAppName) {
        wizardOrigins.push(`https://${flyAppName}.fly.dev`);
      }
      await runCmd(
        OPENCLAW_NODE,
        clawArgs(["config", "set", "--json", "gateway.controlUi.allowedOrigins", JSON.stringify(wizardOrigins)]),
      );

      // Configure channels if provided.
      const channelsHelp = await runCmd(OPENCLAW_NODE, clawArgs(["channels", "add", "--help"]));
      const helpText = channelsHelp.output || "";
      const supports = (name) => helpText.includes(name);

      if (payload.telegramToken?.trim()) {
        if (!supports("telegram")) {
          extra += "\n[telegram] skipped (not supported by this build)\n";
        } else {
          const cfgObj = {
            enabled: true,
            dmPolicy: "pairing",
            botToken: payload.telegramToken.trim(),
            groupPolicy: "allowlist",
            streamMode: "partial",
          };
          const set = await runCmd(
            OPENCLAW_NODE,
            clawArgs(["config", "set", "--json", "channels.telegram", JSON.stringify(cfgObj)]),
          );
          await runCmd(OPENCLAW_NODE, clawArgs(["plugins", "enable", "telegram"]));
          extra += `\n[telegram] configured (exit=${set.code})\n`;
        }
      }

      if (payload.discordToken?.trim()) {
        if (!supports("discord")) {
          extra += "\n[discord] skipped (not supported by this build)\n";
        } else {
          const cfgObj = {
            enabled: true,
            token: payload.discordToken.trim(),
            groupPolicy: "allowlist",
            dm: { policy: "pairing" },
          };
          const set = await runCmd(
            OPENCLAW_NODE,
            clawArgs(["config", "set", "--json", "channels.discord", JSON.stringify(cfgObj)]),
          );
          extra += `\n[discord] configured (exit=${set.code})\n`;
        }
      }

      if (payload.slackBotToken?.trim() || payload.slackAppToken?.trim()) {
        if (!supports("slack")) {
          extra += "\n[slack] skipped (not supported by this build)\n";
        } else {
          const cfgObj = {
            enabled: true,
            botToken: payload.slackBotToken?.trim() || undefined,
            appToken: payload.slackAppToken?.trim() || undefined,
          };
          const set = await runCmd(
            OPENCLAW_NODE,
            clawArgs(["config", "set", "--json", "channels.slack", JSON.stringify(cfgObj)]),
          );
          extra += `\n[slack] configured (exit=${set.code})\n`;
        }
      }

      await restartGateway();

      const fix = await runCmd(OPENCLAW_NODE, clawArgs(["doctor", "--fix"]));
      extra += `\n[doctor --fix] exit=${fix.code}\n`;

      await restartGateway();
    }

    return respondJson(ok ? 200 : 500, {
      ok,
      output: `${prefix}${onboard.output}${extra}`,
    });
  } catch (err) {
    console.error("[/setup/api/run] error:", err);
    if (!res.writableEnded && !res.headersSent) {
      res.status(500).json({ ok: false, output: `Internal error: ${String(err)}` });
    }
  }
});

// Debug endpoint
app.get("/setup/api/debug", requireSetupAuth, async (_req, res) => {
  const v = await runCmd(OPENCLAW_NODE, clawArgs(["--version"]));
  res.json({
    wrapper: {
      node: process.version,
      port: PORT,
      stateDir: STATE_DIR,
      workspaceDir: WORKSPACE_DIR,
      configured: isConfigured(),
      configPathResolved: configPath(),
      gatewayTarget: GATEWAY_TARGET,
      gatewayRunning: Boolean(gatewayProc),
      lastGatewayError,
      lastGatewayExit,
    },
    openclaw: {
      entry: OPENCLAW_ENTRY,
      version: v.output.trim(),
    },
  });
});

// Console commands (allowlisted)
const ALLOWED_CONSOLE_COMMANDS = new Set([
  "gateway.restart", "gateway.stop", "gateway.start",
  "openclaw.version", "openclaw.status", "openclaw.health", "openclaw.doctor",
  "openclaw.logs.tail", "openclaw.config.get",
  "openclaw.devices.list", "openclaw.devices.approve",
  "openclaw.plugins.list", "openclaw.plugins.enable",
]);

app.post("/setup/api/console/run", requireSetupAuth, async (req, res) => {
  const payload = req.body || {};
  const cmd = String(payload.cmd || "").trim();
  const arg = String(payload.arg || "").trim();

  if (!ALLOWED_CONSOLE_COMMANDS.has(cmd)) {
    return res.status(400).json({ ok: false, error: "Command not allowed" });
  }

  try {
    if (cmd === "gateway.restart") {
      await restartGateway();
      return res.json({ ok: true, output: "Gateway restarted.\n" });
    }
    if (cmd === "gateway.stop") {
      if (gatewayProc) {
        try { gatewayProc.kill("SIGTERM"); } catch {}
        await sleep(750);
        gatewayProc = null;
      }
      return res.json({ ok: true, output: "Gateway stopped.\n" });
    }
    if (cmd === "gateway.start") {
      const r = await ensureGatewayRunning();
      return res.json({ ok: Boolean(r.ok), output: r.ok ? "Gateway started.\n" : `Not started: ${r.reason}\n` });
    }

    // Map console commands to openclaw CLI args
    const cmdMap = {
      "openclaw.version": ["--version"],
      "openclaw.status": ["status"],
      "openclaw.health": ["health"],
      "openclaw.doctor": ["doctor"],
      "openclaw.logs.tail": ["logs", "--tail", String(Math.max(50, Math.min(1000, parseInt(arg || "200", 10) || 200)))],
      "openclaw.config.get": arg ? ["config", "get", arg] : null,
      "openclaw.devices.list": ["devices", "list"],
      "openclaw.devices.approve": arg && /^[A-Za-z0-9_-]+$/.test(arg) ? ["devices", "approve", arg] : null,
      "openclaw.plugins.list": ["plugins", "list"],
      "openclaw.plugins.enable": arg && /^[A-Za-z0-9_-]+$/.test(arg) ? ["plugins", "enable", arg] : null,
    };

    const clawCmdArgs = cmdMap[cmd];
    if (!clawCmdArgs) {
      return res.status(400).json({ ok: false, error: "Missing or invalid argument" });
    }

    const r = await runCmd(OPENCLAW_NODE, clawArgs(clawCmdArgs));
    return res.status(r.code === 0 ? 200 : 500).json({ ok: r.code === 0, output: redactSecrets(r.output) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err) });
  }
});

// Config editor
app.get("/setup/api/config/raw", requireSetupAuth, async (_req, res) => {
  try {
    const p = configPath();
    const exists = fs.existsSync(p);
    const content = exists ? fs.readFileSync(p, "utf8") : "";
    res.json({ ok: true, path: p, exists, content });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

app.post("/setup/api/config/raw", requireSetupAuth, async (req, res) => {
  try {
    const content = String((req.body && req.body.content) || "");
    if (content.length > 500_000) {
      return res.status(413).json({ ok: false, error: "Config too large" });
    }

    fs.mkdirSync(STATE_DIR, { recursive: true });
    const p = configPath();

    if (fs.existsSync(p)) {
      const backupPath = `${p}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      fs.copyFileSync(p, backupPath);
    }

    fs.writeFileSync(p, content, { encoding: "utf8", mode: 0o600 });

    if (isConfigured()) {
      await restartGateway();
    }

    res.json({ ok: true, path: p });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// Pairing
app.post("/setup/api/pairing/approve", requireSetupAuth, async (req, res) => {
  const { channel, code } = req.body || {};
  if (!channel || !code) {
    return res.status(400).json({ ok: false, error: "Missing channel or code" });
  }
  const r = await runCmd(OPENCLAW_NODE, clawArgs(["pairing", "approve", String(channel), String(code)]));
  return res.status(r.code === 0 ? 200 : 500).json({ ok: r.code === 0, output: r.output });
});

// Device pairing
app.get("/setup/api/devices/pending", requireSetupAuth, async (_req, res) => {
  const r = await runCmd(OPENCLAW_NODE, clawArgs(["devices", "list"]));
  const output = redactSecrets(r.output);
  const ids = [];
  for (const m of String(output || "").matchAll(/requestId\s*(?:=|:)\s*([A-Za-z0-9_-]{6,})/g)) ids.push(m[1]);
  for (const m of String(output || "").matchAll(/"requestId"\s*:\s*"([A-Za-z0-9_-]{6,})"/g)) ids.push(m[1]);
  return res.status(r.code === 0 ? 200 : 500).json({ ok: r.code === 0, requestIds: [...new Set(ids)], output });
});

app.post("/setup/api/devices/approve", requireSetupAuth, async (req, res) => {
  const requestId = String((req.body && req.body.requestId) || "").trim();
  if (!requestId) return res.status(400).json({ ok: false, error: "Missing device request ID" });
  if (!/^[A-Za-z0-9_-]+$/.test(requestId)) return res.status(400).json({ ok: false, error: "Invalid request ID" });
  const r = await runCmd(OPENCLAW_NODE, clawArgs(["devices", "approve", requestId]));
  return res.status(r.code === 0 ? 200 : 500).json({ ok: r.code === 0, output: redactSecrets(r.output) });
});

// Reset
app.post("/setup/api/reset", requireSetupAuth, async (_req, res) => {
  try {
    if (gatewayProc) {
      try { gatewayProc.kill("SIGTERM"); } catch {}
      await sleep(750);
      gatewayProc = null;
    }

    const candidates = resolveConfigCandidates();
    for (const p of candidates) {
      try { fs.rmSync(p, { force: true }); } catch {}
    }

    res.type("text/plain").send("OK - stopped gateway and deleted config. You can rerun setup now.");
  } catch (err) {
    res.status(500).type("text/plain").send(String(err));
  }
});

// Backup export
app.get("/setup/export", requireSetupAuth, async (_req, res) => {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

  res.setHeader("content-type", "application/gzip");
  res.setHeader(
    "content-disposition",
    `attachment; filename="openclaw-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz"`,
  );

  const stateAbs = path.resolve(STATE_DIR);
  const workspaceAbs = path.resolve(WORKSPACE_DIR);
  const dataRoot = "/data";
  const underData = (p) => p === dataRoot || p.startsWith(dataRoot + path.sep);

  let cwd = "/";
  let paths = [stateAbs, workspaceAbs].map((p) => p.replace(/^\//, ""));

  if (underData(stateAbs) && underData(workspaceAbs)) {
    cwd = dataRoot;
    paths = [
      path.relative(dataRoot, stateAbs) || ".",
      path.relative(dataRoot, workspaceAbs) || ".",
    ];
  }

  const stream = tar.c({ gzip: true, portable: true, noMtime: true, cwd, onwarn: () => {} }, paths);
  stream.on("error", (err) => {
    console.error("[export]", err);
    if (!res.headersSent) res.status(500);
    res.end(String(err));
  });
  stream.pipe(res);
});

// Backup import
app.post("/setup/import", requireSetupAuth, async (req, res) => {
  try {
    const dataRoot = "/data";
    const isUnder = (p, root) => {
      const abs = path.resolve(p);
      const r = path.resolve(root);
      return abs === r || abs.startsWith(r + path.sep);
    };

    if (!isUnder(STATE_DIR, dataRoot) || !isUnder(WORKSPACE_DIR, dataRoot)) {
      return res.status(400).type("text/plain")
        .send("Import only supported when state/workspace dirs are under /data.\n");
    }

    if (gatewayProc) {
      try { gatewayProc.kill("SIGTERM"); } catch {}
      await sleep(750);
      gatewayProc = null;
    }

    const chunks = [];
    let total = 0;
    const maxBytes = 250 * 1024 * 1024;

    await new Promise((resolve, reject) => {
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > maxBytes) { reject(new Error("payload too large")); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on("end", resolve);
      req.on("error", reject);
    });

    const buf = Buffer.concat(chunks);
    if (!buf.length) return res.status(400).type("text/plain").send("Empty body\n");

    const tmpPath = path.join(os.tmpdir(), `openclaw-import-${Date.now()}.tar.gz`);
    fs.writeFileSync(tmpPath, buf);

    const looksSafe = (p) => {
      if (!p) return false;
      if (p.startsWith("/") || p.startsWith("\\")) return false;
      if (/^[A-Za-z]:[\\/]/.test(p)) return false;
      if (p.split("/").includes("..")) return false;
      return true;
    };

    await tar.x({
      file: tmpPath,
      cwd: dataRoot,
      gzip: true,
      strict: true,
      onwarn: () => {},
      filter: (p) => looksSafe(p),
    });

    try { fs.rmSync(tmpPath, { force: true }); } catch {}

    await ensureGatewayRunning();
    res.type("text/plain").send("Import complete. Gateway restarted.\n");
  } catch (err) {
    console.error("[import]", err);
    res.status(500).type("text/plain").send(`Import failed: ${String(err)}\n`);
  }
});

// ---------------------------------------------------------------------------
// Proxy — everything else goes to the internal OpenClaw gateway
// ---------------------------------------------------------------------------

const proxy = httpProxy.createProxyServer({
  target: GATEWAY_TARGET,
  ws: true,
  xfwd: true,
  selfHandleResponse: true,
});

proxy.on("error", (err, _req, res) => {
  console.error("[proxy]", err.message);
  if (res && typeof res.writeHead === "function" && !res.headersSent) {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("Gateway unavailable. Visit /setup to configure OpenClaw.");
  }
});

// Inject the gateway token into the Control UI's HTML page so it can
// authenticate WebSocket connections. The Control UI reads the token from
// sessionStorage under key "openclaw.control.token.v1:<wsUrl>".
// We intercept HTML responses and prepend a tiny <script> that writes it.
proxy.on("proxyRes", (proxyRes, req, res) => {
  const ct = proxyRes.headers["content-type"] || "";
  const isHtml = ct.includes("text/html");

  if (!isHtml || !OPENCLAW_GATEWAY_TOKEN) {
    // Not HTML or no token — pass through unchanged.
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
    return;
  }

  // Buffer the HTML so we can inject the token script.
  const chunks = [];
  proxyRes.on("data", (chunk) => chunks.push(chunk));
  proxyRes.on("end", () => {
    let body = Buffer.concat(chunks).toString("utf8");

    // Generate a nonce so CSP allows our inline script (the gateway sends
    // "script-src 'self'" which blocks inline scripts without a nonce).
    const nonce = crypto.randomBytes(16).toString("base64");

    // Build the sessionStorage key the Control UI expects:
    //   "openclaw.control.token.v1:" + normalized WS URL
    // The normalized URL is "wss://host" (protocol://host, no trailing slash).
    const tokenScript = `<script nonce="${nonce}">
(function(){try{
  var p=location.protocol==="https:"?"wss:":"ws:";
  var k="openclaw.control.token.v1:"+p+"//"+location.host;
  sessionStorage.setItem(k,${JSON.stringify(OPENCLAW_GATEWAY_TOKEN)});
}catch(e){}})();
</script>`;

    // Inject right after <head> (before the app's own scripts).
    body = body.replace(/<head>/i, `<head>${tokenScript}`);

    // Add our nonce to the CSP script-src directive so the browser runs it.
    const headers = { ...proxyRes.headers };
    if (headers["content-security-policy"]) {
      headers["content-security-policy"] = headers["content-security-policy"]
        .replace(/script-src\s+/i, `script-src 'nonce-${nonce}' `);
    }
    headers["content-length"] = Buffer.byteLength(body);
    delete headers["content-encoding"]; // in case it was gzip
    res.writeHead(proxyRes.statusCode, headers);
    res.end(body);
  });
});

// Inject Authorization header for HTTP API calls (non-HTML requests like
// REST endpoints). The gateway validates Bearer tokens on HTTP requests.
function injectGatewayAuth(req) {
  if (!req.headers.authorization && OPENCLAW_GATEWAY_TOKEN) {
    req.headers.authorization = `Bearer ${OPENCLAW_GATEWAY_TOKEN}`;
  }
}

// Catch-all: proxy to gateway (with auto-start)
app.use(async (req, res) => {
  if (!isConfigured() && !req.path.startsWith("/setup")) {
    return res.redirect("/setup");
  }

  try {
    await ensureGatewayRunning();
  } catch {
    return res.status(503).type("text/html").send(`
      <h1>OpenClaw is not configured yet</h1>
      <p>Visit <a href="/setup">/setup</a> to configure your instance.</p>
    `);
  }

  injectGatewayAuth(req);
  // Ensure we get uncompressed responses from the gateway so we can modify
  // HTML (inject token script). Fly's edge re-compresses for the browser.
  delete req.headers["accept-encoding"];
  proxy.web(req, res);
});

// ---------------------------------------------------------------------------
// Auto-onboard from deploy.sh secrets (runs once on first boot)
// ---------------------------------------------------------------------------

async function autoOnboard() {
  if (isConfigured()) return;

  const authChoice = process.env.OPENCLAW_AUTH_CHOICE?.trim();
  const apiKeyFlag = process.env.OPENCLAW_API_KEY_FLAG?.trim();
  const apiKey = process.env.OPENCLAW_API_KEY?.trim();

  if (!authChoice || !apiKeyFlag || !apiKey) {
    console.log("[auto-onboard] No deploy secrets found, skipping (use /setup to configure)");
    return;
  }

  console.log("[auto-onboard] Running onboarding from deploy secrets...");

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

  const args = [
    "onboard",
    "--non-interactive",
    "--accept-risk",
    "--json",
    "--no-install-daemon",
    "--skip-health",
    "--workspace", WORKSPACE_DIR,
    "--gateway-bind", "loopback",
    "--gateway-port", String(INTERNAL_GATEWAY_PORT),
    "--gateway-auth", "token",
    "--gateway-token", OPENCLAW_GATEWAY_TOKEN,
    "--flow", "quickstart",
    "--auth-choice", authChoice,
    apiKeyFlag, apiKey,
  ];

  const onboard = await runCmd(OPENCLAW_NODE, clawArgs(args));
  console.log(`[auto-onboard] onboard exit=${onboard.code}`);

  if (onboard.code !== 0 || !isConfigured()) {
    console.error("[auto-onboard] onboarding failed:", onboard.output);
    return;
  }

  // Write gateway config — use trusted-proxy auth since the gateway only
  // listens on loopback and all requests come through the wrapper at 127.0.0.1.
  await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.auth.mode", "trusted-proxy"]));
  await runCmd(
    OPENCLAW_NODE,
    clawArgs(["config", "set", "--json", "gateway.auth.trustedProxy", JSON.stringify({ userHeader: "X-Forwarded-For" })]),
  );
  await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.bind", "loopback"]));
  await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "gateway.port", String(INTERNAL_GATEWAY_PORT)]));
  await runCmd(
    OPENCLAW_NODE,
    clawArgs(["config", "set", "--json", "gateway.trustedProxies", JSON.stringify(["127.0.0.1"])]),
  );

  // Allow the Fly.io public URL as a Control UI origin
  const flyAppName = process.env.FLY_APP_NAME?.trim();
  const allowedOrigins = ["*"];
  if (flyAppName) {
    allowedOrigins.push(`https://${flyAppName}.fly.dev`);
  }
  await runCmd(
    OPENCLAW_NODE,
    clawArgs(["config", "set", "--json", "gateway.controlUi.allowedOrigins", JSON.stringify(allowedOrigins)]),
  );

  // Configure channels from deploy secrets
  const channelsHelp = await runCmd(OPENCLAW_NODE, clawArgs(["channels", "add", "--help"]));
  const helpText = channelsHelp.output || "";
  const supports = (name) => helpText.includes(name);

  const telegramToken = process.env.OPENCLAW_TELEGRAM_TOKEN?.trim();
  if (telegramToken && supports("telegram")) {
    await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "--json", "channels.telegram", JSON.stringify({
      enabled: true, dmPolicy: "pairing", botToken: telegramToken, groupPolicy: "allowlist", streamMode: "partial",
    })]));
    await runCmd(OPENCLAW_NODE, clawArgs(["plugins", "enable", "telegram"]));
    console.log("[auto-onboard] telegram configured");
  }

  const discordToken = process.env.OPENCLAW_DISCORD_TOKEN?.trim();
  if (discordToken && supports("discord")) {
    await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "--json", "channels.discord", JSON.stringify({
      enabled: true, token: discordToken, groupPolicy: "allowlist", dm: { policy: "pairing" },
    })]));
    console.log("[auto-onboard] discord configured");
  }

  const slackBotToken = process.env.OPENCLAW_SLACK_BOT_TOKEN?.trim();
  const slackAppToken = process.env.OPENCLAW_SLACK_APP_TOKEN?.trim();
  if (slackBotToken && supports("slack")) {
    await runCmd(OPENCLAW_NODE, clawArgs(["config", "set", "--json", "channels.slack", JSON.stringify({
      enabled: true, botToken: slackBotToken, appToken: slackAppToken || undefined,
    })]));
    console.log("[auto-onboard] slack configured");
  }

  await runCmd(OPENCLAW_NODE, clawArgs(["doctor", "--fix"]));

  console.log("[auto-onboard] complete — starting gateway");
  await ensureGatewayRunning();
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`[wrapper] listening on 0.0.0.0:${PORT}`);
  console.log(`[wrapper] state: ${STATE_DIR}`);
  console.log(`[wrapper] workspace: ${WORKSPACE_DIR}`);
  console.log(`[wrapper] gateway target: ${GATEWAY_TARGET}`);
  console.log(`[wrapper] configured: ${isConfigured()}`);

  if (isConfigured()) {
    // Already configured — just start the gateway
    ensureGatewayRunning().catch((err) => {
      console.error("[wrapper] auto-start gateway failed:", err);
    });
  } else {
    // First boot — run onboarding from deploy secrets
    autoOnboard().catch((err) => {
      console.error("[wrapper] auto-onboard failed:", err);
      console.error("[wrapper] Visit /setup to configure manually");
    });
  }
});

// WebSocket upgrade: proxy to gateway
server.on("upgrade", async (req, socket, head) => {
  // Allow health/setup WebSocket connections to be ignored
  if (req.url?.startsWith("/setup")) return;

  try {
    await ensureGatewayRunning();
  } catch {
    socket.destroy();
    return;
  }
  injectGatewayAuth(req);
  proxy.ws(req, socket, head);
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("[wrapper] SIGTERM received, shutting down...");
  if (gatewayProc) {
    try { gatewayProc.kill("SIGTERM"); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000);
});
