import { HttpException, HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type { AgentDefinition } from '../agent/agent.interface';
import { AgentScannerService } from '../agent/agent-scanner.service';
import type { AgentRunAccess } from '../contracts';
import {
  attachQuotaReservation,
  isQuotaAdmitted,
  markQuotaAdmitted,
  takeQuotaReservation,
} from '../governance/quota.guard';
import { QuotaService } from '../governance/quota.service';
import { RetrieverService } from '../rag/retriever.service';
import { LangGraphOrchestratorService } from '../runtime/langgraph/langgraph-orchestrator.service';
import type { SkillDefinition } from '../skill/skill.interface';
import { SkillScannerService } from '../skill/skill-scanner.service';
import {
  CapabilityApprovalRequired,
  CapabilityGuardrailBlocked,
  CapabilityInputInvalid,
  CapabilityTimeoutError,
  ExecutorService,
} from '../tool/executor.service';
import type { ToolDefinition } from '../tool/tool.interface';
import { ToolRegistryService } from '../tool/tool-registry.service';
import { TraceService } from '../trace/trace.service';
import { loadMcpServerConfig, ResolvedMcpServerExposeConfig } from './internal/load-mcp-config';
import type {
  McpCustomPrompt,
  McpCustomResource,
  McpGetPromptResult,
  McpInitializeResult,
  McpPromptDescriptor,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpServerCapabilities,
  McpToolDescriptor,
} from './mcp.types';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

class JsonRpcMethodError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcMethodError';
  }
}

type ExposedToolEntry =
  | { kind: 'skill'; mcpName: string; skill: SkillDefinition }
  | { kind: 'agent'; mcpName: string; agent: AgentDefinition }
  | { kind: 'tool'; mcpName: string; tool: ToolDefinition };

function matchesExposeRule(rule: boolean | string[], name: string): boolean {
  if (rule === false) return false;
  if (rule === true) return true;
  return rule.includes(name);
}

function normalizeToolInputSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    const record = schema as Record<string, unknown>;
    if (record.type === 'object') {
      return record;
    }
    if (Object.keys(record).length === 0) {
      return { type: 'object', properties: {} };
    }
    return { type: 'object', ...record };
  }
  return { type: 'object', properties: {} };
}

function renderTemplate(template: string, args: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    return Object.hasOwn(args, key) ? args[key] : '';
  });
}

function serializeToolOutputText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const json = JSON.stringify(value, null, 2);
  return json ?? '';
}

function isJsonRpcObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 反向 MCP Server 核心协议引擎 (McpServerService)
 *
 * 【架构职责】
 * 将 flicoHAgent 框架内已注册的业务 Skill、Agent、受控内置工具、RAG/Wiki 资源与提示词，
 * 统一暴露为符合 MCP 2025-03-26 标准的 JSON-RPC 2.0 服务端：
 * 1. 传输无关：同时被 Streamable HTTP Controller 与 Stdio Server 复用；
 * 2. 完整安全闭环：所有工具调用与资源读取均强制受 AgentRunAccess（scope / agents / skills / ragRead / ingest）、
 *    ExecutorService 护栏/Schema/审批保护以及 Agent 编排隔离约束，严禁绕过安全边界；
 * 3. 防递归循环：严禁将 source='mcp' 的外部工具重新暴露出去。
 */
