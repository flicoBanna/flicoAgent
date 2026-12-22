<template>
  <div class="runs-view">
    <!-- 待审批队列横幅 -->
    <section v-if="pendingApprovalRuns.length > 0" class="approval-queue">
      <div class="section-title-row">
        <span class="section-title">待人工审批队列 ({{ pendingApprovalRuns.length }})</span>
        <span class="section-hint">批准或拒绝后，服务端将自动恢复或终止对应运行</span>
      </div>
      <div class="approval-cards">
        <div
          v-for="item in pendingApprovalRuns"
          :key="item.runId"
          class="approval-card"
        >
          <div class="approval-card-head">
            <el-tag type="warning" size="small" effect="dark">WAITING APPROVAL</el-tag>
            <span class="mono">{{ item.agent }}</span>
            <el-button link type="primary" size="small" @click="selectRun(item.runId)">
              {{ shortId(item.runId) }}
            </el-button>
          </div>
          <div class="approval-card-body">
            <div>
              <strong>{{ item.approval.name }}</strong>
              <span class="muted">({{ item.approval.kind }})</span>
            </div>
            <pre class="approval-pre">{{ formatJson(item.approval.input) }}</pre>
          </div>
          <div class="approval-card-actions">
            <el-button
              size="small"
              type="success"
              :loading="decidingRunId === item.runId"
              @click="handleApproval(item, true)"
            >
              批准继续
            </el-button>
            <el-button
              size="small"
              type="danger"
              plain
              :loading="decidingRunId === item.runId"
              @click="handleApproval(item, false)"
            >
              拒绝执行
            </el-button>
          </div>
        </div>
      </div>
    </section>

    <div class="runs-grid">
      <!-- 左侧：运行历史列表 -->
      <section class="runs-list-panel">
        <div class="panel-toolbar">
          <el-select
            v-model="statusFilter"
            size="small"
            style="width: 150px;"
            aria-label="按运行状态筛选"
          >
            <el-option label="全部状态" value="all" />
            <el-option label="waiting_approval" value="waiting_approval" />
            <el-option label="running" value="running" />
            <el-option label="succeeded" value="succeeded" />
            <el-option label="failed" value="failed" />
            <el-option label="cancelled" value="cancelled" />
            <el-option label="interrupted" value="interrupted" />
          </el-select>
          <el-button size="small" :loading="loadingList" @click="loadRuns">刷新</el-button>
        </div>

        <el-table
          :data="filteredRuns"
          size="small"
          height="540"
          highlight-current-row
          row-key="runId"
          @row-click="handleRowClick"
        >
          <el-table-column label="Run ID" min-width="115">
            <template #default="{ row }">
              <span class="mono">{{ shortId(row.runId) }}</span>
            </template>
          </el-table-column>
          <el-table-column prop="agent" label="Agent" min-width="100" show-overflow-tooltip />
          <el-table-column label="状态" width="128">
            <template #default="{ row }">
              <el-tag :type="statusTagType(row.status)" size="small" effect="dark">
                {{ row.status }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="Tokens" width="84" align="right">
            <template #default="{ row }">
              <span class="mono">{{ (row.usage && row.usage.totalTokens) || '-' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="耗时" width="82" align="right">
            <template #default="{ row }">
              <span class="mono">
                {{ typeof row.modelDurationMs === 'number' ? `${row.modelDurationMs}ms` : '-' }}
              </span>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="76" fixed="right">
            <template #default="{ row }">
              <el-button
                v-if="isActiveStatus(row.status)"
                link
                type="danger"
                size="small"
                @click.stop="handleCancelRun(row)"
              >
                取消
              </el-button>
              <span v-else class="muted">-</span>
            </template>
          </el-table-column>
        </el-table>

        <div class="pager-bar">
          <el-button size="small" :disabled="offset === 0 || loadingList" @click="prevPage">上一页</el-button>
          <span class="muted">偏移 {{ offset }} · 本页 {{ runs.length }} 条</span>
          <el-button size="small" :disabled="runs.length < limit || loadingList" @click="nextPage">下一页</el-button>
        </div>
      </section>

      <!-- 右侧：运行详情 / 状态图 / 委派调用树 -->
      <section class="run-detail-panel">
        <el-tabs v-model="activeDetailTab">
          <el-tab-pane label="运行详情与委派树" name="detail">
            <div v-if="loadingDetail" class="detail-loading">
              <el-skeleton :rows="6" animated />
            </div>
            <el-empty v-else-if="!selectedRun" description="点击左侧运行记录查看完整轨迹、委派树与引用" :image-size="64" />
            <div v-else class="detail-content">
              <div class="detail-head">
                <div class="detail-title-row">
                  <el-tag :type="statusTagType(selectedRun.status)" size="small" effect="dark">
                    {{ selectedRun.status }}
                  </el-tag>
                  <span class="detail-agent">{{ selectedRun.agent }}</span>
                  <span class="mono muted">{{ selectedRun.runId }}</span>
                </div>
                <div class="detail-meta-chips">
                  <span v-if="selectedRun.threadId" class="meta-chip">Thread: {{ selectedRun.threadId }}</span>
                  <span v-if="selectedRun.usage && selectedRun.usage.totalTokens" class="meta-chip">
                    Tokens: {{ selectedRun.usage.totalTokens }}
                    ({{ selectedRun.usage.inputTokens || 0 }}/{{ selectedRun.usage.outputTokens || 0 }})
                  </span>
                  <span v-if="selectedRun.cost && typeof selectedRun.cost.totalCost === 'number'" class="meta-chip">
                    Cost: {{ selectedRun.cost.totalCost.toFixed(6) }} {{ selectedRun.cost.currency || 'USD' }}
                  </span>
                  <span v-if="typeof selectedRun.modelDurationMs === 'number'" class="meta-chip">
                    Latency: {{ selectedRun.modelDurationMs }}ms
                  </span>
                </div>
              </div>

              <RunReview v-if="!isActiveStatus(selectedRun.status)" :key="selectedRun.runId" :run-id="selectedRun.runId" />

              <!-- 详情内审批操作 -->
              <div
                v-if="selectedRun.status === 'waiting_approval' && selectedRun.approval"
                class="detail-approval-box"
              >
                <div class="approval-card-body">
                  <div>
                    待审批能力：<strong>{{ selectedRun.approval.name }}</strong>
                    ({{ selectedRun.approval.kind }})
                  </div>
                  <pre class="approval-pre">{{ formatJson(selectedRun.approval.input) }}</pre>
                </div>
                <div class="approval-card-actions">
                  <el-button
                    size="small"
                    type="success"
                    :loading="decidingRunId === selectedRun.runId"
                    @click="handleApproval(selectedRun, true)"
                  >
                    批准继续
                  </el-button>
                  <el-button
                    size="small"
                    type="danger"
                    plain
                    :loading="decidingRunId === selectedRun.runId"
                    @click="handleApproval(selectedRun, false)"
                  >
                    拒绝执行
                  </el-button>
                </div>
              </div>

              <el-alert
                v-if="selectedRun.failure"
                type="error"
                :closable="false"
                show-icon
                :title="`${selectedRun.failure.code || 'FAILURE'}: ${selectedRun.failure.message || ''}`"
              />

              <div v-if="selectedRun.output" class="output-card">
                <div class="sub-label">最终输出</div>
                <pre class="output-pre">{{ selectedRun.output }}</pre>
                <div v-if="selectedRun.citations && selectedRun.citations.length > 0" class="citation-bar">
                  <span class="sub-label">引用溯源：</span>
                  <el-button
                    v-for="(cite, idx) in selectedRun.citations"
                    :key="`${cite.ref}-${idx}`"
                    size="small"
                    plain
                    type="primary"
                    @click="studioStore.openCitation(cite)"
                  >
                    [{{ idx + 1 }}] {{ cite.docId }}
                  </el-button>
                </div>
              </div>

              <!-- 多 Agent 委派调用树 -->
              <div v-if="delegationTree.length > 0" class="tree-card">
                <div class="sub-label">委派调用链 (Delegation Tree)</div>
                <el-tree
                  :data="delegationTree"
                  node-key="runId"
                  default-expand-all
                  :expand-on-click-node="false"
                  @node-click="handleTreeNodeClick"
                >
                  <template #default="{ data }">
                    <div class="tree-node-row" :class="{ active: data.runId === selectedRun.runId }">
                      <el-tag :type="statusTagType(data.status)" size="small">{{ data.status }}</el-tag>
                      <span class="tree-agent">{{ data.agent }}</span>
                      <span class="mono muted">{{ shortId(data.runId) }}</span>
                    </div>
                  </template>
                </el-tree>
              </div>

              <div class="steps-card">
                <div class="sub-label">执行轨迹 ({{ (selectedRun.steps && selectedRun.steps.length) || 0 }} 步)</div>
                <StepTimeline :steps="selectedRun.steps || []" @select-run="selectRun" />
              </div>
            </div>
          </el-tab-pane>

          <el-tab-pane label="执行回放与调试" name="replay">
            <RunReplay v-if="!loadingDetail && selectedRun?.steps?.length" :key="selectedRun.runId"
              :run="selectedRun" :visible="activeDetailTab === 'replay'" @select-run="selectRun" />
            <el-empty v-else description="暂无可回放的执行步骤" />
          </el-tab-pane>

          <el-tab-pane label="状态图拓扑 (LangGraph)" name="graph">
            <div class="graph-toolbar">
              <span class="muted">循环模式：</span>
              <el-radio-group v-model="graphMode" size="small" @change="loadGraph">
                <el-radio-button label="react">react</el-radio-button>
                <el-radio-button label="plan-and-execute">plan-and-execute</el-radio-button>
                <el-radio-button label="reflection">reflection</el-radio-button>
              </el-radio-group>
              <el-tag v-if="selectedRun" type="primary" size="small" effect="plain">
                已高亮当前 Run ({{ shortId(selectedRun.runId) }}) 经过节点
              </el-tag>
            </div>
            <EchartPanel :option="graphChartOption" height="440px" />
            <div class="graph-legend muted">
              蓝色高亮节点表示当前选中运行经过的步骤节点；虚线边表示条件路由 (conditional edge)。支持鼠标缩放与拖拽。
            </div>
          </el-tab-pane>
        </el-tabs>
      </section>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import {
  buildDelegationTree,
  buildGraphChartOption,
  extractVisitedGraphNodes,
} from '../utils/studio-metrics.js';
import RunReplay from '../components/run-replay.vue';
import RunReview from '../components/run-review.vue';
import StepTimeline from '../components/step-timeline.vue';
import EchartPanel from '../components/echart-panel.vue';

const route = useRoute();
const router = useRouter();
const studioStore = useAiStudioStore();

const runs = ref([]);
const limit = ref(20);
const offset = ref(0);
const statusFilter = ref('all');
const loadingList = ref(false);

const selectedRun = ref(null);
const loadingDetail = ref(false);
const decidingRunId = ref('');
const activeDetailTab = ref('detail');

const graphMode = ref('react');
const graphTopology = ref({ nodes: [], edges: [] });

const pendingApprovalRuns = computed(() => runs.value.filter(
  item => item && item.status === 'waiting_approval' && item.approval,
));

const filteredRuns = computed(() => {
  if (statusFilter.value === 'all') return runs.value;
  return runs.value.filter(item => item.status === statusFilter.value);
});

const delegationTree = computed(() => {
  if (!selectedRun.value) return [];
  return buildDelegationTree(runs.value, selectedRun.value);
});

const graphChartOption = computed(() => {
  const visited = selectedRun.value ? extractVisitedGraphNodes(selectedRun.value.steps) : [];
  return buildGraphChartOption(graphTopology.value, visited);
});

function shortId(id) {
  if (!id || typeof id !== 'string') return '-';
  return id.length > 12 ? `${id.slice(0, 8)}...` : id;
}

function isActiveStatus(status) {
  return status === 'queued' || status === 'running' || status === 'waiting_approval';
}

function statusTagType(status) {
  if (status === 'succeeded') return 'success';
  if (status === 'waiting_approval') return 'warning';
  if (status === 'running' || status === 'queued') return 'primary';
  if (status === 'failed' || status === 'interrupted') return 'danger';
  return 'info';
}

function formatJson(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (_) {
    return String(value);
  }
}

async function loadRuns() {
  loadingList.value = true;
  try {
    const auth = studioStore.auth;
    const res = await aiApi.listRuns({ limit: limit.value, offset: offset.value }, auth);
    if (auth !== studioStore.auth) return;
    runs.value = (res && res.data && Array.isArray(res.data.items)) ? res.data.items : [];
  } catch (error) {
    ElMessage.error(error.message || '加载运行记录失败');
  } finally {
    loadingList.value = false;
  }
}

let selection = 0;
async function selectRun(runId) {
  if (!runId) return;
  const request = ++selection;
  loadingDetail.value = true;
  selectedRun.value = null;
  try {
    const res = await aiApi.getRun(runId, studioStore.auth);
    if (selection !== request) return;
    selectedRun.value = (res && res.data) || null;
    if (route.query.runId !== runId) {
      router.replace({ path: '/view/ai-studio/runs', query: { runId } });
    }
  } catch (error) {
    ElMessage.error(error.message || '加载运行详情失败');
  } finally {
    if (selection === request) loadingDetail.value = false;
  }
}

async function loadGraph() {
  try {
    const res = await aiApi.getGraph(graphMode.value, studioStore.auth);
    if (res && Array.isArray(res.nodes)) {
      graphTopology.value = res;
    }
  } catch (error) {
    ElMessage.error(error.message || '加载状态图失败');
  }
}

function handleRowClick(row) {
  if (row && row.runId) {
    selectRun(row.runId);
  }
}

function handleTreeNodeClick(data) {
  if (data && data.runId && (!selectedRun.value || data.runId !== selectedRun.value.runId)) {
    selectRun(data.runId);
  }
}

async function handleCancelRun(row) {
  try {
    await ElMessageBox.confirm(`确认取消运行 ${row.runId} 吗？`, '取消运行', {
      type: 'warning',
      confirmButtonText: '确认取消',
      cancelButtonText: '返回',
    });
    await aiApi.cancelRun(row.runId, studioStore.auth);
    ElMessage.success('已发送取消指令');
    await loadRuns();
    if (selectedRun.value && selectedRun.value.runId === row.runId) {
      await selectRun(row.runId);
    }
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error(error.message || '取消运行失败');
    }
  }
}

async function handleApproval(runItem, approved) {
  if (decidingRunId.value) return;
  const approvalId = runItem?.approval?.id;
  if (!runItem?.runId || !approvalId) {
    ElMessage.error('缺少运行或审批 ID，请刷新后重试');
    return;
  }
  decidingRunId.value = runItem.runId;
  try {
    await aiApi.decideApproval(runItem.runId, approvalId, approved, studioStore.auth);
    ElMessage.success(approved ? '已批准该能力调用，运行将自动恢复' : '已拒绝该能力调用');
    await loadRuns();
    await selectRun(runItem.runId);
  } catch (error) {
    ElMessage.error(error.message || '提交审批决定失败');
  } finally {
    decidingRunId.value = '';
  }
}

function prevPage() {
  offset.value = Math.max(0, offset.value - limit.value);
  loadRuns();
}

function nextPage() {
  offset.value += limit.value;
  loadRuns();
}

watch(() => studioStore.auth, () => {
  selection++;
  selectedRun.value = null;
  loadingDetail.value = false;
  runs.value = [];
  offset.value = 0;
  loadRuns();
});

watch(() => route.query.runId, (nextRunId) => {
  if (typeof nextRunId === 'string' && nextRunId && (!selectedRun.value || selectedRun.value.runId !== nextRunId)) {
    selectRun(nextRunId);
  }
});

onMounted(async () => {
  await Promise.all([loadRuns(), loadGraph()]);
  if (typeof route.query.runId === 'string' && route.query.runId) {
    await selectRun(route.query.runId);
  } else if (runs.value.length > 0) {
    await selectRun(runs.value[0].runId);
  }
});
</script>

<style lang="less" scoped>
.runs-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.approval-queue {
  padding: 14px;
  border-radius: 10px;
  background: rgba(230, 162, 60, 0.08);
  border: 1px solid rgba(230, 162, 60, 0.35);
}

.section-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  gap: 8px;
}

.section-title {
  font-size: 14px;
  font-weight: 600;
  color: #e6a23c;
}

.section-hint {
  font-size: 12px;
  color: #a3a6ad;
}

.approval-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}

