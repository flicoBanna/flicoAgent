# flicoAgent

English | [中文](README.zh.md)

flicoAgent is a NestJS-based application framework kernel providing project configuration, page and static asset serving, automatic business module discovery, and optional LLM, Agent, Skill, MCP, RAG, and conversation memory capabilities. The frontend uses Vue 3, Vite, and Element Plus.

This repository contains the framework source code and example pages. The framework can also be installed as an npm package dependency in a business application, which provides its own configuration, pages, and compiled module artifacts following the conventions below.

## Overview

- NestJS HTTP server listening on port `8080` by default (configurable via `port` / `PORT` with graceful shutdown)
- Environment-based configuration loading via `_ENV` or `__ENV`
- Automatic discovery of business `dist/modules/**/*.module.js`, `dist/skills/**/*.skill.js`, and `dist/agents/**/*.agent.js`
- Vue 3 + Vite multi-page builds with Nunjucks page templates
- Configurable OpenAI-compatible LLM (with multimodal inputs, inference params, task-aware smart routing & budget degradation, primary/fallback routing, and circuit breaker), isolated 3-layer caching (Response / Semantic / Embedding), per-task cost caps, structured Agent output (`outputSchema`), Embedding, full MCP protocol & reverse MCP Server, RAG/Wiki, Guardrails/PII redaction, cross-session long-term User Profile memory, OpenTelemetry GenAI observability & Prometheus metrics
- Built-in File, MySQL, Redis, and Qdrant store drivers, plus Cron scheduled and HMAC-verified Webhook Agent triggers
- `flico-agent-eval` offline regression evaluation CLI with LLM-as-a-Judge scoring, concurrent runs, multi-variant A/B comparison, baseline regression diff, and CI exit codes

## Clone and Run from GitHub

Requires Node.js 22.22.3 (specified in `.nvmrc`) and npm 10.

```bash
git clone https://github.com/flicoH/flicoAgent agent
cd agent
nvm install  # If using nvm; reads .nvmrc
nvm use      # Skip these two nvm commands if the required Node.js version is already active
npm ci
npm run build
node -e "require('./index').frontendBuild('production')"
node -e "require('./index').serverStart()"
```

`npm run build` compiles the backend to `dist/`. The frontend build generates `app/public/dist/entry.dashboard.tpl` and static assets under `app/public/dist/prod/`. These files must be generated locally after cloning.

