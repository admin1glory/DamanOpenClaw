# OpenClaw Deploy Page — Context & Instructions

## What We've Built (openclaw-fly repo)

OpenClaw-fly is a deployment toolkit that gets OpenClaw running on Fly.io. It consists of:

### Components

1. **Dockerfile** — Pulls the pre-built OpenClaw image from `ghcr.io/openclaw/openclaw:main-slim`, layers it into a Node 22 runtime with a wrapper server. The wrapper server listens on port 3000.

2. **Wrapper server** (`wrapper/src/server.js`) — A Node.js process that:
   - Serves a setup wizard UI at `/setup` (password-protected via HTTP Basic Auth)
   - Spawns and manages the OpenClaw gateway as a child process on port 18789
   - Proxies all HTTP and WebSocket traffic to the gateway
   - Exposes `/healthz` for health checks
   - Auto-starts the gateway on boot if already configured

3. **deploy.sh** — An interactive bash script that automates the full deployment. It:
   - Checks for `flyctl` CLI and auth
   - Prompts for: app name, region, setup password, LLM provider + API key, optional channel tokens (Discord, Telegram, Slack)
   - Creates a Fly app and 1GB persistent volume
   - Sets all secrets via `fly secrets set`
   - Deploys the app via `fly deploy`

4. **fly.toml** — Fly.io config specifying:
   - `shared-cpu-2x` VM with 4096MB RAM
   - Internal port 3000, force HTTPS
   - Auto-stop/start machines (scale to zero when idle)
   - Persistent volume mounted at `/data`
   - Health check at `/healthz`

### Architecture
```
Internet → Fly.io proxy → Wrapper server (:3000) → OpenClaw gateway (:18789)
                              ├── /setup      → Setup wizard (password-protected)
                              ├── /healthz    → Health check (no auth)
                              └── /*          → Proxied to gateway
```

### Secrets the deploy script sets
| Secret | Purpose |
|--------|---------|
| `SETUP_PASSWORD` | Protects the `/setup` wizard with HTTP Basic Auth |
| `OPENCLAW_GATEWAY_TOKEN` | Auth token for gateway connections (auto-generated, 32-byte hex) |
| `OPENCLAW_AUTH_CHOICE` | LLM provider identifier (e.g. `apiKey`, `openai-api-key`, `gemini-api-key`, `openrouter-api-key`, `moonshot-api-key`, `minimax-api`) |
| `OPENCLAW_API_KEY_FLAG` | CLI flag name for the chosen provider (e.g. `--anthropic-api-key`) |
| `OPENCLAW_API_KEY` | The actual LLM API key |
| `OPENCLAW_DISCORD_TOKEN` | Discord bot token (optional) |
| `OPENCLAW_TELEGRAM_TOKEN` | Telegram bot token (optional) |
| `OPENCLAW_SLACK_BOT_TOKEN` | Slack bot token, `xoxb-...` (optional) |
| `OPENCLAW_SLACK_APP_TOKEN` | Slack app token, `xapp-...` (optional, required if bot token set) |

### LLM Provider options
| Choice | AUTH_CHOICE value | API_KEY_FLAG value |
|--------|-------------------|--------------------|
| Anthropic | `apiKey` | `--anthropic-api-key` |
| OpenAI | `openai-api-key` | `--openai-api-key` |
| Google Gemini | `gemini-api-key` | `--gemini-api-key` |
| OpenRouter | `openrouter-api-key` | `--openrouter-api-key` |
| Moonshot AI | `moonshot-api-key` | `--moonshot-api-key` |
| MiniMax | `minimax-api` | `--minimax-api-key` |

---

## Task: Build a Custom Deploy Page

### Goal
Create a web page with a "Deploy to Fly.io" button/form that replicates what `deploy.sh` does, but entirely in the browser. No CLI, no git clone — the user fills out a form and clicks deploy.

### How it should work

1. **User visits the deploy page** on our website
2. **User provides:**
   - Their Fly.io API token (from `fly tokens create` or the Fly.io dashboard)
   - App name (auto-suggest a random default like `openclaw-XXXX`)
   - Region (dropdown of Fly regions, default `iad`)
   - Setup password (protects the `/setup` wizard)
   - LLM provider choice (dropdown: Anthropic, OpenAI, Google Gemini, OpenRouter, Moonshot, MiniMax)
   - LLM API key
   - Optional: Discord bot token, Telegram bot token, Slack bot + app tokens
