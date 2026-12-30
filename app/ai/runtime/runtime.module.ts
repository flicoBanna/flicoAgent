import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { CacheModule } from '../cache/cache.module';
import { QuotaModule } from '../governance/quota.module';
import { GuardrailModule } from '../guardrail/guardrail.module';
import { MemoryModule } from '../memory/memory.module';
import { ObservabilityModule } from '../observability/observability.module';
import { RagModule } from '../rag/rag.module';
import { SkillModule } from '../skill/skill.module';
import { StoreModule } from '../store/store.module';
import { ToolModule } from '../tool/tool.module';
import { RuntimeHookRegistry } from './hooks/runtime-hooks';
import { LlmCircuitBreakerService } from './internal/llm-circuit-breaker';
import { LangChainPlannerService } from './langchain/langchain-planner.service';
import { LangGraphOrchestratorService } from './langgraph/langgraph-orchestrator.service';
import { RunApprovalService } from './services/run-approval.service';
import { RunBillingService } from './services/run-billing.service';
import { RunLeaseService } from './services/run-lease.service';
import { RunSchedulerService } from './services/run-scheduler.service';
import { RunSubscriptionService } from './services/run-subscription.service';

/**
 * LangChain / LangGraph 生产运行时模块 (RuntimeModule)
 *
 * 【职责】
 * 组装基于 LangChain (Planner) 与 LangGraph (Orchestrator) 的 Agent 生产运行时：
 * 1. 导入各依赖子模块：AgentModule, SkillModule, ToolModule, StoreModule, MemoryModule, GuardrailModule, CacheModule, RagModule；
 * 2. 内部注册运行时生命周期、租约、调度、审批、计费、订阅、钩子注册表与编排服务；
 * 3. 导出 LangGraphOrchestratorService 及拆分后的核心运行时服务。
 */
@Module({
  imports: [
    AgentModule,
    SkillModule,
    ToolModule,
    StoreModule,
    MemoryModule,
    GuardrailModule,
    QuotaModule,
    ObservabilityModule,
    CacheModule,
    RagModule,
  ],
  providers: [
    LlmCircuitBreakerService,
    LangChainPlannerService,
    RuntimeHookRegistry,
    RunLeaseService,
    RunBillingService,
    RunSubscriptionService,
    RunApprovalService,
    RunSchedulerService,
    LangGraphOrchestratorService,
  ],
  exports: [
    LangGraphOrchestratorService,
    LangChainPlannerService,
    LlmCircuitBreakerService,
    RuntimeHookRegistry,
    RunLeaseService,
    RunBillingService,
    RunSubscriptionService,
    RunApprovalService,
    RunSchedulerService,
  ],
})
export class RuntimeModule {}