Open the [sample Dashboard](http://localhost:8080/view/dashboard), or run in another terminal:

```bash
curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  http://localhost:8080/view/dashboard
```

Returning `200` confirms Nest rendered the page template successfully. This check requires no database or model API keys. Dashboard business data and features still depend on project configuration, business data, and API signature verification.

### Frontend Development Mode

Run `npm run build` first, then run two terminals from the repository root:

```bash
# Terminal 1: Vite dev server generating templates that reference dev assets
node -e "require('./index').frontendBuild('local')"

# Terminal 2: Nest server
node -e "require('./index').serverStart()"
```

Still open `http://localhost:8080/view/dashboard`; Vite serves dev assets from `http://127.0.0.1:9002`. After finishing development, re-run the production frontend build to generate templates referencing production assets.

## Using as a Business Project Dependency

Once published to npm, install it in your business project:

```bash
npm install @flicoh/agent
```

Prepare the business directory structure. The framework looks up configuration, static pages, build artifacts, and data directories under `process.cwd()`:

```text
business-app/
├── config/
│   ├── config.default.js
│   ├── config.local.js       # Local secrets; do not commit
│   ├── config.beta.js        # Optional
│   └── config.prod.js        # Optional
├── app/
│   ├── public/               # Page templates and static files
│   └── pages/                # Business Vue/Vite pages (optional)
├── src/
│   ├── modules/              # Business Nest modules (optional)
│   ├── skills/               # Skill definitions (optional)
│   └── agents/               # Agent definitions (optional)
└── dist/                     # Compiled business artifacts
    ├── modules/**/*.module.js
    ├── skills/**/*.skill.js
    └── agents/**/*.agent.js
```

Start from the business project root. If your project has TypeScript business modules, Skills, or Agents, compile them to the `dist/` paths above first:

```bash
node -e "require('@flicoh/agent').serverStart()"
```

The framework scans Nest modules in `dist/modules/`, along with Skill and Agent definitions; missing directories result in empty extensions for the corresponding capabilities. Business Nest modules must export classes decorated with Nest module metadata; Skill and Agent files must use `default export` matching their interface definitions. Agents can reference Prompt modules relative to their compiled file locations.

If the business project builds frontend assets using the Vite configuration provided by this package:

```bash
node -e "require('@flicoh/agent').frontendBuild('local')"       # Dev server
node -e "require('@flicoh/agent').frontendBuild('production')"  # Production build
```

## Configuration

Copy or create `config/config.default.js`. Framework defaults live in `config/config.default.js` inside the package and can be overridden in your business `config/`. Loading precedence from lowest to highest is: framework defaults, business `config.default.js`, current environment config, and `serverStart(options)` bootstrap options. The `ai` and `agentConfig` objects are deep-merged; other top-level keys override earlier layers. TypeScript projects can import configuration and extension contracts such as `BootstrapOptions`, `AiOptions`, `RagOptions`, `RagMode`, `VectorStore`, and `ConfigService` from `@flicoh/agent` or `@flicoh/agent/nest`.

Environment selection:

| Environment Variable | Business Config Loaded | Default |
| --- | --- | --- |
| `_ENV` | `local` → `config.local.js`, `beta` → `config.beta.js`, `production` → `config.prod.js` | `local` |
| `__ENV` | Same as above; used only when `_ENV` is unset | `local` |

Environment config files live under `config/` in the working directory and are skipped if missing. `config.bate.js` in this repo is a legacy filename; pre-release overrides must use `config.beta.js`.

Example `config/config.default.js`:

```js
module.exports = {
  name: 'my-business-app',
  // Optional: page routing and other business settings
  apiSignVerify: {
    // Only list API paths intentionally exempt from signature verification
    whiteList: [],
  },
};
```

Example `config/config.local.js` (never commit real secrets to Git):

```js
module.exports = {
  ai: {
    llm: {
      default: 'qwen',
      models: {
        qwen: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },
    embedding: {
      default: 'qwen-embedding',
      models: {
        'qwen-embedding': {
          provider: 'dashscope-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'text-embedding-v3',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },
    // Writable data directories relative to the business project root
    store: {
      trace: 'data/trace',
      memory: 'data/memory',
      vector: 'data/vector.json',
    },
  },
};
```

LLM/Embedding API keys are only required when the corresponding capability is invoked. Embedding providers support `dashscope-compatible` and `openai-compatible`; built-in LLM provider is `openai-compatible`, supporting `temperature`, `maxTokens`, `topP`, `timeoutMs`, `fallbacks`, and `circuitBreaker` across global `ai.llm`, per-model, and `AgentDefinition` levels (see [Agent Operations Guide](docs/agent-operations.md#llm-推理参数主备-fallback-与熔断)). `ai.mcp` is disabled by default; configure servers and enable it to use MCP. Business options can also be passed via `require('@flicoh/agent').serverStart({ name: 'my-app' })`.

## Pages and Endpoints

- Nest HTTP server listens on port `8080`.
- The page controller resolves `/view/:page` to `app/public/dist/entry.:page.tpl` in the business project.
- Static assets are served from `app/public/` in the business project.
- Built-in project API paths include `/api/project`, `/api/project/list`, and `/api/project/model_list`.
- Project and business APIs use `s_sign` and `s_t`. `apiSignVerify.whiteList` exempts specific business API paths.
- AI APIs use separate authorization; see [OpenAPI](docs/openapi.json) for contracts. For run management, knowledge base, approvals, delegation, and CI integration, see [Agent Operations Guide](docs/agent-operations.en.md).

Page templates and business routes depend on business project config and artifacts; cloning this framework alone does not include business project data or database contents.

### AI API Authentication

Browsers continue to use existing signature headers. Business apps configure `ai.access.authorize(request)`, which validates the active login session and returns `{ scope, agents?, skills?, ragRead?, ingest? }`. `scope` is generated server-side to isolate threads and Traces. Use `agents` to restrict runnable Agents and `skills` to restrict directly invocable Skills. Returning `null` rejects the request.

For service-to-service calls, configure `ai.access.keys.<keyId>` on the server with `{ secret, scope?, agents?, skills?, ragRead?, ingest? }`. Clients send the following headers:

| Header | Value |
| --- | --- |
| `x-agent-key-id` | Caller key ID |
| `x-agent-nonce` | Unique random value per request (e.g., UUID) |
| `s_t` | 13-digit Unix millisecond timestamp |
| `s_sign` | Hex HMAC-SHA256 of the message below |

The message to sign concatenates `keyId`, uppercase HTTP method, request path with raw query string, `s_t`, `nonce`, and the hex SHA-256 of the raw request body, joined by newlines (empty body hashes the empty byte sequence). Signatures allow a 5-minute clock skew window, and nonces prevent replay within a single process. Multi-instance deployments can validate nonces at the API gateway.

Legacy HTTP threads and Traces lack authorization ownership and must be migrated by the business app with explicit ownership. Trace records include `scope`. Thread storage keys use `scope-` followed by the hex SHA-256 of `JSON.stringify([scope, threadId])`.

### SSE and Storage

- Agent streams emit `start`, `step`, and `delta`, ending with `done` on success. On `delta_reset`, clear temporary answer text while keeping steps. Chat streams emit `delta` and `done` (plus `delta_reset` when falling back mid-stream). Failures after stream start are returned as `error` events, and heartbeats are sent while idle.
- Skill and Tool `inputSchema` definitions are validated before execution. `ai.tools.serviceInvoke` maps service names to arrays of exposed method names, e.g., `{ ProjectService: ['getProjectDetail'] }`.
- `ai.store.trace` supports `file` (default), `mysql`, `redis`, or `use` factories; `ai.store.memory` supports `file` (default), `mysql`, `postgres`/`pgsql`, `redis`, or `use` factories (with optional standalone `connection` for MySQL/PostgreSQL); `ai.store.vector` supports `file`, `mysql`, `qdrant`, or `use` factories. Multi-instance session stores coordinate concurrent turns via `MemoryStore.runTurn` locks (MySQL `GET_LOCK`, PostgreSQL `pg_try_advisory_xact_lock`, Redis lock). Default file stores target single-instance deployments.
- The knowledge base supports document listing, index deletion, rebuilds, retrieval preview, Wiki topic page reading, and chunk location. Sources can come from a file directory or MySQL, and vector indexes support file, MySQL, and Qdrant backends. Retrieval supports raw `rag`, LLM `wiki`, and `hybrid` modes (`ai.rag.mode`). See [RAG Knowledge Base](docs/agent-operations.en.md#rag-knowledge-base) for connection config and citation lookup.

## npm Scripts

| Script | Description |
| --- | --- |
| `npm run build` | Compile Nest/TypeScript code to `dist/` |
| `npm run build:watch` | Watch mode compilation |
| `npm run eval -- --help` | Show offline evaluation CLI help (run `npm run build` first) |
| `npm test` | Run Mocha tests (`__ENV=local`) |
| `npm run lint` | Run ESLint on JS/Vue files |

## Directory Structure

| Path | Contents |
| --- | --- |
| `app/main.ts`, `app/app.module.ts` | Nest bootstrap and module assembly |
| `app/modules/` | Built-in project, view, and fallback modules |
| `app/ai/` | AI Runtime, LLM, Embedding, RAG, MCP, Skill, Agent, and store interfaces |
| `app/pages/` | Framework Vue pages and components |
| `app/public/` | Framework public assets and templates |
| `app/vite/` | Vite multi-page build config |
| `config/` | Framework default and environment configs |
| `model/` | Model entrypoints |
| `test/` | Nest and AI unit/integration tests |

### Token Usage

Agent synchronous responses, SSE `done` payloads, and Trace records can all include `usage` (`inputTokens`, `outputTokens`, `totalTokens`). Usage is recorded once per model call even when multiple tools are requested in that turn. Planning steps in Trace show per-turn usage, where `usage: null` means the provider did not report usage for that turn. Custom providers can report usage via `LlmChatResult.usage`.

Query single-run consumption via `GET /api/ai/trace/{runId}/usage`, returning `{ success: true, data: { runId, usage } }`. Totals only sum usage actually reported by models; runs without reported usage return `usage: null`.

### Agent Loop Modes

Select the execution loop mode via `AgentDefinition.mode` in `app/agents/*.agent.ts`. Defaults to `react` when omitted.

```ts
import type { AgentDefinition } from '@flicoh/agent';

export default {
  name: 'report-reviewer',
  mode: 'reflection',
  maxReflectionRevisions: 1,
  skills: [],
  tools: [],
} satisfies AgentDefinition;
```

| `mode` | Execution Flow |
| --- | --- |
| `react` | Iteratively selects tools and observes results until producing a final answer |
| `plan-and-execute` | Generates an ordered JSON step list, executes each step in turn, and synthesizes results |
| `reflection` | Generates a draft, reviews it, revises on feedback if needed, and re-reviews |

`maxReflectionRevisions` defaults to `1`; setting `0` reviews only once. If review fails after reaching the revision limit, the final draft is returned and the review step records `REFLECTION_LIMIT`. Plan-and-Execute follows the initially generated steps for that run. Dedicated planning, review, and synthesis stages have no tool execution permissions.

All model stages count toward `ai.runtime.maxIterations`, and toward the shared run-tree budget when delegation is used. Reflection requires at least four model calls to complete one revision and re-review (plus any tool-call turns). Child Agents use their own `mode`. Sync and SSE endpoints still invoke by Agent name, and `GET /api/ai/agent/graph?mode=reflection` inspects the topology of a given mode.

### Structured Output (`outputSchema`)

Declare `outputSchema` (JSON Schema) and optional `maxOutputRetries` (default `2`) on `AgentDefinition` to automatically inject schema instructions, validate final JSON strictly with `ajv`, and trigger bounded repair retries when output is malformed. On success, synchronous runs, SSE `done`, and Trace records return both canonical JSON string `output` and parsed `structuredOutput`; when retries are exhausted, the terminal step records `INVALID_STRUCTURED_OUTPUT`.

### Parallel Tool Execution & Built-in General Toolkit

- **Bounded Parallel Tool Calls**: Multi-call turns (including concurrent `agent-delegate` sub-agents) run with bounded concurrency (`ai.runtime.toolConcurrency` or per-Agent `toolConcurrency`, default `4`), placing an automatic concurrency barrier before any approval-required capability and persisting steps/observations in deterministic original order.
- **Unified Timeout & Output Truncation**: All Skills, built-in Tools, and MCP Tools are guarded by `ai.tools.timeoutMs` (default `30000`, returning `TOOL_TIMEOUT`) and `ai.tools.maxOutputChars` (default `16000`, flagging `truncated: true`), with per-capability overrides.
- **Built-in General Tools**: Alongside `retrieve` and `service-invoke`, adds SSRF-hardened `http-request` (default-deny host/method allowlists, private-network blocking, redirect re-validation, streaming byte cap), read-only `sql-query` (single-statement read-only SQL check, CTE-aware table ACL, row limit), and zero-`eval` `calculator`.

### Token-Budget Memory, Summarization & Thread Management APIs

- **Token Budget & Incremental Summarization**: Configure `maxContextTokens` and `summarization: { enabled: true }` under `ai.store.memory` (or `ai.memory`) to trim historical turns by multilingual token budget and incrementally summarize older turns into persistent `summary` state (automatically injected as context on subsequent turns, with graceful fallback on summarizer failure).
- **Scoped Thread Management APIs**: Exposes `GET /api/ai/threads`, `GET /api/ai/threads/:threadId`, `PATCH /api/ai/threads/:threadId`, `POST /api/ai/threads/:threadId/clear`, and `DELETE /api/ai/threads/:threadId` with strict `scope` and `access.agents` isolation across File, MySQL, PostgreSQL (`postgres`/`pgsql`, DDL in [docs/ai-store-postgres.sql](docs/ai-store-postgres.sql)), and Redis `MemoryStore` drivers.

### Structure-Aware RAG Chunking, Reranker & Metadata ACL Filtering

- **Markdown Chunking & Frontmatter**: Set `ai.rag.chunk.strategy: 'markdown'` for heading/paragraph-aware chunking that keeps fenced code blocks and pipe tables intact, records `meta.headingPath`, and extracts leading YAML frontmatter metadata (also inherited by compiled Wiki sections).
- **Pluggable Rerankers**: Configure `ai.rag.rerank` with built-in zero-dependency `lexical` (multilingual BM25 + vector fusion), standard `http` `/rerank` endpoints (Cohere/Jina/TEI/DashScope), or custom `use` providers, with candidate over-fetching, `minScore` thresholds, and graceful fallback on error.
- **Pre-TopK Metadata ACL Filtering**: Combines global `ai.rag.acl.enforceScope`, caller `AgentRunAccess.ragFilter`, `AgentDefinition.ragFilter`, and `POST /api/ai/rag/preview` `filter` via strict logical AND intersection before TopK across File, MySQL, and Qdrant drivers to prevent cross-tenant recall. See [Structure-Aware RAG Chunking, Reranker & Metadata ACL Filtering](docs/agent-operations.en.md#structure-aware-rag-chunking-reranker--metadata-acl-filtering).

### Full MCP Protocol & Reverse MCP Server

- **Complete MCP Client Protocol**: Extends `McpClient` beyond `tools/*` to support `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get`, `ping`, `onNotification`, and cursor pagination; adds builtin `mcp-resource` and `mcp-prompt` tools for Agents to consume external MCP resources and prompts.
- **Crash Auto-Reconnect & HTTP Session Recovery**: `ai.mcp.servers[].reconnect` provides exponential-backoff child process respawn on unexpected stdio exit (with deduplicated on-demand reconnect) and transparent Streamable HTTP `404` session re-handshake; `optional: true` allows non-blocking startup degradation.
- **MCP Management APIs**: Adds `GET /api/ai/mcp/servers`, `POST /api/ai/mcp/servers/:name/ping`, `POST /api/ai/mcp/servers/:name/reconnect`, `GET /api/ai/mcp/resources`, `POST /api/ai/mcp/resources/read`, `GET /api/ai/mcp/prompts`, and `POST /api/ai/mcp/prompts/get`.
- **Reverse MCP Server (Streamable HTTP + Stdio)**: Setting `ai.mcp.server.enabled: true` exposes registered Skills, Agents (excluding `delegationOnly` and approval-gated capabilities), RAG/Wiki/Trace resources, and prompts as a standard MCP `2025-03-26` server:
  - **Streamable HTTP**: `POST /api/ai/mcp` and `DELETE /api/ai/mcp` with scope-bound `mcp-session-id` management and auth via `ai.mcp.server.tokens` (`Authorization: Bearer <token>` / `x-mcp-token`), HMAC signatures, or business sessions;
  - **Stdio CLI**: `npx flico-mcp-server [--scope <scope>] [--agents <a,b>] [--skills <s1,s2>] [--rag-read] [--no-client-mcp]` redirects startup logs to `stderr` for clean JSON-RPC stdio integration with Cursor, Claude Desktop, or `McpClient`.

### Output Guardrails, PII Redaction, Cost Accounting & Tenant Quotas

- **Full-Lifecycle Guardrails & PII Auto-Redaction**: Configure `output`, `toolOutput`, `toolInput`, and `pii` under `ai.guardrail` to block or mask sensitive content (phone numbers, national IDs, emails, Luhn-verified bank cards, API keys/tokens/private keys, and custom rules) with automatic SSE output buffering to prevent premature streaming leaks.
- **Automatic Model Cost Estimation**: Configure `ai.llm.models.<name>.pricing` (or `ai.llm.pricing`) to compute per-step costs across primary/fallback models and expose `cost` in `RunResult`, `TraceRun`, `GET /api/ai/trace/:runId/usage`, and `POST /api/ai/chat`.
- **Tenant Rate Limits & Daily Quotas**: Configure `ai.quota` (`default`/`scopes`/`keys`/`agents` + Memory/Redis counters) for QPS/RPM rate limits and daily token/cost caps (returning HTTP `429` with `Retry-After`), plus `GET /api/ai/quota` for scoped quota inspection. See [Output & Tool Guardrails, PII Redaction, Cost Accounting & Tenant Quotas](docs/agent-operations.en.md#output--tool-guardrails-pii-redaction-cost-accounting--tenant-quotas).

### Intelligent Model Routing, Isolated 3-Layer Cache & Per-Task Cost Cap

> **Optional / Opt-in (Disabled by Default)**: All three features are optional and can be omitted or explicitly disabled without affecting existing behavior:
> - **Disable smart routing**: Omit `ai.llm.routing` (or set `routing: { strategy: 'ordered', budget: { enabled: false } }`) to keep the original `ai.llm.default -> fallbacks` order without task classification or budget-based model downgrade;
> - **Disable caching**: Omit `ai.cache` (or set `cache: { enabled: false }`), disable individual layers (e.g. `semantic: { enabled: false }`), or pass `noCache: true` per request;
> - **Disable per-task cost cap**: Omit `ai.runtime.maxCostPerTask` / `maxTokensPerTask` (as well as quota, Agent, and request `maxCost` / `maxTokens` fields) to skip per-task cost enforcement.

- **Task-Aware Smart Routing (`ai.llm.routing.strategy: 'smart'`)**: Automatically classifies or accepts explicit `taskType`, selecting compatible models based on `capabilities`, `contextWindow`, and `pricing` (with optional overrides under `ai.llm.routing.tasks`):

  | Task Type (`taskType`) | Default Routing Policy |
  |---|---|
  | Simple Q&A (`simple_qa`) | Low-cost compatible model (`tier: 'economy'` / lowest estimated cost) |
  | Complex Reasoning (`complex_reasoning`) | High-capability reasoning model (`capabilities.reasoning` / `tier: 'reasoning'`) |
  | Image Analysis (`image_analysis`) | Multimodal model (`capabilities.multimodal: true`) |
  | KB Summarization (`kb_summary`) | Low-cost long-context model (`capabilities.longContext: true` or large `contextWindow`, cheapest first) |
  | Data Extraction (`data_extraction`) | Strong structured-output model (`capabilities.structuredOutput`) |
  | Budget Near Limit (`ai.llm.routing.budget`) | Triggers `downgrade`, `warn`, `downgrade_and_warn`, or `block` once utilization crosses `warningThresholdRatio` while preserving multimodal/tool compatibility |

- **Isolated 3-Layer Caching (`ai.cache`)**: Supports **Model Response Cache (`response`)**, **Semantic Cache (`semantic`)**, and **Embedding Cache (`embedding`)** backed by in-memory LRU or Redis. Every layer is strictly partitioned across four isolation dimensions: **Tenant (`scope`) × Permission Fingerprint (roles/department/allowlists/`ragFilter`) × Model Version (`version || model`) × Knowledge Base Version (auto-bumped on RAG upsert/delete/rebuild/tagging)**, with admin APIs `GET /api/ai/cache/stats` and `POST /api/ai/cache/invalidate`.
- **Per-Task Cost Cap**: Configure `maxCostPerTask` / `maxTokensPerTask` globally (`ai.runtime`), per quota (`ai.quota`), per Agent (`defineAgent`), or per request (`maxCost` / `maxTokens`). Effective caps take the strictest minimum (callers can only tighten, never loosen, admin caps), enforce pre-call checks with dynamic `maxTokens` clamping, carry across multi-turn loops, approval resumes, and delegated child runs, and fail fast with HTTP `429` (`TASK_COST_LIMIT_EXCEEDED`).

```js
// Full configuration example for config/config.local.js (or config.default.js / serverStart({ ai }) / AppModule.register({ ai }))
module.exports = {
  ai: {
    // 1. Model pool, capabilities, pricing, versions, and smart routing
    llm: {
      default: 'standard',
      fallbacks: ['cheap', 'reasoning', 'vision', 'longctx_cheap', 'structured'],

      routing: {
        strategy: 'smart',                       // 'ordered' | 'cost' | 'latency' | 'balanced' | 'smart'
        autoClassify: true,                      // Auto-detect taskType (defaults to true under 'smart')
        // pool: ['cheap', 'standard', 'reasoning', 'vision', 'longctx_cheap', 'structured'],

        // Optional: explicit per-task model overrides (omit to auto-match by capabilities & cost)
        tasks: {
          simple_qa: { models: ['cheap'], strategy: 'cost' },
          complex_reasoning: { models: ['reasoning'] },
          image_analysis: { models: ['vision'] },
          kb_summary: { models: ['longctx_cheap'], minContextWindow: 64000 },
          data_extraction: { models: ['structured'] },
        },

        // Optional: auto-classification thresholds
        simpleMaxTokens: 300,
        complexMinTokens: 1200,
        kbSummaryMinTokens: 600,
        longContextMinWindow: 32768,

        // Budget near-limit policy (tracks both daily quota and per-task cost cap)
        budget: {
          enabled: true,
          warningThresholdRatio: 0.8,            // Trigger when utilization >= 80%
          action: 'downgrade_and_warn',          // 'downgrade' | 'warn' | 'downgrade_and_warn' | 'block'
          downgradeModels: ['cheap'],            // Optional: explicit downgrade chain (defaults to cheapest compatible model)
          allowDowngradeOnExplicitModel: false,  // Whether to downgrade even when caller explicitly specifies `model`
        },
      },

      models: {
        cheap: {
          provider: 'openai-compatible',
          baseURL: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          version: '2025-05',                    // Model version for cache isolation (falls back to `model`)
          apiKey: process.env.DEEPSEEK_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.27, outputPerMillion: 1.1, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, tier: 'economy' },
        },
        reasoning: {
          provider: 'openai-compatible',
          baseURL: 'https://api.deepseek.com/v1',
          model: 'deepseek-reasoner',
          version: '2025-05',
          apiKey: process.env.DEEPSEEK_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.55, outputPerMillion: 2.19, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, reasoning: 'high', tier: 'reasoning' },
        },
        vision: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-vl-max',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 32000,
          pricing: { inputPerMillion: 1.6, outputPerMillion: 4.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: true, tier: 'standard' },
        },
        longctx_cheap: {
          provider: 'openai-compatible',
          baseURL: 'https://api.moonshot.cn/v1',
          model: 'kimi-k2.6',
          version: '2025-06',
          apiKey: process.env.MOONSHOT_API_KEY,
          contextWindow: 128000,
          pricing: { inputPerMillion: 0.3, outputPerMillion: 0.6, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, longContext: true, tier: 'economy' },
        },
        structured: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.8, outputPerMillion: 2.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, structuredOutput: 'high', tier: 'standard' },
        },
        standard: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.8, outputPerMillion: 2.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, tier: 'standard' },
        },
      },
    },

    // 2. Embedding model config (`version` isolates Embedding Cache entries)
    embedding: {
      default: 'text-embedding-v3',
      models: {
        'text-embedding-v3': {
          provider: 'dashscope-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'text-embedding-v3',
          version: 'v3',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },

    // 3. Isolated 3-layer cache (Tenant x Permission x Model Version x KB Version)
    cache: {
      enabled: true,
      store: {
        driver: 'memory',                        // 'memory' (LRU+TTL) or 'redis' with `client`
        // driver: 'redis',
        // prefix: 'flico',
        // client: redisClient,
      },
      response: {
        enabled: true,
        ttlMs: 300_000,
        maxEntries: 1000,
        maxTemperature: 0.2,
        cacheToolCalls: false,
      },
      semantic: {
        enabled: true,
        ttlMs: 300_000,
        maxEntries: 1000,
        maxEntriesPerPartition: 200,
        similarityThreshold: 0.92,
        maxTemperature: 0.2,
        // embeddingModel: 'text-embedding-v3',
        fallbackLocalEmbedding: true,
      },
      embedding: {
        enabled: true,
        ttlMs: 3_600_000,
        maxEntries: 10000,
      },
    },

    // 4. Global per-task cost and token caps
    runtime: {
      maxIterations: 5,
      maxCostPerTask: 0.5,
      maxTokensPerTask: 50000,
      taskBudgetWarningRatio: 0.8,
      taskBudgetNearLimitAction: 'downgrade_and_warn',
    },

    // 5. Optional tenant / key / Agent quota & per-task cap overrides
    quota: {
      enabled: true,
      budgetMode: 'hard',                        // 'soft' | 'hard'
      default: {
        dailyCost: 20,
        dailyTokens: 1_000_000,
        maxCostPerTask: 0.5,
      },
      scopes: {
        'tenant-vip': { dailyCost: 200, maxCostPerTask: 2.0 },
      },
      agents: {
        'deep-analyst': { maxCostPerTask: 1.5 },
      },
    },
  },
};
```

### Built-in Frontend Agent Studio (`/view/ai-studio`)

- Built on the existing Vue 3 + Vite 8 + Element Plus + Pinia + ECharts + Vue Flow stack. Run `frontendBuild('production')` (or `frontendBuild('local')`) and open `/view/ai-studio`.
- [Runtime quality and routing](docs/runtime-quality.md) covers per-model concurrency limits, cost and latency routing, trace replay with breakpoints, rule-based online evaluation and user ratings.
- Includes seven views, covering [Visual Workflows](docs/visual-workflows.md) (drag-and-drop editing, breakpoints, publishing and rollback), **Playground** (thread CRUD, SSE streaming chat, multimodal image/document attachments, collapsible step timeline, XSS-safe `[cite:...]` citation drawer, inline approvals, and cross-session User Profile memory drawer), **Runs / Graph / Approval** (pending approval queue, run history, ECharts state-graph topology & delegation tree), **RAG / Wiki** (retrieval preview with Metadata ACL filters, index rebuild & LLM Wiki browser), **Analytics** (ECharts token/latency/status charts, live quota bars, E13 OpenTelemetry GenAI spans/latency percentiles/Prometheus metrics, and desensitized runtime config), **Triggers** (E14 Cron schedules, HMAC Webhook management, and execution audit log), and **Access** (dual-mode multi-user & multi-tenant console: Mode A API Key management/rotation, Mode B business user/role/department bindings, scope quota policies, and an effective access simulator). See [Built-in Frontend Agent Studio](docs/agent-operations.en.md#built-in-frontend-agent-studio-viewai-studio).

### Multi-Tenant & Multi-User Registration (Dual Mode)

Tenants are isolated by `scope` and can be registered or onboarded in three ways (changes apply live without restarting):

1. **Visual Registration in Agent Studio (`/view/ai-studio/access`)**:
   - Create a tenant `scope` policy (QPS/RPM/daily token/cost caps, default allowlists, forced RAG ACL) under **Scope Quota Policies**;
   - **Mode A (API Key)**: Issue scoped API keys under **Mode A · API Keys** (one-time plaintext secret reveal, rotation, optional AES-256-GCM at-rest encryption);
   - **Mode B (Business User / Role / Department)**: Map `user`, `role`, or `department` subjects to a `scope` with permissions and quotas (merged in `department → role → user` precedence).
   - In local zero-config mode, keep **Session / Default Local Sign** in Auth Settings to bootstrap the first `admin: true` key; access automatically tightens once an admin credential exists.
2. **Programmatic Admin HTTP APIs** (requires `admin: true`, suitable for SaaS provisioning workflows):
   - `POST /api/ai/access/scopes` (create/update tenant scope policy)
   - `POST /api/ai/access/keys` and `POST /api/ai/access/keys/:keyId/rotate` (issue/rotate Mode A keys)
   - `POST /api/ai/access/bindings` (create Mode B user/role/department bindings)
   - `POST /api/ai/access/preview` (simulate effective permissions, RAG ACL, and quotas)
3. **Static Config & Business Identity Callback (`config/config.*.js`)**:
   ```js
   module.exports = {
     ai: {
       access: {
         // Policy store: 'file' (default data/access-policies.json), 'memory', 'mysql', 'redis', or custom `use`
         store: { driver: 'file' },
         // Optional AES-256-GCM key for encrypting dynamic API key secrets at rest (or env FLICO_ACCESS_ENCRYPTION_KEY)
         encryptionKey: process.env.FLICO_ACCESS_ENCRYPTION_KEY,
         // Mode A: static admin/tenant keys (read-only in Studio)
         keys: {
           admin: { secret: process.env.AI_ADMIN_SECRET, scope: 'platform', admin: true },
         },
         // Mode B: resolve logged-in business user; framework automatically merges dynamic bindings & dual-layer quotas
         resolveIdentity: async (req) => {
           const user = await verifyBusinessSession(req);
           if (!user) return null;
           return { userId: user.id, roles: user.roles, department: user.dept, scope: user.tenantId, admin: user.isAdmin };
         },
       },
     },
   };
   ```

See [Dual-Mode Multi-User & Multi-Tenant Management](docs/agent-operations.en.md#dual-mode-multi-user--multi-tenant-management-apiaiaccess) for full details.

### Multi-Agent Delegation

Configuring `delegates` on an Agent allows calling listed child Agents through the reserved `agent-delegate` tool. Parent execution steps expose `childRunId`, and child Traces include `parentRunId`, `rootRunId`, and `delegationDepth`. See [Agent Delegation Guide](docs/agent-delegation.en.md) for configuration and offline testing.

### OpenTelemetry (GenAI Conventions) Observability & Aggregated Metrics

- **GenAI Spans & W3C Trace Propagation**: Enabling `ai.observability` emits OpenTelemetry GenAI Semantic Convention spans for every Agent run (`invoke_agent`), model turn (`chat`), tool/skill execution (`execute_tool`), RAG retrieval (`retrieve`), delegation (`delegate_agent`), guardrail interception, approval, and fallback. Multi-agent delegations inherit the same `traceId` and link `parentSpanId` to the parent delegate span. `captureContent` defaults to `false` for privacy.
- **Zero-Dep OTLP/HTTP JSON Exporter**: Configure `ai.observability.otlp.endpoint` (with optional `headers`, `batchSize`, `flushIntervalMs`) to batch-export standard OTLP/HTTP JSON directly to Langfuse, Arize Phoenix, Jaeger, Grafana Tempo, or OpenTelemetry Collector, or plug in a custom `exporter`.
- **Metrics & Prometheus Endpoints**: Exposes scoped `GET /api/ai/observability/metrics` (run counts, tokens, estimated cost, error rates, p50/p95/p99 latencies), `GET /api/ai/observability/prometheus` (Prometheus text exposition format), `GET /api/ai/observability/spans`, and `POST /api/ai/observability/flush` (requires `admin`/`ingest`).

### Cron Scheduled & Webhook Event Triggers

- **Cron Scheduler**: Define static (`ai.triggers.cron`) or dynamic 5-field cron schedules (`*/n`, ranges, lists, and `@hourly`/`@daily`/`@weekly`/`@every_minute` aliases) with per-minute deduplication, `maxConcurrentRuns` overlap prevention, manual firing, and graceful shutdown cleanup.
- **Webhook Triggers**: Configure `ai.triggers.webhooks` to trigger Agents via `POST /api/ai/triggers/webhooks/:id` with independent HMAC-SHA256 verification (`x-webhook-signature` / `x-hub-signature-256` with `timingSafeEqual`), optional replay window, `allowedEvents` filtering, `{{payload.*}}` template interpolation, and `threadIdPath` correlation.
- **Trigger Management APIs**: Exposes `GET /api/ai/triggers` (secrets masked), `POST/DELETE /api/ai/triggers/cron`, `POST /api/ai/triggers/cron/:id/fire`, `POST/DELETE /api/ai/triggers/webhooks`, and `GET /api/ai/triggers/executions`.

### Multimodal Inputs & Cross-Session Long-Term Memory (User Profile)

- **Multimodal Content & Attachment Parsing**: `POST /api/ai/chat`, `/api/ai/chat/stream`, and `/api/ai/agent/run*` accept `LlmContentPart[]` (`text`, `image_url`, `file`) and `{ text?, content?, attachments? }` payloads in addition to plain text. Validates URL schemes (blocking `javascript:`/`file:`), automatically parses Base64 attachments (PDF/DOCX/XLSX/CSV/HTML/MD/TXT) via the built-in document parser, runs input guardrails and PII redaction across text and parsed attachment text while preserving images, and stores compact attachment summaries in conversation checkpoints.
- **Cross-Session User Profile Memory**: Enabling `ai.memory.longTerm.enabled: true` persists durable user preferences, constraints, profile attributes, and goals isolated strictly by `scope + userId` across `file`, `memory`, `mysql` (DDL in [docs/ai-store-mysql.sql](docs/ai-store-mysql.sql)), `postgres`/`pgsql` (DDL in [docs/ai-store-postgres.sql](docs/ai-store-postgres.sql)), and `redis` drivers. Retrieves top-K relevant facts into the system prompt before execution and performs asynchronous post-run extraction (`hybrid` LLM + heuristic fallback) with deduplication and PII redaction.
- **User Profile APIs**: Exposes `GET /api/ai/memory/profile`, `POST /api/ai/memory/profile/facts`, `DELETE /api/ai/memory/profile/facts/:factId`, `DELETE /api/ai/memory/profile`, and admin `GET /api/ai/memory/profiles`.
- **Short-Term & Long-Term Memory Storage Configuration** (`config/config.*.js`; each layer can choose its own driver, and MySQL/PostgreSQL accept an optional standalone `connection` Knex instance):
  ```js
  module.exports = {
    // For PostgreSQL, install `pg` in your business app and run docs/ai-store-postgres.sql (or docs/ai-store-mysql.sql for MySQL)
    db: { client: 'pg', connection: process.env.PG_URL },
    ai: {
      store: {
        // Short-term thread memory: 'file' (default data/memory) | 'mysql' | 'postgres' | 'pgsql' | 'redis', or custom `use`
        memory: {
          driver: 'pgsql',
          namespace: 'my_app',
          lockTimeoutSeconds: 10,
          // connection: pgKnex, // Optional standalone PG connection when global `db` uses MySQL
          maxTurns: 20,
          maxContextTokens: 8000,
          summarization: { enabled: true, triggerTokens: 6000, keepRecentMessages: 6 },
        },
      },
      memory: {
        // Cross-session long-term memory (disabled by default; requires caller `userId`)
        longTerm: {
          enabled: true,
          mode: 'hybrid', // 'hybrid' | 'llm' | 'heuristic'
          topK: 5,
          maxFactsPerUser: 50,
          // 'file' (default data/user-memory) | 'memory' | 'mysql' | 'postgres' | 'pgsql' | 'redis', or custom `use`
          store: { driver: 'pgsql', namespace: 'my_app' },
        },
      },
    },
  };
  ```

### Offline Evaluation

Install the `@flicoh/agent` version containing the CLI in your business project, start the test server, and provide `AGENT_EVAL_KEY_ID` and `AGENT_EVAL_SECRET` via environment variables:

```sh
# Standard offline regression evaluation
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 --out ./eval-report.json

# Concurrent run + LLM-as-a-Judge scoring + baseline regression diff (exits 10 on regressions)
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 \
  --concurrency 4 --judge-via-server \
  --baseline ./eval-baseline.json --fail-on-regression --out ./eval-report.json

# Multi-Agent / multi-model A/B comparison
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 \
  --compare v1=assistant-a,v2=assistant-b --concurrency 4 --judge-via-server
```

The CLI supports deterministic assertions (tool calls, RAG citations, permission rejections, multi-turn memory, regex matching, and latency caps) alongside `assert.llmJudge` semantic scoring (`faithfulness`, `relevance`, `correctness`, `conciseness`, `safety` via `--judge-via-server` or external `--judge-url`/`--judge-model`/`--judge-api-key`), bounded case concurrency (keeping turns within each case sequential), multi-variant A/B comparison, and baseline regression diffs. See [CI Offline Evaluation](docs/agent-operations.en.md#ci-offline-evaluation) for server configuration, case schema, and report fields.

## Troubleshooting

- **Missing model API key**: Verify the active environment config file exists, the environment name is set properly, and `apiKey` resolves to a valid environment variable.
- **Business modules, Skills, or Agents not loaded**: Ensure the process starts from the business project root and compiled outputs exist at `dist/modules/`, `dist/skills/`, and `dist/agents/` matching naming conventions.
- **Page template or static asset 404**: Check the business project's `app/public/` directory and build output; template paths must match `dist/entry.:page.tpl`.
- **Port in use**: Override the default port `8080` via `PORT`, config `port`, or `serverStart({ port })`.

## Development Spec

Requirements, implementation plans, and task lists for each part live in `sdd/`. Read the corresponding documents before starting implementation.

## License

`package.json` declares the license as ISC. Confirm consistency with source file copyright headers and project licensing before publishing or redistributing.