.approval-card,
.detail-approval-box {
  padding: 12px;
  border-radius: 8px;
  background: #171a21;
  border: 1px solid #2b2f3a;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.approval-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.approval-card-body {
  font-size: 13px;
}

.approval-pre {
  margin: 6px 0 0;
  padding: 8px;
  border-radius: 6px;
  background: #111318;
  border: 1px solid #262932;
  color: #cfd3dc;
  font-size: 11px;
  max-height: 110px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.approval-card-actions {
  display: flex;
  gap: 8px;
}

.runs-grid {
  display: grid;
  grid-template-columns: 440px 1fr;
  gap: 16px;
  align-items: start;
}

.runs-list-panel,
.run-detail-panel {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  gap: 8px;
}

.pager-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 10px;
  font-size: 12px;
}

.detail-content {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.detail-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.detail-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.detail-agent {
  font-size: 15px;
  font-weight: 600;
  color: #f0f2f5;
}

.detail-meta-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.meta-chip {
  padding: 2px 8px;
  border-radius: 4px;
  background: #20242e;
  color: #cfd3dc;
  font-size: 12px;
  font-family: monospace;
}

.output-card,
.tree-card,
.steps-card {
  padding: 12px;
  border-radius: 8px;
  background: #12141a;
  border: 1px solid #262932;
}

.sub-label {
  font-size: 12px;
  font-weight: 600;
  color: #a3a6ad;
  margin-bottom: 8px;
}

.output-pre {
  margin: 0;
  color: #e5eaf3;
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}

.citation-bar {
  margin-top: 10px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.tree-node-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 6px;
  border-radius: 4px;

  &.active {
    background: rgba(64, 158, 255, 0.16);
  }
}

.tree-agent {
  font-weight: 600;
  color: #e5eaf3;
}

.graph-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.graph-legend {
  margin-top: 8px;
  font-size: 12px;
}

.mono {
  font-family: monospace;
  font-size: 12px;
}

.muted {
  color: #909399;
}

@media (max-width: 1120px) {
  .runs-grid {
    grid-template-columns: 1fr;
  }
}
</style>
