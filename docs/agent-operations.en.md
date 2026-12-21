# Agent Operations Guide

[中文](agent-operations.md) | English

All endpoints below use the existing AI request signature or business session authorization. See [OpenAPI](openapi.json) for full schemas.

| Method & Path (all prefixed with `/api/ai`) | Usage |
| --- | --- |
| `POST /agent/runs` | Send `{ agent, input, threadId? }`; save `data.runId` upon receiving `202` |
| `GET /agent/runs?limit=20&offset=0` | List run summaries accessible to the current scope |
| `GET /agent/runs/:runId` | Inspect status, steps, output, token usage, pending approval, and failure reason |
| `GET /agent/runs/:runId/events?after=0` | SSE replay of persisted steps followed by live progress; pass the last received `sequence` as `after` on reconnect |
| `POST /agent/runs/:runId/cancel` | Cancel a queued, running, or waiting-approval run |
| `POST /agent/runs/:runId/approval` | Send `{ approvalId, approved }`; authorization requires `approve: true` |
| `GET /threads?limit=20&offset=0&agent=...` | List thread summaries accessible to the current scope & allowed agents (optional `agent` filter) |
| `GET /threads/:threadId` | Inspect a thread's message history and incremental summary |
| `PATCH /threads/:threadId` | Send `{ title }` to rename a thread |
| `POST /threads/:threadId/clear` | Clear thread messages and summary while keeping metadata and title |
| `DELETE /threads/:threadId` | Delete a thread and its persisted memory |
| `GET /quota` | Inspect the current caller's effective rate limits, daily used/remaining tokens and cost |
| `GET /rag/documents` | List indexed documents and chunk counts for the active knowledge source |
| `DELETE /rag/documents` | Send `{ docId }` to delete indexed chunks while keeping the original source |
| `POST /rag/rebuild` | Rebuild the index using the configured source, chunker, and embedding provider |
| `POST /rag/preview` | Send `{ query, topK?, filter? }` to preview retrieval hits, rerank scores, and citations (`filter` intersects server ACL) |
| `GET /rag/chunk?id=...` | Pass a URL-encoded `citations[].chunkId` to locate the chunk in the active index |
| `GET /rag/wiki/pages` | List published Wiki topic pages, titles, and section counts |
| `GET /rag/wiki/page?id=...` | Read a Wiki page's Markdown, related pages, and source evidence per section |

Async SSE streams emit `start`, sequenced `step`, status transition `status`, and terminal `done`. They replay structured progress; for token-by-token output, continue using `POST /agent/run/stream`. Synchronous and legacy streaming endpoints retain `runId`, `output`, `steps`, and `threadId`. When approval is required, responses return `status: "waiting_approval"` and `approval`; after submitting a decision, fetch the final result via run details or async SSE.

Run statuses are `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`, or `interrupted`. `modelDurationMs` sums planning call durations for that run; child runs are measured independently. When a provider does not report token usage, no estimated value is filled in. Both unauthorized and nonexistent runs return `404`.

Set `approval: 'required'` on a business Skill or Tool definition. Enable approval for built-in `service-invoke` via `ai.tools.serviceInvokeApproval: true`, and for MCP tools via per-server `approvalTools: ['tool-name']`. Each approval ID corresponds to a single pending call; duplicate decisions return `409`. Rejections feed a failure observation back to the model and allow execution to continue. External write operations can use `idempotencyKey` from the Skill/Tool context for downstream idempotency.

See [Agent Delegation Guide](agent-delegation.en.md) for delegation config, budget limits, and offline verification.

File stores and the in-process background queue target single-writer deployments. Up to 4 background tasks execute concurrently; when queued + running tasks reach 100, new submissions or approvals return `429` for retry. Waiting-approval runs can resume after process restart; queued or running runs are marked `interrupted` on next query. Cancellation propagates to models and capabilities supporting `AbortSignal`, but cannot undo already executed external side effects. Custom `TraceStore` implementations must implement `list` to support listing runs.

## Concurrency and Upgrade Notes