@Injectable()
export class McpServerService {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly skills?: SkillScannerService,
    @Optional() private readonly agents?: AgentScannerService,
    @Optional() private readonly tools?: ToolRegistryService,
    @Optional() private readonly executor?: ExecutorService,
    @Optional() private readonly orchestrator?: LangGraphOrchestratorService,
    @Optional() private readonly retriever?: RetrieverService,
    @Optional() private readonly trace?: TraceService,
    @Optional() private readonly quotaService?: QuotaService,
  ) {}

  getConfig(): ResolvedMcpServerExposeConfig {
    return loadMcpServerConfig(this.configService);
  }

  isEnabled(): boolean {
    return this.getConfig().enabled;
  }

  /**
   * 统一处理单条或批量 JSON-RPC 2.0 消息
   * - 若消息为纯通知（无 id），返回 null；
   * - 若批量请求全部为通知，返回 null；
   * - 其余返回标准 JSON-RPC 2.0 响应对象或响应数组。
   */
  async handleMessage(
    payload: unknown,
    access?: AgentRunAccess,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return this.errorResponse(null, -32600, 'Invalid Request: empty batch');
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of payload) {
        const res = await this.handleSingleMessage(item, access);
        if (res !== null) {
          responses.push(res);
        }
      }
      return responses.length > 0 ? responses : null;
    }

    return this.handleSingleMessage(payload, access);
  }

  private async handleSingleMessage(
    raw: unknown,
    access?: AgentRunAccess,
  ): Promise<JsonRpcResponse | null> {
    if (!isJsonRpcObject(raw)) {
      return this.errorResponse(null, -32600, 'Invalid Request');
    }

    const hasId = Object.hasOwn(raw, 'id') && raw.id !== undefined;
    const id = hasId && (typeof raw.id === 'string' || typeof raw.id === 'number' || raw.id === null)
      ? raw.id
      : null;

    if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || !raw.method.trim()) {
      return this.errorResponse(id, -32600, 'Invalid Request: jsonrpc="2.0" and method are required');
    }

    const method = raw.method.trim();
    const params = isJsonRpcObject(raw.params) ? raw.params : {};

    // JSON-RPC 通知（无 id）不返回响应体
    if (!hasId) {
      if (method.startsWith('notifications/')) {
        return null;
      }
      return null;
    }

    try {
      const result = await this.dispatchMethod(method, params, access);
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    } catch (error) {
      if (error instanceof JsonRpcMethodError) {
        return this.errorResponse(id, error.code, error.message, error.data);
      }
      const message = error instanceof Error ? error.message : 'Internal error';
      return this.errorResponse(id, -32603, message.slice(0, 300));
    }
  }

  private async dispatchMethod(
    method: string,
    params: Record<string, unknown>,
    access?: AgentRunAccess,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.handleInitialize(params);
      case 'ping':
        return {};
      case 'tools/list':
        return this.handleToolsList(access);
      case 'tools/call':
        return this.handleToolsCall(params, access);
      case 'resources/list':
        return this.handleResourcesList(access);
      case 'resources/templates/list':
        return this.handleResourceTemplatesList(access);
      case 'resources/read':
        return this.handleResourcesRead(params, access);
      case 'prompts/list':
        return this.handlePromptsList(access);
      case 'prompts/get':
        return this.handlePromptsGet(params, access);
      default:
        throw new JsonRpcMethodError(-32601, `Method not found: ${method}`);
    }
  }

  private handleInitialize(params: Record<string, unknown>): McpInitializeResult {
    const config = this.getConfig();
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion as typeof SUPPORTED_PROTOCOL_VERSIONS[number])
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION;

    const capabilities: McpServerCapabilities = {
      tools: { listChanged: false },
    };
    if (config.exposeResources) {
      capabilities.resources = { subscribe: false, listChanged: false };
    }
    if (config.exposePrompts) {
      capabilities.prompts = { listChanged: false };
    }

    return {
      protocolVersion,
      capabilities,
      serverInfo: {
        name: config.name,
        version: config.version,
      },
      ...(config.instructions ? { instructions: config.instructions } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Tools 暴露与执行（Skills + Agents + 可选 Builtin Tools）
  // ---------------------------------------------------------------------------

  private collectExposedTools(access?: AgentRunAccess): ExposedToolEntry[] {
    const config = this.getConfig();
    const entries: ExposedToolEntry[] = [];
    const seen = new Set<string>();

    // 1. 业务 Skill
    if (config.exposeSkills !== false && this.skills) {
      const skillList = this.getAllSkills();
      for (const skill of skillList) {
        if (!matchesExposeRule(config.exposeSkills, skill.name)) continue;
        if (access?.skills && !access.skills.includes(skill.name)) continue;
        // 严禁通过反向 MCP Server 绕过人工审批要求
        if (skill.approval === 'required') continue;
        const mcpName = `${config.toolPrefix.skill}${skill.name}`;
        if (!mcpName || seen.has(mcpName)) continue;
        seen.add(mcpName);
        entries.push({ kind: 'skill', mcpName, skill });
      }
    }

    // 2. 业务 Agent
    if (config.exposeAgents !== false && this.agents) {
      for (const agent of this.agents.list()) {
        if (agent.delegationOnly) continue;
        if (!matchesExposeRule(config.exposeAgents, agent.name)) continue;
        if (access?.agents && !access.agents.includes(agent.name)) continue;
        const mcpName = `${config.toolPrefix.agent}${agent.name}`;
        if (!mcpName || seen.has(mcpName)) continue;
        seen.add(mcpName);
        entries.push({ kind: 'agent', mcpName, agent });
      }
    }

    // 3. 框架内置工具（显式 opt-in，且严禁暴露 source='mcp' 防止循环递归）
    if (config.exposeTools !== false && this.tools) {
      for (const tool of this.tools.list()) {
        if (tool.source === 'mcp') continue;
        if (tool.approval === 'required') continue;
        if (!matchesExposeRule(config.exposeTools, tool.name)) continue;
        const mcpName = `${config.toolPrefix.tool}${tool.name}`;
        if (!mcpName || seen.has(mcpName)) continue;
        seen.add(mcpName);
        entries.push({ kind: 'tool', mcpName, tool });
      }
    }

    return entries;
  }

  private handleToolsList(access?: AgentRunAccess): { tools: McpToolDescriptor[] } {
    const entries = this.collectExposedTools(access);
    const tools: McpToolDescriptor[] = entries.map((entry) => {
      if (entry.kind === 'skill') {
        return {
          name: entry.mcpName,
          description: entry.skill.description || `Invoke flicoHAgent skill "${entry.skill.name}"`,
          inputSchema: normalizeToolInputSchema(entry.skill.inputSchema),
        };
      }
      if (entry.kind === 'agent') {
        const mode = entry.agent.mode ?? 'react';
        const capabilities = [
          entry.agent.skills.length ? `skills=[${entry.agent.skills.join(', ')}]` : '',
          entry.agent.tools.length ? `tools=[${entry.agent.tools.join(', ')}]` : '',
        ].filter(Boolean).join('; ');
        return {
          name: entry.mcpName,
          description: `Run flicoHAgent agent "${entry.agent.name}" (mode=${mode}${capabilities ? `, ${capabilities}` : ''})`,
          inputSchema: {
            type: 'object',
            properties: {
              input: {
                description: 'User prompt string or structured input payload for the agent',
              },
              threadId: {
                type: 'string',
                description: 'Optional conversation thread ID for multi-turn memory continuity',
              },
            },
            required: ['input'],
          },
        };
      }
      return {
        name: entry.mcpName,
        description: entry.tool.description || `Invoke builtin tool "${entry.tool.name}"`,
        inputSchema: normalizeToolInputSchema(entry.tool.inputSchema),
      };
    });

    return { tools };
  }

  private async handleToolsCall(
    params: Record<string, unknown>,
    access?: AgentRunAccess,
  ): Promise<unknown> {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) {
      throw new JsonRpcMethodError(-32602, 'Invalid params: tool "name" is required');
    }

    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    if (rawArgs !== null && typeof rawArgs !== 'object') {
      throw new JsonRpcMethodError(-32602, 'Invalid params: "arguments" must be an object');
    }
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    const entry = this.collectExposedTools(access).find(item => item.mcpName === name);
    if (!entry) {
      throw new JsonRpcMethodError(-32602, `Unknown or unauthorized MCP tool "${name}"`);
    }

    let callAccess = access;
    let localReservation = takeQuotaReservation(callAccess);
    if (this.quotaService && !isQuotaAdmitted(access)) {
      const decision = await this.quotaService.checkAndConsumeRequest({
        scope: access?.scope,
        keyId: access?.keyId,
        userId: access?.userId,
        agent: entry.kind === 'agent' ? entry.agent.name : undefined,
        accessQuota: access?.quota,
      });
      if (!decision.allowed) {
        throw new JsonRpcMethodError(-32029, `${decision.code}: ${decision.message}`, {
          code: decision.code,
          metric: decision.metric,
          limit: decision.limit,
          current: decision.current,
          ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
          ...(decision.resetAt ? { resetAt: decision.resetAt } : {}),
        });
      }
      callAccess = markQuotaAdmitted({ ...(access ?? {}) });
      if (decision.reservation) {
        localReservation = decision.reservation;
      }
    }

    if (entry.kind === 'skill') {
      if (!this.executor) {
        await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
        return this.toolErrorResult('Skill executor is unavailable');
      }
      try {
        const output = await this.executor.invokeSkill(entry.skill, args, {
          scope: access?.scope,
          directInvoke: true,
          source: 'mcp-server',
        });
        return {
          content: [{ type: 'text', text: serializeToolOutputText(output) }],
          ...(output && typeof output === 'object' && !Array.isArray(output)
            ? { structuredContent: output }
            : {}),
        };
      } catch (error) {
        if (
          error instanceof CapabilityApprovalRequired
          || error instanceof CapabilityGuardrailBlocked
          || error instanceof CapabilityInputInvalid
          || error instanceof CapabilityTimeoutError
        ) {
          return this.toolErrorResult(error.message);
        }
        return this.toolErrorResult(error instanceof Error ? error.message : String(error));
      } finally {
        await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
      }
    }

    if (entry.kind === 'agent') {
      if (!this.orchestrator) {
        await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
        return this.toolErrorResult('Agent orchestrator is unavailable');
      }
      if (args.input === undefined) {
        await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
        return this.toolErrorResult(`Agent tool "${name}" requires "input"`);
      }
      let threadId: string | undefined;
      if (args.threadId !== undefined) {
        if (typeof args.threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(args.threadId.trim())) {
          await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
          return this.toolErrorResult('Invalid threadId');
        }
        threadId = args.threadId.trim();
      }
      if (localReservation && callAccess) {
        attachQuotaReservation(callAccess, localReservation);
      } else if (localReservation) {
        callAccess = attachQuotaReservation({}, localReservation);
      }
      try {
        const result = await this.orchestrator.run(entry.agent.name, args.input, undefined, threadId, callAccess);
        const structured: Record<string, unknown> = {
          runId: result.runId,
          status: result.status ?? 'succeeded',
          output: result.output,
          threadId: result.threadId,
          ...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
          ...(result.citations?.length ? { citations: result.citations } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.approval ? { approval: result.approval } : {}),
          ...(result.failure ? { failure: result.failure } : {}),
        };
        const text = result.output || serializeToolOutputText(structured);
        return {
          content: [{ type: 'text', text }],
          structuredContent: structured,
          ...(result.status === 'failed' || result.status === 'cancelled' ? { isError: true } : {}),
        };
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
          const response = error.getResponse();
          const detail = response && typeof response === 'object' ? (response as Record<string, unknown>) : undefined;
          const code = typeof detail?.code === 'string' ? detail.code : 'QUOTA_EXCEEDED';
          const message = typeof detail?.message === 'string' ? detail.message : error.message;
          throw new JsonRpcMethodError(-32029, `${code}: ${message}`, detail ?? { code, message });
        }
        return this.toolErrorResult(error instanceof Error ? error.message : String(error));
      } finally {
        const leftover = takeQuotaReservation(callAccess);
        if (leftover && !leftover.settled) {
          await this.quotaService?.settleReservation(leftover, {}).catch(() => undefined);
        }
      }
    }

    // Builtin tool
    if (!this.executor) {
      await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
      return this.toolErrorResult('Tool executor is unavailable');
    }
    try {
      const execResult = await this.executor.execute(
        entry.tool.name,
        args,
        {
          scope: access?.scope,
          ragFilter: access?.ragFilter,
          source: 'mcp-server',
        },
        { skills: [], tools: [entry.tool.name] },
        false,
        { checkApproval: true },
      );
      if (execResult.error) {
        return this.toolErrorResult(execResult.error.message);
      }
      return {
        content: [{ type: 'text', text: serializeToolOutputText(execResult.output) }],
        ...(execResult.output && typeof execResult.output === 'object' && !Array.isArray(execResult.output)
          ? { structuredContent: execResult.output }
          : {}),
      };
    } catch (error) {
      return this.toolErrorResult(error instanceof Error ? error.message : String(error));
    } finally {
      await this.quotaService?.settleReservation(localReservation, {}).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------------------
  // Resources 暴露与读取（Agents / Skills / Trace / RAG / Wiki / Custom）
  // ---------------------------------------------------------------------------

  private canReadRag(access?: AgentRunAccess): boolean {
    if (!access) return true;
    return access.ragRead === true || access.ingest === true || access.admin === true;
  }

  private async handleResourcesList(access?: AgentRunAccess): Promise<{ resources: McpResourceDescriptor[] }> {
    const config = this.getConfig();
    if (!config.exposeResources) {
      throw new JsonRpcMethodError(-32601, 'Resources capability is disabled');
    }

    const resources: McpResourceDescriptor[] = [];

    if (this.agents) {
      resources.push({
        uri: 'flico://agents',
        name: 'Registered Agents',
        description: 'Metadata list of accessible agents registered in this flicoHAgent instance',
        mimeType: 'application/json',
      });
      for (const agent of this.getAccessibleAgents(access)) {
        resources.push({
          uri: `flico://agents/${encodeURIComponent(agent.name)}`,
          name: `Agent: ${agent.name}`,
          description: `Declarative configuration for agent "${agent.name}"`,
          mimeType: 'application/json',
        });
      }
    }

    if (this.skills) {
      resources.push({
        uri: 'flico://skills',
        name: 'Registered Skills',
        description: 'Metadata list of accessible business skills registered in this flicoHAgent instance',
        mimeType: 'application/json',
      });
    }

    if (this.retriever && this.canReadRag(access)) {
      resources.push({
        uri: 'flico://rag/documents',
        name: 'RAG Indexed Documents',
        description: 'Indexed knowledge base documents visible to the current caller',
        mimeType: 'application/json',
      });
      resources.push({
        uri: 'flico://wiki/pages',
        name: 'Published Wiki Pages',
        description: 'Published LLM Wiki topic pages visible to the current caller',
        mimeType: 'application/json',
      });
    }

    for (const custom of config.customResources) {
      if (custom && typeof custom.uri === 'string' && custom.uri.trim()) {
        resources.push({
          uri: custom.uri.trim(),
          name: custom.name || custom.uri.trim(),
          ...(custom.description ? { description: custom.description } : {}),
          ...(custom.mimeType ? { mimeType: custom.mimeType } : { mimeType: 'text/plain' }),
        });
      }
    }

    return { resources };
  }

  private handleResourceTemplatesList(
    access?: AgentRunAccess,
  ): { resourceTemplates: McpResourceTemplateDescriptor[] } {
    const config = this.getConfig();
    if (!config.exposeResources) {
      throw new JsonRpcMethodError(-32601, 'Resources capability is disabled');
    }

    const resourceTemplates: McpResourceTemplateDescriptor[] = [];
    if (this.agents) {
      resourceTemplates.push({
        uriTemplate: 'flico://agents/{name}',
        name: 'Agent Definition',
        description: 'Read metadata for a specific accessible agent by name',
        mimeType: 'application/json',
      });
    }
    if (this.trace) {
      resourceTemplates.push({
        uriTemplate: 'flico://trace/{runId}',
        name: 'Agent Run Trace',
        description: 'Read execution trace for a runId owned by the current caller scope',
        mimeType: 'application/json',
      });
    }
    if (this.retriever && this.canReadRag(access)) {
      resourceTemplates.push({
        uriTemplate: 'flico://rag/chunk/{chunkId}',
        name: 'RAG Indexed Chunk',
        description: 'Read a specific indexed RAG chunk by URL-encoded chunkId',
        mimeType: 'application/json',
      });
      resourceTemplates.push({
        uriTemplate: 'flico://wiki/page/{pageId}',
        name: 'Wiki Page',
        description: 'Read a specific published Wiki page by pageId',
        mimeType: 'application/json',
      });
    }

    return { resourceTemplates };
  }

  private async handleResourcesRead(
    params: Record<string, unknown>,
    access?: AgentRunAccess,
  ): Promise<McpReadResourceResult> {
    const config = this.getConfig();
    if (!config.exposeResources) {
      throw new JsonRpcMethodError(-32601, 'Resources capability is disabled');
    }

    const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
    if (!uri) {
      throw new JsonRpcMethodError(-32602, 'Invalid params: "uri" is required');
    }

    // 1. 优先匹配自定义资源
    const custom = config.customResources.find((item: McpCustomResource) => item?.uri?.trim() === uri);
    if (custom) {
      if (typeof custom.read === 'function') {
        const result = await custom.read(uri, access);
        if (typeof result === 'string') {
          return {
            contents: [{ uri, mimeType: custom.mimeType ?? 'text/plain', text: result }],
          };
        }
        return result;
      }
      return {
        contents: [{ uri, mimeType: custom.mimeType ?? 'text/plain', text: custom.text ?? '' }],
      };
    }

    // 2. 框架内置资源
    if (uri === 'flico://agents') {
      const data = this.getAccessibleAgents(access).map(agent => this.toPublicAgentMeta(agent));
      return this.jsonResource(uri, data);
    }

    if (uri.startsWith('flico://agents/')) {
      const name = decodeURIComponent(uri.slice('flico://agents/'.length));
      const agent = this.getAccessibleAgents(access).find(item => item.name === name);
      if (!agent) {
        throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
      }
      return this.jsonResource(uri, this.toPublicAgentMeta(agent));
    }

    if (uri === 'flico://skills') {
      const data = this.getAccessibleSkills(access).map(skill => ({
        name: skill.name,
        description: skill.description,
        inputSchema: skill.inputSchema,
        ...(skill.approval ? { approval: skill.approval } : {}),
      }));
      return this.jsonResource(uri, data);
    }

    if (uri.startsWith('flico://trace/')) {
      const runId = decodeURIComponent(uri.slice('flico://trace/'.length));
      if (!this.trace || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId) || (access && (runId === 'latest' || runId === 'runId'))) {
        throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
      }
      const run = await this.trace.load(runId);
      if (!run || run.scope !== access?.scope || (access?.agents && !access.agents.includes(run.agent))) {
        throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
      }
      const {
        scope: _s,
        workerId: _w,
        leaseExpiresAt: _l,
        admissionReservation: _admission, quotaSettlements: _settlements, quotaContext: _qc,
        quotaBilled: _qb,
        continuation: _c,
        ...publicTrace
      } = run;
      return this.jsonResource(uri, publicTrace);
    }

    if (uri === 'flico://rag/documents') {
      if (!this.retriever || !this.canReadRag(access)) {
        throw new JsonRpcMethodError(-32002, `Resource not found or unauthorized: ${uri}`);
      }
      const docs = await this.retriever.listDocumentsWithMeta(undefined, {
        scope: access?.scope,
        filter: access?.ragFilter,
      });
      return this.jsonResource(uri, docs);
    }

    if (uri.startsWith('flico://rag/chunk/')) {
      if (!this.retriever || !this.canReadRag(access)) {
        throw new JsonRpcMethodError(-32002, `Resource not found or unauthorized: ${uri}`);
      }
      const chunkId = decodeURIComponent(uri.slice('flico://rag/chunk/'.length));
      const chunk = await this.retriever.loadChunk(undefined, chunkId, {
        scope: access?.scope,
        filter: access?.ragFilter,
      });
      if (!chunk) {
        throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
      }
      return this.jsonResource(uri, chunk);
    }

    if (uri === 'flico://wiki/pages') {
      if (!this.retriever || !this.canReadRag(access)) {
        throw new JsonRpcMethodError(-32002, `Resource not found or unauthorized: ${uri}`);
      }
      const pages = await this.retriever.listWikiPages({
        scope: access?.scope,
        filter: access?.ragFilter,
      });
      return this.jsonResource(uri, pages);
    }

    if (uri.startsWith('flico://wiki/page/')) {
      if (!this.retriever || !this.canReadRag(access)) {
        throw new JsonRpcMethodError(-32002, `Resource not found or unauthorized: ${uri}`);
      }
      const pageId = decodeURIComponent(uri.slice('flico://wiki/page/'.length));
      const page = await this.retriever.loadWikiPage(pageId, {
        scope: access?.scope,
        filter: access?.ragFilter,
      });
      if (!page) {
        throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
      }
      return this.jsonResource(uri, page);
    }

    throw new JsonRpcMethodError(-32002, `Resource not found: ${uri}`);
  }

  // ---------------------------------------------------------------------------
  // Prompts 暴露与渲染（Agent Prompts + Custom Prompts）
  // ---------------------------------------------------------------------------

  private handlePromptsList(access?: AgentRunAccess): { prompts: McpPromptDescriptor[] } {
    const config = this.getConfig();
    if (!config.exposePrompts) {
      throw new JsonRpcMethodError(-32601, 'Prompts capability is disabled');
    }

    const prompts: McpPromptDescriptor[] = [];
    const seen = new Set<string>();

    for (const agent of this.getAccessibleAgents(access)) {
      if (!agent.prompt) continue;
      const name = `${config.toolPrefix.agent}${agent.name}`;
      if (seen.has(name)) continue;
      seen.add(name);
      prompts.push({
        name,
        description: `System prompt template for agent "${agent.name}"`,
        arguments: [
          {
            name: 'input',
            description: 'Optional user task or question to append after the agent system prompt',
            required: false,
          },
        ],
      });
    }

    for (const custom of config.customPrompts) {
      if (!custom || typeof custom.name !== 'string' || !custom.name.trim()) continue;
      const name = custom.name.trim();
      if (seen.has(name)) continue;
      seen.add(name);
      prompts.push({
        name,
        ...(custom.description ? { description: custom.description } : {}),
        ...(Array.isArray(custom.arguments) ? { arguments: custom.arguments } : {}),
      });
    }

    return { prompts };
  }

  private async handlePromptsGet(
    params: Record<string, unknown>,
    access?: AgentRunAccess,
  ): Promise<McpGetPromptResult> {
    const config = this.getConfig();
    if (!config.exposePrompts) {
      throw new JsonRpcMethodError(-32601, 'Prompts capability is disabled');
    }

    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) {
      throw new JsonRpcMethodError(-32602, 'Invalid params: prompt "name" is required');
    }

    const rawArgs = isJsonRpcObject(params.arguments) ? params.arguments : {};
    const args: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawArgs)) {
      args[key] = typeof value === 'string' ? value : String(value ?? '');
    }

    // 1. 自定义提示词
    const custom = config.customPrompts.find((item: McpCustomPrompt) => item?.name?.trim() === name);
    if (custom) {
      for (const argSpec of custom.arguments ?? []) {
        if (argSpec.required && (!args[argSpec.name] || !args[argSpec.name].trim())) {
          throw new JsonRpcMethodError(-32602, `Missing required prompt argument "${argSpec.name}"`);
        }
      }
      if (typeof custom.render === 'function') {
        const rendered = await custom.render(args, access);
        if (typeof rendered === 'string') {
          return {
            ...(custom.description ? { description: custom.description } : {}),
            messages: [{ role: 'user', content: { type: 'text', text: rendered } }],
          };
        }
        return rendered;
      }
      const renderedText = renderTemplate(custom.template ?? '', args);
      return {
        ...(custom.description ? { description: custom.description } : {}),
        messages: [{ role: 'user', content: { type: 'text', text: renderedText } }],
      };
    }

    // 2. Agent 系统提示词
    for (const agent of this.getAccessibleAgents(access)) {
      if (!agent.prompt) continue;
      if (`${config.toolPrefix.agent}${agent.name}` === name) {
        const text = args.input ? `${agent.prompt}\n\nUser request:\n${args.input}` : agent.prompt;
        return {
          description: `System prompt template for agent "${agent.name}"`,
          messages: [
            {
              role: 'user',
              content: { type: 'text', text },
            },
          ],
        };
      }
    }

    throw new JsonRpcMethodError(-32602, `Unknown or unauthorized prompt "${name}"`);
  }

  // ---------------------------------------------------------------------------
  // 内部辅助方法
  // ---------------------------------------------------------------------------

  private getAllSkills(): SkillDefinition[] {
    if (!this.skills) return [];
    if (typeof this.skills.list === 'function') {
      return this.skills.list();
    }
    return this.skills
      .toToolsPayload()
      .map(item => this.skills!.get(item.function.name))
      .filter((item): item is SkillDefinition => Boolean(item));
  }

  private getAccessibleAgents(access?: AgentRunAccess): AgentDefinition[] {
    if (!this.agents) return [];
    return this.agents.list().filter(agent => (
      !agent.delegationOnly
      && (!access?.agents || access.agents.includes(agent.name))
    ));
  }

  private getAccessibleSkills(access?: AgentRunAccess): SkillDefinition[] {
    return this.getAllSkills().filter(skill => !access?.skills || access.skills.includes(skill.name));
  }

  private toPublicAgentMeta(agent: AgentDefinition): Record<string, unknown> {
    return {
      name: agent.name,
      mode: agent.mode ?? 'react',
      skills: agent.skills,
      tools: agent.tools,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.delegates?.length ? { delegates: agent.delegates } : {}),
      ...(agent.outputSchema ? { outputSchema: agent.outputSchema } : {}),
    };
  }

  private jsonResource(uri: string, data: unknown): McpReadResourceResult {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  }

  private toolErrorResult(message: string): Record<string, unknown> {
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }

  private errorResponse(
    id: number | string | null,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcErrorResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    };
  }
}
