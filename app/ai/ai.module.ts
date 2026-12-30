import { Module } from '@nestjs/common';
import { AccessController } from './access/access.controller';
import { AccessModule } from './access/access.module';
import { AgentModule } from './agent/agent.module';
import { AiController } from './ai.controller';
import { CacheModule } from './cache/cache.module';
import { RunReviewController } from './eval/run-review.controller';
import { QuotaModule } from './governance/quota.module';
import { GuardrailModule } from './guardrail/guardrail.module';
import { McpController } from './mcp/mcp.controller';
import { McpModule } from './mcp/mcp.module';
import { LongTermMemoryController } from './memory/long-term-memory.controller';
import { MemoryModule } from './memory/memory.module';
import { ObservabilityController } from './observability/observability.controller';
import { ObservabilityModule } from './observability/observability.module';
import { RagController } from './rag/rag.controller';
import { RagModule } from './rag/rag.module';
import { RuntimeModule } from './runtime/runtime.module';
import { SkillModule } from './skill/skill.module';
import { StoreModule } from './store/store.module';
import { ToolModule } from './tool/tool.module';
import { TriggerController } from './trigger/trigger.controller';
import { TriggerModule } from './trigger/trigger.module';
import { WorkflowCapabilities } from './workflow/capabilities.service';
import { WorkflowController } from './workflow/workflow.controller';
import { WorkflowService } from './workflow/workflow.service';

/**
 * AI 核心聚合模块 (AiModule)
 */
@Module({
  imports: [
    StoreModule,
    SkillModule,
    ToolModule,
    McpModule,
    AgentModule,
    RuntimeModule,
    RagModule,
    MemoryModule,
    GuardrailModule,
    AccessModule,
    QuotaModule,
    ObservabilityModule,
    TriggerModule,
    CacheModule,
  ],
  controllers: [
    AiController,
    RunReviewController,
    RagController,
    AccessController,
    McpController,
    LongTermMemoryController,
    ObservabilityController,
    TriggerController,
    WorkflowController,
  ],
  providers: [WorkflowCapabilities, WorkflowService],
  exports: [AccessModule, QuotaModule, ObservabilityModule, TriggerModule, MemoryModule, CacheModule],
})
export class AiModule {}