3. **User clicks "Deploy"**
4. **The page calls the Fly.io Machines API** to do everything the deploy script does

### Fly.io Machines API calls needed

All API calls go to `https://api.machines.dev` with header `Authorization: Bearer <FLY_API_TOKEN>`.

#### Step 1: Create the app
```
POST https://api.machines.dev/v1/apps
{
  "app_name": "<APP_NAME>",
  "org_slug": "personal"
}
```

#### Step 2: Create a volume
```
POST https://api.machines.dev/v1/apps/<APP_NAME>/volumes
{
  "name": "openclaw_data",
  "size_gb": 1,
  "region": "<REGION>"
}
```

#### Step 3: Set secrets
```
POST https://api.machines.dev/v1/apps/<APP_NAME>/secrets
{
  "SETUP_PASSWORD": "<value>",
  "OPENCLAW_GATEWAY_TOKEN": "<generated-32-byte-hex>",
  "OPENCLAW_AUTH_CHOICE": "<value>",
  "OPENCLAW_API_KEY_FLAG": "<value>",
  "OPENCLAW_API_KEY": "<value>",
  ... (optional channel tokens)
}
```

Note: Generate `OPENCLAW_GATEWAY_TOKEN` client-side using `crypto.getRandomValues()` to produce 32 random hex bytes.

#### Step 4: Create a machine (this deploys the app)
```
POST https://api.machines.dev/v1/apps/<APP_NAME>/machines
{
  "name": "openclaw",
  "region": "<REGION>",
  "config": {
    "image": "ghcr.io/openclaw/openclaw:main-slim",
    "env": {
      "NODE_ENV": "production",
      "OPENCLAW_STATE_DIR": "/data"
    },
    "services": [
      {
        "ports": [
          { "port": 443, "handlers": ["tls", "http"] },
          { "port": 80, "handlers": ["http"] }
        ],
        "protocol": "tcp",
        "internal_port": 3000,
        "force_https": true,
        "checks": [
          {
            "type": "http",
            "port": 3000,
            "method": "GET",
            "path": "/healthz",
            "interval": 30000,
            "timeout": 5000,
            "grace_period": 30000
          }
        ]
      }
    ],
    "mounts": [
      {
        "volume": "<VOLUME_ID_FROM_STEP_2>",
        "path": "/data"
      }
    ],
    "guest": {
      "cpu_kind": "shared",
      "cpus": 2,
      "memory_mb": 4096
    },
    "auto_destroy": false
  }
}
```

**Important:** The image in the machine config should be the full Dockerfile-built image, not just the base OpenClaw image. You'll need to either:
- Use a pre-built image that's published from this repo's Dockerfile (e.g. `ghcr.io/anthropics/openclaw-fly:latest`), OR
- Use Fly's built-in Docker builder by referencing the GitHub repo

Check what image is actually published and available. The Dockerfile in this repo layers the wrapper server on top of the base OpenClaw image, so the machine needs that combined image, not just `ghcr.io/openclaw/openclaw:main-slim` directly.

### UX Flow
1. Show the form with all fields
2. On submit, show a progress log (like a terminal output) with each step:
   - "Creating app openclaw-a1b2..." ✓
   - "Creating volume in iad..." ✓
   - "Setting secrets..." ✓
   - "Deploying machine..." ✓
3. On success, show:
   - App URL: `https://<APP_NAME>.fly.dev`
   - Setup wizard: `https://<APP_NAME>.fly.dev/setup`
   - Gateway URL: `wss://<APP_NAME>.fly.dev`
   - Gateway token: `<token>` (with copy button)
   - Instructions for connecting local CLI

### Security considerations
- The Fly API token and all secrets are only used client-side in the browser — they're sent directly to Fly's API, never to our server
- Make this clear in the UI so users feel safe entering their tokens
- Generate the gateway token client-side with `crypto.getRandomValues()`
- All Fly API calls will need CORS — the Machines API at `api.machines.dev` supports this

### Fly regions (for the dropdown)
Common ones to include: `iad` (Virginia), `ord` (Chicago), `lax` (LA), `sea` (Seattle), `ewr` (New Jersey), `ams` (Amsterdam), `lhr` (London), `fra` (Frankfurt), `cdg` (Paris), `sin` (Singapore), `nrt` (Tokyo), `syd` (Sydney), `gru` (São Paulo), `bom` (Mumbai), `hkg` (Hong Kong).
