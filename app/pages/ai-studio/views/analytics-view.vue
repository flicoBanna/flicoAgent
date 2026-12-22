<template>
  <div class="analytics-view">
    <div class="analytics-head">
      <div>
        <h2 class="page-title">运营监控与配额大盘</h2>
        <span class="muted">基于最近 {{ runs.length }} 条运行记录、实时租户配额与脱敏运行时配置</span>
      </div>
      <el-button size="small" :loading="loading" @click="refreshAll">刷新监控数据</el-button>
    </div>

    <!-- KPI 卡片 -->
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">样本运行总数</div>
        <div class="kpi-value">{{ metrics.summary.totalRuns }}</div>
        <div class="kpi-sub">
          成功 {{ metrics.summary.succeeded }} · 待批 {{ metrics.summary.waitingApproval }} · 失败 {{ metrics.summary.failed }}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">运行成功率</div>
        <div class="kpi-value success">{{ metrics.summary.successRate }}%</div>
        <div class="kpi-sub">按最近运行记录汇总</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计 Token 消耗</div>
        <div class="kpi-value primary">{{ formatNumber(metrics.summary.totalTokens) }}</div>
        <div class="kpi-sub">
          输入 {{ formatNumber(metrics.summary.inputTokens) }} / 输出 {{ formatNumber(metrics.summary.outputTokens) }}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计估算费用</div>
        <div class="kpi-value warning">
          {{ metrics.summary.totalCost !== null ? `${metrics.summary.totalCost.toFixed(6)} ${metrics.summary.currency}` : '未配置定价' }}
        </div>
        <div class="kpi-sub">由模型定价表实时核算</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">平均模型耗时</div>
        <div class="kpi-value">{{ metrics.summary.avgDurationMs }} ms</div>
        <div class="kpi-sub">仅统计包含耗时指标的运行</div>
      </div>
    </section>

    <!-- 实时租户配额面板 -->
    <section v-if="routing" class="panel-card">
      <h3>模型路由与负载 · {{ strategyNames[routing.strategy] }}</h3>
      <p class="muted">当前进程启动以来的统计，耗时为成功调用的指数移动平均值。智能改选仅统计首选模型发生变化且成功的调用。</p>
      <el-tag v-for="(strategy, purpose) in routing.byPurpose" :key="purpose">{{ purpose }} · {{ strategyNames[strategy] }}</el-tag>
      <el-table :data="routing.items" empty-text="当前进程暂无模型调用" size="small">
        <el-table-column prop="model" label="模型" min-width="130" />
        <el-table-column prop="circuit" label="熔断状态" />
        <el-table-column label="在途 / 上限" width="110">
          <template #default="{ row }">{{ row.active }} / {{ row.limit || '不限' }}</template>
        </el-table-column>
        <el-table-column prop="latencyMs" label="耗时 ms" />
        <el-table-column prop="routed" label="智能改选" />
        <el-table-column prop="succeeded" label="成功" />
        <el-table-column prop="overloaded" label="满载跳过" />
        <el-table-column prop="failed" label="失败" />
        <el-table-column prop="cancelled" label="取消" />
      </el-table>
    </section>

    <section class="panel-card">
      <div class="panel-header">
        <span class="panel-title">当前调用方配额状态 (GET /api/ai/quota)</span>
        <el-tag v-if="quota" :type="quota.enabled ? 'success' : 'info'" size="small" effect="dark">
          {{ quota.enabled ? '配额治理已启用' : '配额治理未启用' }}
        </el-tag>
      </div>

      <el-empty v-if="!quota" description="未获取到配额信息（请检查鉴权或服务端配置）" :image-size="48" />
      <div v-else class="quota-body">
        <div class="quota-meta">
          <span>主体：<code>{{ quota.subject }}</code></span>
          <span>UTC 日期：<code>{{ quota.day }}</code></span>
          <span>重置时间：<code>{{ quota.resetAt }}</code></span>
          <span>今日请求数：<code>{{ (quota.used && quota.used.requests) || 0 }}</code></span>
          <span v-if="quota.limits && quota.limits.qps">QPS 上限：<code>{{ quota.limits.qps }}/s</code></span>
          <span v-if="quota.limits && quota.limits.rpm">RPM 上限：<code>{{ quota.limits.rpm }}/min</code></span>
        </div>

        <div class="quota-bars">
          <div class="quota-bar-item">
            <div class="quota-bar-label">
              <span>每日 Token 配额</span>
              <span class="mono">
                {{ formatNumber((quota.used && quota.used.tokens) || 0) }}
                /
                {{ quota.limits && quota.limits.dailyTokens ? formatNumber(quota.limits.dailyTokens) : '不限' }}
              </span>
            </div>
            <el-progress
              :percentage="tokenQuotaPercent"
              :status="progressStatus(tokenQuotaPercent)"
              :stroke-width="10"
            />
          </div>

          <div class="quota-bar-item">
            <div class="quota-bar-label">
              <span>每日费用配额</span>
              <span class="mono">
                {{ Number((quota.used && quota.used.cost) || 0).toFixed(6) }}
                /
                {{ quota.limits && quota.limits.dailyCost !== undefined ? quota.limits.dailyCost : '不限' }}
              </span>
            </div>
            <el-progress
              :percentage="costQuotaPercent"
              :status="progressStatus(costQuotaPercent)"
              :stroke-width="10"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- ECharts 图表行 -->
    <section class="charts-grid">
      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">近期运行 Token 趋势 (Input / Output)</span>
        </div>
        <EchartPanel :option="tokenChartOption" height="280px" />
      </div>

      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">近期模型响应耗时 (ms)</span>
        </div>
        <EchartPanel :option="latencyChartOption" height="280px" />
      </div>

      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">运行状态分布</span>
        </div>
        <EchartPanel :option="statusChartOption" height="280px" />
      </div>
    </section>

    <!-- E13: OpenTelemetry (GenAI) 可观测性与 Prometheus 指标 -->
    <section class="panel-card">
      <div class="panel-header">
        <div class="otel-header-left">
          <span class="panel-title">OpenTelemetry (GenAI) 可观测性与实时 Spans</span>
          <el-tag
            v-if="otelMetrics"
            :type="otelMetrics.enabled ? 'success' : 'info'"
            size="small"
            effect="dark"
          >
            {{ otelMetrics.enabled ? `已启用 · ${otelMetrics.serviceName}` : '未启用（需配置 ai.observability）' }}
          </el-tag>
          <el-tag v-if="otelMetrics && otelMetrics.exporter" size="small" type="primary">
            OTLP 已导出 {{ otelMetrics.exporter.exportedSpans }} / 待发 {{ otelMetrics.exporter.pendingSpans }}
            <template v-if="otelMetrics.exporter.exportErrors"> · 错误 {{ otelMetrics.exporter.exportErrors }}</template>
          </el-tag>
        </div>
        <div class="otel-actions">
          <el-button size="small" plain :loading="loadingProm" @click="openPrometheusDialog">
            Prometheus 指标
          </el-button>
          <el-button
            size="small"
            type="primary"
            plain
            :loading="flushingOtel"
            :disabled="!otelMetrics || !otelMetrics.enabled"
            @click="flushOtelSpans"
          >
            立即 Flush OTLP
          </el-button>
        </div>
      </div>

      <div v-if="otelMetrics" class="otel-summary-grid">
        <div class="otel-stat-box">
          <div class="otel-stat-label">运行耗时分位 (p50 / p95 / p99)</div>
          <div class="otel-stat-val mono">
            {{ otelMetrics.latency.runDuration.p50Ms }} /
            {{ otelMetrics.latency.runDuration.p95Ms }} /
            {{ otelMetrics.latency.runDuration.p99Ms }} ms
          </div>
        </div>
        <div class="otel-stat-box">
          <div class="otel-stat-label">模型耗时分位 (p50 / p95 / p99)</div>
          <div class="otel-stat-val mono">
            {{ otelMetrics.latency.modelDuration.p50Ms }} /
            {{ otelMetrics.latency.modelDuration.p95Ms }} /
            {{ otelMetrics.latency.modelDuration.p99Ms }} ms
          </div>
        </div>
        <div class="otel-stat-box">
          <div class="otel-stat-label">关键事件计数</div>
          <div class="otel-stat-val">
            RAG {{ otelMetrics.steps.ragRetrievals }} · 委派 {{ otelMetrics.steps.delegations }} · 切备 {{ otelMetrics.steps.fallbacks }} · 护栏 {{ otelMetrics.runs.guardrailBlocked }} · 工具错误 {{ otelMetrics.steps.toolErrors }}
          </div>
        </div>
      </div>

      <div class="span-filter-bar">
        <el-input
          v-model="spanFilter.traceId"
          size="small"
          clearable
          placeholder="按 traceId 筛选"
          style="width: 240px"
          @keyup.enter="loadOtelSpans"
        />
        <el-input
          v-model="spanFilter.runId"
          size="small"
          clearable
          placeholder="按 runId 筛选"
          style="width: 220px"
          @keyup.enter="loadOtelSpans"
        />
        <el-button size="small" :loading="loadingSpans" @click="loadOtelSpans">查询 Spans</el-button>
      </div>

      <el-table
        v-loading="loadingSpans"
        :data="otelSpans"
        size="small"
        max-height="300"
        empty-text="暂无 GenAI Span（开启 ai.observability 并运行 Agent 后显示）"
      >
        <el-table-column type="expand">
          <template #default="{ row }">
            <pre class="span-attr-pre">{{ formatJson(row.attributes) }}</pre>
          </template>
        </el-table-column>
        <el-table-column prop="name" label="Span 名称" min-width="180" show-overflow-tooltip />
        <el-table-column label="操作类型" width="130">
          <template #default="{ row }">
            <el-tag size="small" :type="spanOpTagType(row.attributes && row.attributes['gen_ai.operation.name'])">
              {{ (row.attributes && row.attributes['gen_ai.operation.name']) || row.kind }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="Trace ID" width="135">
          <template #default="{ row }">
            <span class="mono" :title="row.traceId">{{ String(row.traceId || '').slice(0, 12) }}…</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="85">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status && row.status.code === 'ERROR' ? 'danger' : 'success'">
              {{ (row.status && row.status.code) || 'OK' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="耗时" width="90">
          <template #default="{ row }">
            <span class="mono">{{ row.durationMs }} ms</span>
          </template>
        </el-table-column>
        <el-table-column label="Tokens" width="110">
          <template #default="{ row }">
            <span v-if="row.attributes && row.attributes['flico.usage.total_tokens']" class="mono">
              {{ row.attributes['flico.usage.total_tokens'] }}
            </span>
            <span v-else class="muted">-</span>
          </template>
        </el-table-column>
      </el-table>
    </section>

    <el-dialog v-model="promDialogVisible" title="Prometheus 文本指标 (GET /api/ai/observability/prometheus)" width="760px">
      <div class="prom-dialog-bar">
        <span class="muted">可直接接入 Prometheus scrape / Grafana 监控大盘</span>
        <el-button size="small" type="primary" plain @click="copyPrometheus">复制指标文本</el-button>
      </div>
      <pre class="prom-text-pre">{{ prometheusText || '暂无指标数据' }}</pre>
    </el-dialog>

    <!-- 运行时脱敏配置总览 -->
    <section class="panel-card">
      <div class="panel-header">
        <span class="panel-title">运行时脱敏配置总览 (GET /api/ai/agent/config)</span>
      </div>
      <el-empty v-if="!config" description="暂无配置数据" :image-size="48" />
      <el-descriptions v-else :column="2" border size="small">
        <el-descriptions-item label="默认模型 / 可用模型">
          <code>{{ (config.llm && config.llm.default) || '-' }}</code>
          <span v-if="config.llm && config.llm.models && config.llm.models.length" class="muted">
            ({{ config.llm.models.join(', ') }})
          </span>
        </el-descriptions-item>
        <el-descriptions-item label="容灾回退 / 计价模型">
          <span>Fallbacks: {{ (config.llm && config.llm.fallbacks && config.llm.fallbacks.join(', ')) || '无' }}</span>
          <span> · Pricing: {{ (config.llm && config.llm.pricingModels && config.llm.pricingModels.join(', ')) || '无' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="RAG 模式 / 向量存储">
          <code>{{ (config.rag && config.rag.mode) || '-' }}</code>
          / <code>{{ (config.rag && config.rag.vector && config.rag.vector.driver) || '-' }}</code>
          / source: <code>{{ (config.rag && config.rag.source && config.rag.source.driver) || '-' }}</code>
        </el-descriptions-item>
        <el-descriptions-item label="切分策略 / Rerank / ACL / 打标">
          <span>chunk={{ (config.rag && config.rag.chunk && config.rag.chunk.strategy) || 'fixed' }}</span>
          <span> · rerank={{ (config.rag && config.rag.rerank && config.rag.rerank.enabled) ? config.rag.rerank.provider : 'off' }}</span>
          <span> · acl={{ (config.rag && config.rag.acl && config.rag.acl.enforceScope) ? 'enforced' : 'off' }}</span>
          <span> · tagging={{ (config.rag && config.rag.tagging && config.rag.tagging.enabled) ? `rules:${config.rag.tagging.rulesCount}${config.rag.tagging.llmEnabled ? '+llm' : ''}` : 'off' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="执行并发 / 迭代上限">
          <span>maxIterations={{ config.maxIterations }}</span>
          <span> · toolConcurrency={{ config.toolConcurrency }}</span>
          <span> · threadEnabled={{ config.threadEnabled ? 'true' : 'false' }}</span>
        </el-descriptions-item>
        <el-descriptions-item label="会话记忆与摘要压缩">
          <span>maxTurns={{ (config.memory && config.memory.maxTurns) || '-' }}</span>
          <span v-if="config.memory && config.memory.maxContextTokens">
            · maxContextTokens={{ config.memory.maxContextTokens }}
          </span>
          <span> · summarization={{ (config.memory && config.memory.summarization && config.memory.summarization.enabled) ? 'on' : 'off' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="安全护栏与 PII 脱敏">
          <span v-if="config.guardrail">
            enabled={{ config.guardrail.enabled ? 'true' : 'false' }}
            · pii={{ config.guardrail.pii && config.guardrail.pii.enabled ? config.guardrail.pii.mode : 'off' }}
          </span>
          <span v-else class="muted">默认配置</span>
        </el-descriptions-item>
        <el-descriptions-item label="已注册 Agent / Tool">
          <span>Agents: {{ studioStore.agents.length }}</span>
          <span> · Tools: {{ studioStore.tools.length }}</span>
          <span> · MCP: {{ (config.mcp && config.mcp.enabled) ? 'enabled' : 'disabled' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="OpenTelemetry 可观测性 (E13)">
          <span v-if="config.observability && config.observability.enabled">
            service={{ config.observability.serviceName }}
            · otlp={{ config.observability.otlpEnabled ? 'on' : 'off' }}
            · prom={{ config.observability.prometheusEnabled ? 'on' : 'off' }}
            · sample={{ config.observability.sampleRate }}
          </span>
          <span v-else class="muted">未启用</span>
        </el-descriptions-item>
        <el-descriptions-item label="自动化触发器 (E14) / 长期记忆 (E15)">
          <span>
            Triggers={{ (config.triggers && config.triggers.enabled) ? `cron:${config.triggers.cronCount} webhook:${config.triggers.webhookCount}` : 'off' }}
          </span>
          <span>
            · LongTerm={{ (config.memory && config.memory.longTerm && config.memory.longTerm.enabled) ? `${config.memory.longTerm.mode}/${config.memory.longTerm.storeDriver}` : 'off' }}
          </span>
        </el-descriptions-item>
      </el-descriptions>
    </section>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import {
  aggregateRunMetrics,
  buildLatencyChartOption,
  buildStatusPieChartOption,
  buildTokenTrendChartOption,
} from '../utils/studio-metrics.js';
import EchartPanel from '../components/echart-panel.vue';

const studioStore = useAiStudioStore();
const runs = ref([]);
const loading = ref(false);
const otelMetrics = ref(null);
const otelSpans = ref([]);
const loadingSpans = ref(false);
const flushingOtel = ref(false);
const promDialogVisible = ref(false);
const loadingProm = ref(false);
const prometheusText = ref('');
const spanFilter = reactive({
  traceId: '',
  runId: '',
});

const quota = computed(() => studioStore.quota);
const config = computed(() => studioStore.config);
const metrics = computed(() => aggregateRunMetrics(runs.value));

const tokenChartOption = computed(() => buildTokenTrendChartOption(metrics.value));
const latencyChartOption = computed(() => buildLatencyChartOption(metrics.value));
const statusChartOption = computed(() => buildStatusPieChartOption(metrics.value));

const tokenQuotaPercent = computed(() => {
  const limit = quota.value && quota.value.limits && quota.value.limits.dailyTokens;
  const used = (quota.value && quota.value.used && quota.value.used.tokens) || 0;
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
});

const costQuotaPercent = computed(() => {
  const limit = quota.value && quota.value.limits && quota.value.limits.dailyCost;
  const used = (quota.value && quota.value.used && quota.value.used.cost) || 0;
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
});

function progressStatus(pct) {
  if (pct >= 90) return 'exception';
  if (pct >= 70) return 'warning';
  return 'success';
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString('en-US');
}

function formatJson(value) {
  try {
    return JSON.stringify(value || {}, null, 2);
  } catch (_) {
    return String(value || '');
  }
}

function spanOpTagType(op) {
  if (op === 'invoke_agent') return 'primary';
  if (op === 'chat') return 'success';
  if (op === 'retrieve' || op === 'delegate_agent') return 'warning';
  if (op === 'guardrail' || op === 'llm_fallback') return 'danger';
  return 'info';
}

async function loadOtelSpans() {
  loadingSpans.value = true;
  try {
    const res = await aiApi.listObservabilitySpans({
      limit: 50,
      traceId: spanFilter.traceId.trim(),
      runId: spanFilter.runId.trim(),
    }, studioStore.auth);
    otelSpans.value = (res && Array.isArray(res.data)) ? res.data : [];
  } catch (_) {
    otelSpans.value = [];
  } finally {
    loadingSpans.value = false;
  }
}

async function openPrometheusDialog() {
  loadingProm.value = true;
  try {
    prometheusText.value = await aiApi.getObservabilityPrometheus(studioStore.auth);
    promDialogVisible.value = true;
  } catch (error) {
    ElMessage.error(error.message || '读取 Prometheus 指标失败');
  } finally {
    loadingProm.value = false;
  }
}

async function copyPrometheus() {
  try {
    await navigator.clipboard.writeText(prometheusText.value || '');
    ElMessage.success('已复制 Prometheus 指标文本');
  } catch (_) {
    ElMessage.warning('当前浏览器不支持自动复制，请手动选中复制');
  }
}

async function flushOtelSpans() {
  flushingOtel.value = true;
  try {
    await aiApi.flushObservability(studioStore.auth);
    ElMessage.success('已触发 OTLP 队列立即导出');
    const obsRes = await aiApi.getObservabilityMetrics(studioStore.auth).catch(() => null);
    if (obsRes && obsRes.data) otelMetrics.value = obsRes.data;
  } catch (error) {
    ElMessage.error(error.message || 'Flush 失败（需要 admin 或 ingest 权限）');
  } finally {
    flushingOtel.value = false;
  }
}

const strategyNames = { ordered: '按配置顺序', balanced: '成本与延迟均衡', cost: '成本优先', latency: '延迟优先' };
const routing = ref(null);
watch(() => studioStore.auth, () => { routing.value = null; });

async function refreshAll() {
  loading.value = true;
  try {
    const auth = studioStore.auth;
    const [runsRes, obsRes, stats] = await Promise.all([
      aiApi.listRuns({ limit: 100, offset: 0 }, studioStore.auth),
      aiApi.getObservabilityMetrics(studioStore.auth).catch(() => null),
      aiApi.modelStats(auth).catch(() => null),
      studioStore.refreshMetadata(),
      loadOtelSpans(),
    ]);
    if (auth !== studioStore.auth) return;
    routing.value = stats?.data ?? null;
    runs.value = (runsRes && runsRes.data && Array.isArray(runsRes.data.items)) ? runsRes.data.items : [];
    otelMetrics.value = (obsRes && obsRes.data) ? obsRes.data : null;
  } catch (error) {
    ElMessage.error(error.message || '加载监控数据失败');
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  refreshAll();
});
</script>

<style lang="less" scoped>
.analytics-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.analytics-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.page-title {
  margin: 0 0 4px;
  font-size: 18px;
  font-weight: 600;
  color: #f0f2f5;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 12px;
}

.kpi-card {
  padding: 14px 16px;
  border-radius: 10px;
  background: #161920;
  border: 1px solid #262932;
}

.kpi-label {
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}

.kpi-value {
  font-size: 22px;
  font-weight: 700;
  color: #f0f2f5;
  margin-bottom: 4px;

  &.primary {
    color: #409eff;
  }

  &.success {
    color: #67c23a;
  }

  &.warning {
    color: #e6a23c;
  }
}

.kpi-sub {
  font-size: 11px;
  color: #8d9095;
}

.panel-card {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px 16px;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.panel-title {
  font-size: 14px;
  font-weight: 600;
  color: #e5eaf3;
}

.quota-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.quota-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: #cfd3dc;

  code {
    padding: 1px 6px;
    border-radius: 4px;
    background: #232732;
    color: #79bbff;
  }
}

.quota-bars {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 16px;
}

.quota-bar-label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #a3a6ad;
  margin-bottom: 6px;
}

.charts-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
}

.mono {
  font-family: monospace;
}

.muted {
  color: #909399;
  font-size: 12px;
}

.otel-header-left,
.otel-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.otel-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.otel-stat-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: #12151c;
  border: 1px solid #242834;
}

.otel-stat-label {
  font-size: 11px;
  color: #909399;
  margin-bottom: 4px;
}

.otel-stat-val {
  font-size: 13px;
  color: #e5eaf3;
}

.span-filter-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.span-attr-pre,
.prom-text-pre {
  margin: 0;
  padding: 10px;
  border-radius: 6px;
  background: #0f1117;
  color: #cfd3dc;
  font-size: 12px;
  overflow: auto;
  max-height: 360px;
}

.prom-dialog-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

@media (max-width: 1180px) {
  .charts-grid {
    grid-template-columns: 1fr;
  }
}
</style>
