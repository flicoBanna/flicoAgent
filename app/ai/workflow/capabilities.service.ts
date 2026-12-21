import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { AgentScannerService } from '../agent/agent-scanner.service';
import type { AgentRunAccess, TokenUsage } from '../contracts';
import { QuotaService } from '../governance/quota.service';
import { GuardrailService } from '../guardrail/guardrail.service';
import { retrievalOutput } from '../rag/citations';
import { resolveRagOptions } from '../rag/internal/load-rag-config';
import { RetrieverService } from '../rag/retriever.service';
import { LangChainPlannerService } from '../runtime/langchain/langchain-planner.service';
import { LangGraphOrchestratorService } from '../runtime/langgraph/langgraph-orchestrator.service';
import { RunBillingService } from '../runtime/services/run-billing.service';
import { ExecutorService } from '../tool/executor.service';
import { ToolRegistryService } from '../tool/tool-registry.service';
import { calculateUsageCost, resolveModelPricing } from '../trace/token-usage';
import { check } from './definition';
import type { WorkflowNode, WorkflowState } from './workflow.types';

export interface NodeResult {
  output?: unknown;
  childRunId?: string;
  waiting?: boolean;
}

@Injectable()
export class WorkflowCapabilities {
  constructor(
    private readonly config: ConfigService,
    private readonly agents: AgentScannerService,
    private readonly tools: ToolRegistryService,
    private readonly orchestrator: LangGraphOrchestratorService,
    private readonly executor: ExecutorService,
    private readonly retriever: RetrieverService,
    private readonly planner: LangChainPlannerService,
    private readonly guard: GuardrailService,
    private readonly billing: RunBillingService,
    private readonly quota: QuotaService,
  ) {}

  validate(node: WorkflowNode, access: AgentRunAccess): void {
    const name = node.resource || '';
    if (node.type === 'agent') {
      const agent = this.agents.get(name);
      check(agent && !agent.delegationOnly, node.id + ' 请选择已注册且可直接运行的 Agent');
      if (access.agents && !access.agents.includes(name)) throw new ForbiddenException('无权调用该 Agent');
    }
    if (node.type === 'model') {
      const model = name || this.config.get<string>('ai.llm.default');
      check(model && Object.hasOwn(this.config.get('ai.llm.models') ?? {}, model), node.id + ' 未配置该模型');
    }
    if (node.type === 'tool') {
      check(this.tools.get(name), node.id + ' 请选择已注册的工具');
      const allowed = this.config.get<string[]>('ai.workflows.tools');
      if (allowed && !allowed.includes(name)) throw new ForbiddenException('工作流未开放该工具');
    }
    if (node.type === 'knowledge' || (node.type === 'tool' && name === (resolveRagOptions(this.config).tool?.name || 'retrieve'))) {
      if (!access.ragRead && !access.ingest) throw new ForbiddenException('需要知识库读取权限');
    }
  }

  needsApproval(node: WorkflowNode): boolean {
    return node.type === 'approval' || (node.type === 'tool' && this.tools.get(node.resource!)?.approval === 'required');
  }

  async invoke(node: WorkflowNode, input: unknown, run: WorkflowState, access: AgentRunAccess): Promise<NodeResult> {
    const name = node.resource!;
    const text = () => typeof input === 'string' ? input : JSON.stringify(input);
    if (node.type === 'agent') {
      const child = run.children[node.id];
      const result = child
        ? await this.orchestrator.find(child, access)
        : await this.orchestrator.run(name, input, undefined, undefined, { ...access });
      check(result, '找不到关联的 Agent 运行');
      if (['waiting_approval', 'queued', 'running'].includes(result.status || '')) {
        return { childRunId: result.runId, waiting: true };
      }
      check(!result.status || result.status === 'succeeded', 'Agent 执行失败 ' + result.runId);
      return { childRunId: result.runId, output: result.structuredOutput ?? result.output };
    }
    if (node.type === 'model') return { output: await this.chat(text(), name || undefined, access) };
    if (node.type === 'knowledge') {
      const query = text().trim();
      check(query && query.length <= 4096, '检索内容长度应为 1 到 4096');
      const { hits } = await this.retriever.preview(undefined, query, node.topK ?? 5, {
        scope: access.scope, filter: access.ragFilter,
      });
      return { output: retrievalOutput(hits) };
    }
    if (node.type === 'tool') {
      const call = node.id + '-' + run.steps.length;
      const result = await this.executor.execute(name, input, {
        runId: run.id, scope: access.scope, userId: access.userId, keyId: access.keyId,
        ragFilter: access.ragFilter, toolCallId: call, idempotencyKey: run.id + ':' + call,
      }, { skills: [], tools: [name] }, false, {
        checkApproval: true, approved: run.passed.includes('approval:' + node.id),
      });
      check(!result.error, '工具执行失败 ' + result.error?.code);
      return { output: result.output ?? null };
    }
    return { output: input };
  }

  private async chat(prompt: string, model: string | undefined, access: AgentRunAccess): Promise<string> {
    const inspected = this.guard.inspectInput(prompt);
    check(inspected.safe, '模型输入触发安全规则');
    const agent = 'workflow';
    let reservation = await this.billing.assertQuotaAdmission(agent, { ...access });
    let lease: Awaited<ReturnType<QuotaService['maintainReservation']>>;
    let usage: TokenUsage | undefined;
    let actual = model;
    try {
      reservation = await this.billing.reserveModelCallBudget({
        agent, model, scope: access.scope, estimatedPromptTokens: Math.ceil(inspected.value.length / 3) + 4,
        quotaAccess: { keyId: access.keyId, userId: access.userId, accessQuota: access.quota },
        reuseReservation: reservation,
      });
      lease = await this.quota.maintainReservation(reservation);
      const result = await this.planner.chat([{ role: 'user', content: inspected.value }], {
        model, signal: lease?.signal, hardBudgetTokens: reservation?.approvedTokens,
        onResolvedModel: key => { actual = key; },
      });
      usage = result.usage;
      const checked = this.guard.inspectOutput(result.output);
      check(checked.safe, '模型输出触发安全规则');
      return checked.value;
    } finally {
      lease?.stop();
      if (reservation) {
        await this.billing.settleModelCallBudget({ agent, model: actual, reservation, usage });
      } else if (usage) {
        const pricing = resolveModelPricing(this.config, actual);
        const cost = pricing && calculateUsageCost(usage, pricing);
        await this.quota.recordUsage({
          agent, scope: access.scope, keyId: access.keyId, userId: access.userId, accessQuota: access.quota,
        }, { tokens: usage.totalTokens, cost: cost?.totalCost });
      }
    }
  }
}