Bootstrap administration requires the `local` environment and a direct loopback connection; production and forwarded requests cannot use it. MCP reconnect/refresh writes require authenticated `admin` or `ingest` permission.

Trigger create/update/delete methods are now asynchronous: direct `TriggerService` callers must await them. Storage commits precede local publication and failures propagate. Custom stores used by non-admin callers must declare `supportsScopedMutations: true` and enforce `TriggerMutationGuard.scope` inside the write transaction or lock; otherwise writes are denied.

Failed approval enqueue restores the pending approval when no job was created. Workflow names and implementation digests are captured; strict detects drift and pinned rejects implementations it cannot restore safely. Bump Agent `version` when external behavior captured by workflow closures changes. Running jobs abort when their local lease expires after unsuccessful renewals; custom models and tools must honor `AbortSignal`.

Access policy `update` uses a cross-process file lock, MySQL row locks, or Redis Lua CAS. Redis clients must support `EVAL`. CAS retries can run the updater again, so updaters must only modify the snapshot and have no external side effects. `save` explicitly replaces the entire snapshot; use `update` for incremental changes.

User quota subjects now include scope: `user:<userId>` becomes `user:<JSON.stringify([scope, userId])>`, for example `user:["tenant-a","alice"]`. Existing user counters cannot be assigned automatically to a tenant, so new scoped counters start at zero; tenant counters remain unchanged. Upgrade at the daily rollover or migrate counters using known tenant ownership if preserving that day's user limits is required. Calls without scope retain the previous subject format.

Redis hard budgets require `EVAL` to commit usage and the settlement receipt together. Active model calls renew their budget reservations; failed renewals or expired reservations trigger the model's `AbortSignal`. Custom models must honor cancellation, and custom hard-budget `QuotaStore` implementations must provide `renewDailyReservation`. Reservations abandoned after process exit still expire by TTL.

MySQL and PostgreSQL checkpoints preserve versions and use conditional writes, including unique-key coordination of first writes. Stale concurrent saves return `409` with code `THREAD_VERSION_CONFLICT`. Custom `MemoryStore` implementations can declare `supportsOptimisticConcurrency: true` and enforce `expectedVersion` in `save`. Reload the thread before deciding whether to retry a conflict. Deleting a long-term fact advances the extraction generation so tasks started before deletion cannot restore stale facts.

### Multi-instance recovery in 1.0.10

Share the queue, Trace and a quota store supporting renewal and idempotent settlement. Queued and remote SSE subscriptions check Trace every 250 ms by default. Set `ai.runtime.remoteSubscribePollMs` to tune the interval. Workers renew hard-budget reservations while waiting for the preceding thread turn. MySQL queue and archive tables retry initialization independently on the next access.

File vector stores persist asynchronous rebuilds beside the index in `<index-file>.rebuild-jobs`. Set `ai.rag.rebuildJobsPath` for other drivers, which otherwise keep jobs in memory per store object. Mount the same writable directory on all replicas with exclusive file creation and atomic rename support. Use matching source keys, document paths, vector stores and embedding settings. Isolate each environment and restrict access to service accounts. Keep the job directory outside the source tree.

Nest checks for abandoned jobs at startup and every 10 seconds. After 30 seconds without progress and expiry of the execution lock, a worker can restart the scan under the same job ID. Embedding calls can repeat. Each job directory retains all active jobs and the 20 most recent terminal jobs.

## RAG Knowledge Base

Configure `ai.embedding`, the document source, and the vector store, then call `POST /api/ai/rag/rebuild` to build the index. Sources and indexes are configured independently. When an Agent enables the built-in `retrieve` tool, Agent retrieval and preview share the exact same configured index.

| Config | Values | Behavior |
| --- | --- | --- |
| `ai.rag.source.driver` | `file` (default), `mysql` | Indexes UTF-8 Markdown, TXT, JSON files or rows from the MySQL documents table. File directory resolves `ai.store.vector.fixturesPath`, then `ai.rag.fixtures.path`, defaulting to `data/fixtures`. |
| `ai.store.vector.driver` | `file` (default), `mysql`, `qdrant` | Determines where chunks, vectors, and location metadata are stored. MySQL stores vectors as JSON and ranks with cosine similarity in-app; Qdrant performs similarity search inside the vector database. |

### MySQL and Qdrant Configuration

The setup below stores raw documents in MySQL and serves vector search from Qdrant. The MySQL connection reuses the framework's `db` configuration. Run [rag-mysql.sql](rag-mysql.sql) on MySQL 8, then insert documents into `flico_rag_documents` under your chosen `collection` (`doc_id` is a stable ID within the collection, `body` is the source text). Local files can also remain the source and rebuild into a database vector index using the same endpoints.

```js
module.exports = {
  db: {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    },
  },
  ai: {
    rag: { source: { driver: 'mysql', collection: 'support' } },
    store: {
      vector: {
        driver: 'qdrant',
        namespace: 'support-prod',
        url: process.env.QDRANT_URL,
        apiKey: process.env.QDRANT_API_KEY,
        dimensions: 1536,
      },
    },
  },
};
```

```sql
INSERT INTO flico_rag_documents (collection, doc_id, body)
VALUES ('support', 'policy/refunds.md', 'Refund requests must be submitted within 30 days.');
```

Vector dimensions must match the `ai.embedding` model. Qdrant creates a collection alias per source and publishes rebuilds atomically by switching the alias. The connection requires permissions to create collections, update aliases, and read/write points. A single app process should perform deletes and rebuilds for a Qdrant namespace while other instances read. Projects and environments sharing a database should use distinct `namespace` values, or share the same namespace and source to reuse an index. [Qdrant Aliases API](https://api.qdrant.tech/api-reference/aliases/update-aliases)

To store the vector index in MySQL as well, set `ai.store.vector` to `{ driver: 'mysql', namespace: 'support-prod' }`. MySQL publishes rebuilds transactionally and serializes writes within the same namespace. Vector table write permissions can be granted separately; reading raw documents only needs `SELECT` on the source table.

### LLM Wiki and Hybrid Retrieval

Set `ai.rag.mode` and run `POST /api/ai/rag/rebuild`. Preview and the built-in `retrieve` tool share the same mode and index.

| Mode | Retrieved Content |
| --- | --- |
| `rag` (default) | Raw source chunks. Rebuilds publish raw chunk indexes. |
| `wiki` | LLM-compiled and persisted Markdown topic sections. Raw source chunks remain locatable via each section's source IDs. |
| `hybrid` | Queries raw chunks and Wiki sections independently on the same index snapshot and merges candidates into one TopK via Reciprocal Rank Fusion (RRF). `score` is the fused rank score. |

For example, configure `ai.rag` as `{ mode: 'hybrid', wiki: { model: 'knowledge-editor' } }`, where `knowledge-editor` is a key in `ai.llm.models`. Omitting `wiki.model` defaults to `ai.llm.default`. When upgrading from a raw index, switch modes and run one rebuild. MySQL reuses existing tables; Qdrant rebuilds add keyword payload indexes for Wiki filtering on new collections.

Wiki compilation feeds source chunks to the model in batches. The model generates topic sections with source chunk IDs and reuses existing catalog page IDs for matching topics. Sections from different documents can merge into the same topic page. Unchanged source units are reused on subsequent rebuilds. Returned `wiki.pages` and `wiki.sections` report total published counts, `wiki.generatedSections` reports newly compiled sections in this rebuild, and `chunks` continues counting raw source chunks written.

Before publication, section source references are validated against their compilation unit and nonexistent internal page links are stripped. Raw chunks and Wiki sections publish together as one generation. If compilation fails, returns invalid source references, or Wiki embedding fails, the entire rebuild rolls back and preserves the previous index. If a single document fails to read or embed, its previous raw chunks and Wiki sections are retained. Deleting a document index cascades to its generated Wiki sections while keeping sections contributed by other documents; if the source still exists, the next rebuild re-indexes it.

Wiki hits carry `meta.kind: 'wiki'` and `meta.wiki`. When the answer body cites a Wiki hit, `citations` includes `kind: 'wiki'` and `pageId`. Locating by `chunkId` returns `meta.wiki.sources` containing source chunk IDs, versions, source text snapshots, and character ranges when available. Historical Traces preserve these snapshots so evidence remains inspectable after document updates.

### Management and Citations

Management endpoints accept service-to-service signatures from `ai.access.keys` or session authorization from `ai.access.authorize`. Listing, preview, chunk lookup, and reading Wiki pages require `ragRead: true` or `ingest: true`. Deleting and rebuilding require `ingest: true`. Access to the `retrieve` tool is controlled per Agent via its tool allowlist.

- **Rebuild** synchronizes the index with the configured source. Succeeded documents replace prior chunks; removed or empty documents are purged. Documents failing read or embedding retain their last indexed version. Response fields include `ingested` (scanned documents), `chunks` (raw chunks written), `succeeded`, `skipped`, and `failed`. Source scan errors preserve the old index; a missing local directory returns `404`; a valid empty source clears that source's index.
- **Delete** removes indexed chunks by `docId` and returns `removed` count. Source data is preserved and re-indexed on the next rebuild. Missing documents return `404`.
- **Preview & Locate** send `{ "query": "refund policy", "topK": 3 }` to preview, then pass URL-encoded `hits[].id` to `GET /api/ai/rag/chunk?id=...`. Locate returns chunk text, citation marker, and `meta.version`. Files locate via `meta.relativePath`; MySQL locates via `meta.collection` and `docId`. The default chunker provides exact UTF-16 half-open `[start, end)` offsets usable with `source.slice(start, end)`. Legacy indexes or custom chunkers altering text may omit version or offsets. Similarity scores appear only in retrieval responses.
- **Answer Citations** Agents insert retrieved `[cite:...]` markers beside claims backed by evidence. The server collects matching chunks from successful `retrieve` tool steps in first-appearance order in the Markdown body, ignoring code blocks, inline code, escaped examples, HTML comments, link URLs, and draft-only markers. The same `citations` array is written to sync responses, SSE `done`, and Trace (omitted when empty).
- **Historical Citations** Live lookup queries only the active index; after a document updates or is deleted, old chunk IDs return `404`. Callers with Trace access can inspect the original snapshot inside the run's `retrieve` tool step via `GET /api/ai/trace/:runId`.

All three built-in backends continue serving the previous snapshot while a rebuild prepares. The default file store targets single-writer processes and swaps files atomically on publish. Legacy file index entries with valid file paths remain queryable and locatable until upgraded on the next rebuild. Custom backends can be plugged in via `ai.store.vector.use` (instance or factory): implement `syncDirectory`, `documents`, `removeDocument`, and `loadChunk` for management APIs, plus `wikiChunks`, pre-TopK source/kind filtering, cascade Wiki removal on `removeDocument`, and optional `queryHybrid` for Wiki and hybrid support.

Local regression tests run without external models using test stub embedders and LLMs:

```sh
npm run build
__ENV=local ./node_modules/.bin/mocha test/ai/rag.test.js
__ENV=local ./node_modules/.bin/mocha test/ai/rag-wiki.test.js
__ENV=local ./node_modules/.bin/mocha test/ai/api-hardening.test.js --grep 'RAG 管理接口|Wiki 管理|Wiki 模式'
```

Database integration tests run against dedicated MySQL and Qdrant test instances. Set `RAG_MYSQL_TEST_URL` for MySQL cases and `RAG_QDRANT_TEST_URL` (plus `RAG_QDRANT_TEST_KEY` if needed) for Qdrant cases; setting both also runs combined cases:

```sh
__ENV=local ./node_modules/.bin/mocha test/ai/rag-database.test.js
```

## CI Offline Evaluation

Copy the [example suite](../sdd/agent-operations/eval-suite.example.json) to `eval/cases.json` in your business project and adjust Agents, tool names, document IDs, and assertions. The CLI sequentially calls `POST /api/ai/agent/run` on your test server. For air-gapped environments, configure local models and embeddings on the test server.

Register CI signing credentials in the test server config. The example below allows `agent-eval` to run `support` while returning HTTP `403` for a registered `admin` Agent. Enabling `threadEnabled` allows multi-turn recall within a case:

```js
module.exports = {
  agentConfig: { threadEnabled: true },
  ai: {
    access: {
      keys: {
        'agent-eval': {
          secret: process.env.AGENT_EVAL_SECRET,
          scope: 'agent-eval-ci',
          agents: ['support'],
        },
      },
    },
  },
};
```

Provide `AGENT_EVAL_SECRET` via CI secrets and set `AGENT_EVAL_KEY_ID=agent-eval`. The CLI generates a fresh nonce per request. `serverStart()` enables raw body capture automatically; when bootstrapping directly with `NestFactory.create()`, pass `{ rawBody: true }` for signature verification.

```sh
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 --out ./eval-report.json
```

When running from source, execute `npm run build` first and pass the same flags to `npm run eval --`. Omitting `--out` writes JSON to stdout. Use `--timeout-ms` to set per-request timeout (default `60000` ms).

| Suite Field | Behavior |
| --- | --- |
| `cases[].id`, `agent`, `turns` | Unique case ID, Agent name, and ordered turns. Each case gets its own thread reused across its turns. |
| `turns[].input` | JSON value sent as Agent input. |
| `turns[].expectStatus` | Expected HTTP status code (defaults to any `2xx`). Use `403` to assert access denial. |
| `assert.toolsUsed` | Every listed capability must appear in a succeeded `tool` or `skill` step (exact name match). |
| `assert.citationDocIds` | Every listed `docId` must appear in structured `citations`. Knowledge base must be pre-indexed and answers must copy `retrieve` citation markers verbatim. |
| `assert.outputNotEmpty`, `assert.outputContains` | Checks non-empty output (`true`) or substring match. Array inputs for `outputContains` / `outputContainsAny` pass if any item matches. |
| `assert.guardrailBlocked` | Boolean checking whether a `guardrail` step occurred (alias: `blocked`). |
| `assert.stepsContain` | String or array checking whether steps contain any listed name. |

The report contains total/passed/failed counts, duration, per-turn HTTP status, `runId`, and assertion failures, omitting raw inputs, model outputs, and signing credentials. A failed turn does not stop remaining turns or cases. Waiting-approval responses count as evaluation failures.

| Exit Code | Meaning |
| --- | --- |
| `0` | All cases passed, or help displayed successfully. |
| `10` | At least one case failed (timeout, status mismatch, or assertion failure). |
| `20` | Invalid CLI arguments, missing signing env vars, or invalid suite file. |
| `30` | Unable to write JSON report to the target file or stdout. |

Business code can import `parseSuite` and `runSuite` from `@flicoh/agent/eval` and supply an async transport taking `{ agent, input, threadId }` and returning `{ status, body }`.

## Token-Budget Memory, Summarization & Scoped Thread Management

In addition to the `maxTurns` (default `20`) message sliding window, configure `maxContextTokens` and incremental `summarization` under `ai.store.memory` (or `ai.memory`) to keep long-running conversations within token budgets without losing early constraints:

```js
module.exports = {
  ai: {
    store: {
      memory: {
        maxTurns: 20,
        maxContextTokens: 3000,
        summarization: {
          enabled: true,
          model: 'qwen',          // optional; defaults to ai.llm.default
          triggerTokens: 2400,    // defaults to maxContextTokens or 4000
          keepRecentMessages: 6,  // verbatim recent messages kept after compaction (min 2)
          maxSummaryChars: 2000,  // maximum characters per summary
        },
      },
    },
  },
};
```

- **Token-Budget Trimming**: Deducts persisted summary tokens first, keeps recent turns in reverse order, and strips leading orphaned `assistant` messages so context begins cleanly with a `user` turn.
- **Incremental Summarization & Fallback**: When `summarization.enabled` is `true` and the turn count exceeds `keepRecentMessages` while triggering either `maxTurns` or `triggerTokens`, older messages are merged with any existing summary via `LangChainPlannerService.chat` (aligned to turn boundaries). If the summarizer fails, the runtime degrades cleanly to standard sliding-window truncation without failing the primary run.
- **Scoped Thread Management APIs**: `GET /api/ai/threads` (with optional `?agent=`), `GET /api/ai/threads/:threadId`, `PATCH /api/ai/threads/:threadId`, `POST /api/ai/threads/:threadId/clear`, and `DELETE /api/ai/threads/:threadId` enforce both `scope` and `access.agents` isolation (returning `404` for unauthorized access) and serialize writes with per-thread `runTurn` locks across File, MySQL, and Redis `MemoryStore` drivers.

## Structure-Aware RAG Chunking, Reranker & Metadata ACL Filtering

Extend RAG and Hybrid Wiki retrieval with **Markdown structure-aware chunking + YAML frontmatter metadata**, **pluggable rerankers**, and **pre-TopK metadata/ACL filtering**:

```js
module.exports = {
  ai: {
    rag: {
      mode: 'hybrid',
      topK: 5,
      chunk: {
        strategy: 'markdown',    // 'fixed' (default) or 'markdown' (heading/paragraph/code/table-aware)
        size: 600,
        overlap: 80,
        prependHeading: false,   // false preserves exact [start, end) offsets; headingPath is stored in meta
      },
      rerank: {
        enabled: true,
        provider: 'http',        // 'http' (Cohere/Jina/SiliconFlow/TEI/DashScope /rerank) or 'lexical'
        url: process.env.RERANK_URL,
        apiKey: process.env.RERANK_API_KEY,
        model: 'bge-reranker-v2-m3',
        candidateTopK: 15,
        minScore: 0.25,
        fallbackOnError: true,
      },
      acl: {
        enforceScope: true,
        scopeField: 'scope',
        publicScopeValue: 'public',
        denyUnscoped: true,
      },
    },
  },
};
```

- **Markdown Chunking & Frontmatter**: Documents may declare `scope`, `tenant`, `department`, `tags`, `effectiveFrom`, `effectiveTo`, and custom attributes in leading `--- ... ---` frontmatter. `strategy: 'markdown'` skips frontmatter, preserves fenced code blocks and pipe tables, attaches `meta.headingPath` / `meta.heading` / `meta.sectionLevel`, and keeps exact UTF-16 `[start, end)` offsets. Compiled Wiki sections automatically inherit source document ACL metadata.
- **Pluggable Rerankers**: Supports built-in zero-dependency `lexical` (multilingual BM25 + vector fusion), standard `http` `/rerank` endpoints, and custom `use` providers, with `minScore` thresholds and graceful fallback on error (`fallbackOnError: true`).
- **Pre-TopK ACL Enforcement**: File, MySQL, and Qdrant vector stores apply filters before TopK truncation. Global `ai.rag.acl`, caller `AgentRunAccess.ragFilter`, `AgentDefinition.ragFilter`, and `POST /api/ai/rag/preview`'s optional `filter` are combined via strict logical AND intersection so external inputs can never widen server-enforced ACLs. Unauthorized `GET /api/ai/rag/chunk` lookups return `404`, and Wiki endpoints + built-in `retrieve` tool calls (including delegated child runs) enforce the same ACL scope.

## Output & Tool Guardrails, PII Redaction, Cost Accounting & Tenant Quotas

Extend input guardrails and token accounting with **full-lifecycle guardrails (input/tool input/tool output/model output)**, **PII auto-redaction**, **automatic model cost estimation**, and **per-tenant/key/agent QPS/RPM & daily token/cost quotas**:

```js
module.exports = {
  ai: {
    guardrail: {
      output: {
        blockedKeywords: ['INTERNAL_SECRET'],
        action: 'block', // 'block' or 'redact'
        fallbackMessage: 'Response blocked by safety policy.',
      },
      toolOutput: {
        blockedPatterns: ['SECRET_[A-Z0-9]+'],
        action: 'redact',
      },
      pii: {
        enabled: true,
        mode: 'mask', // 'mask' or 'tag'
        types: ['phone', 'idCard', 'email', 'bankCard', 'secret'],
        scopes: ['output', 'toolOutput'],
      },
    },
    llm: {
      default: 'primary',
      models: {
        primary: {
          provider: 'openai-compatible',
          baseURL: process.env.LLM_BASE_URL,
          model: 'gpt-4o-mini',
          apiKey: process.env.LLM_API_KEY,
          pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6, currency: 'USD' },
        },
      },
    },
    quota: {
      enabled: true,
      default: { qps: 10, rpm: 300, dailyTokens: 500_000, dailyCost: 5 },
      scopes: { vip: { qps: 30, dailyTokens: 2_000_000 } },
      agents: { heavyAnalyst: { qps: 5 } },
      store: { driver: 'memory' }, // or driver: 'redis' with RedisLikeClient
    },
  },
};
```

- **Full-Lifecycle Guardrails & Safe Streaming**: Tool outputs are inspected/redacted before entering LLM context or Trace (`GUARDRAIL_BLOCKED` on block, `redacted: true` on mask/redact). When output guardrails or output PII redaction are active, SSE streaming endpoints buffer output until inspection completes so raw sensitive tokens never leak prematurely.
- **Model Cost Accounting**: Configure per-model `pricing` (`inputPerMillion`/`outputPerMillion` or `inputPer1k`/`outputPer1k` + `currency`) to automatically compute per-step costs (including across fallback model switches) and expose `cost` on `RunResult`, `TraceRun`, `GET /api/ai/trace/:runId/usage`, and `POST /api/ai/chat`.
- **Rate Limits & Daily Quotas**: `QuotaGuard` runs after `ApiSignGuard`, enforcing daily token/cost budgets and QPS/RPM windows across `default`, `scopes`, `keys`, `access.quota`, and `agents` (backed by in-memory or Redis counters). Exceeding limits returns HTTP `429` (`RATE_LIMIT_EXCEEDED` with `Retry-After` header, or `QUOTA_EXCEEDED` with UTC `resetAt`). Callers can inspect their own limits and remaining balance via `GET /api/ai/quota`.

## Built-in Frontend Agent Studio (`/view/ai-studio`)

The framework includes an out-of-the-box dark-theme Agent Studio web console under `app/pages/ai-studio/`, built on the existing Vue 3 + Vite 8 + Element Plus + Pinia + Vue Router + `markdown-it` + ECharts + Vue Flow stack.

### Build & Access

Vite automatically discovers `app/pages/ai-studio/entry.ai-studio.js` and outputs `app/public/dist/entry.ai-studio.tpl` during `frontendBuild`:

```js
const { frontendBuild, serverStart } = require('@flicoh/agent');

// Build production frontend bundles (including ai-studio)
await frontendBuild('production');
// Start server and open http://localhost:8080/view/ai-studio
serverStart({ name: 'my-app' });
```

Use `frontendBuild('local')` for local hot-reload development. Once built, open `/view/ai-studio` (routes: `/view/ai-studio/playground`, `/view/ai-studio/workflows`, `/view/ai-studio/runs`, `/view/ai-studio/rag`, `/view/ai-studio/analytics`, `/view/ai-studio/access`).

### Dual-Mode Authentication

An **Auth Settings** drawer in the studio header lets operators switch between two request authentication modes (credentials are stored only in tab-scoped `sessionStorage` and never persisted to `localStorage`):

- **Browser Session Mode (default)**: attaches `s_t` / `s_sign` and same-origin cookies for `ai.access.authorize(request)`.
- **Service Key HMAC Mode**: signs requests in-browser via WebCrypto `HMAC-SHA256` with `x-agent-key-id`, `x-agent-nonce`, `s_t`, and `s_sign`, matching `ApiSignGuard` for scoped testing, approval workflows, or RAG administration.

### Studio Modules

1. **Playground**: Agent-filtered persistent thread list (create, rename, clear history, delete), live SSE streaming chat with abort and `delta_reset` support, collapsible step timeline, XSS-safe Markdown (`html: false`) with clickable `[cite:...]` citation drawer lookup, and inline approve/reject controls when a run pauses at `waiting_approval`.
2. **Runs / Graph / Approval**: Top pending-approval queue, paginated run table with status filters and active-run cancellation, ECharts LangGraph state-graph visualization (`react` / `plan-and-execute` / `reflection`) highlighting visited nodes, and interactive multi-agent delegation tree navigation.
3. **RAG / Wiki**: Retrieval preview debugger with Metadata ACL filters (`scope`, `department`, `tags`, `docIdPrefix`, `effectiveAt`), indexed document management with delete & full rebuild report, and an in-place LLM Wiki browser with source chunk inspection.
4. **Analytics**: ECharts dashboards for recent Input/Output token trends, model latency trends, and run status distribution, live `GET /api/ai/quota` progress bars, and a desensitized `GET /api/ai/agent/config` runtime overview.
5. **Access (`/view/ai-studio/access`)**: Dual-mode multi-tenant and multi-user management console covering **Mode A (API Keys / Tenants)**, **Mode B (Business User / Role / Department Bindings)**, **Scope Quota & Forced RAG ACL Policies**, and an **Effective Access & Quota Simulator**, applying changes live without server restarts.
6. [Visual Workflows](visual-workflows.md) supports drag-and-drop LangGraph orchestration, branching, loops, parallel branches, approvals, breakpoints, JSON import/export, publishing and rollback. Open `/view/ai-studio/workflows` to search by name or ID, filter by publication status, and create or duplicate drafts. Choose the order approval template to run the calculator example without a model key. Studio administrators can edit and run workflows. Approvers need `approve` in the same tenant.

### Dual-Mode Multi-User & Multi-Tenant Management (`/api/ai/access/*`)

- **Mode A (API Key / Tenant)**: Combines read-only static `ai.access.keys` with dynamically managed keys (`POST/PATCH/DELETE /api/ai/access/keys`, `POST /api/ai/access/keys/:keyId/rotate`). Supports optional AES-256-GCM at-rest encryption via `ai.access.encryptionKey` (or `FLICO_ACCESS_ENCRYPTION_KEY`), masked `secretPreview` in listings, and one-time plaintext secret reveal on create/rotate.
- **Mode B (Business Account / Role / Department)**: Supports lightweight `ai.access.resolveIdentity(request)` returning `{ userId, roles, department, scope, admin }`, as well as enriching existing `ai.access.authorize(request)` responses that include `userId` / `roles` / `department`. Merges dynamic bindings in `department → role → user` precedence and enforces dual-layer `user:<id>` + `scope:<scope>` quotas when both are configured.
- **Storage Drivers**: Configurable via `ai.access.store` supporting `file` (default `data/access-policies.json`), `memory`, `mysql` (`flico_ai_access_policies` in [ai-store-mysql.sql](ai-store-mysql.sql)), `redis`, and custom `use` factories.
- **Admin Gate**: Management endpoints require `admin: true` on the authenticated caller; local zero-config bootstrap bypass applies only when no static auth source and no dynamic admin credentials exist (and `ai.access.management.allowLocalAdmin !== false`).

## Upgrading storage to 1.1.0

Stop all workers sharing a file queue and back up its directory before upgrading. The first write or claim that processes legacy terminal records splits the snapshot. Keep the main file and its sibling `<queue-file>.history.<UUID>` files together. Older writers discard shard references. Upgrade all workers together and restore the backup for rollback.

History shards retain terminal jobs until cleanup. For example, set `ai.runtime.jobs.terminalRetentionMs` to 86400000, `deadLetterRetentionMs` to 604800000 and `archiveIntervalMs` to 60000 to check every minute and retain ordinary terminal jobs for one day and dead letters for seven days. Set `ai.store.jobs.archivePath` for JSONL export before removal. Without a destination or callback, file cleanup removes expired records directly.

File Trace builds a per-process scope index on first use. Use the store API for writes. In-place edits can bypass directory timestamp detection. Redis reads older records directly when summaries are missing.

New MySQL tables include pagination indexes. Check `SHOW INDEX FROM flico_ai_jobs` before adding missing indexes during a maintenance window. Scope filtering still reads JSON. Check plans with `EXPLAIN` on representative data.

```sql
CREATE INDEX idx_page ON flico_ai_jobs (namespace_key, created_at, job_id);
CREATE INDEX idx_status_page ON flico_ai_jobs (namespace_key, status, created_at, job_id);
```
