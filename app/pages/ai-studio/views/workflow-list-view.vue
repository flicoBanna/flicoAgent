<template>
  <section class="workflows" aria-labelledby="list-title">
    <header class="bar">
      <h2 id="list-title">工作流列表</h2>
      <div class="actions">
        <workflow-pending ref="pending" />
        <template v-if="!denied">
          <input ref="file" type="file" accept=".json,application/json" hidden @change="importFile" />
          <el-button :disabled="busy" @click="file.click()">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6" /></svg>
            导入 JSON
          </el-button>
          <el-button type="primary" :disabled="busy" @click="prepare('blank')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16" /></svg>
            新建工作流
          </el-button>
        </template>
      </div>
    </header>

    <div class="panel" :aria-busy="loading">
      <div v-if="error" class="message" role="alert">
        <h3>{{ denied ? '需要管理员权限才能查看工作流列表' : '加载工作流失败' }}</h3>
        <p>{{ denied ? '如果你有审批权限，可在「待处理」中查看和处理审批。' : error }}</p>
        <el-button @click="refresh">重新加载</el-button>
      </div>
      <template v-else>
        <div class="filters">
          <div class="states" role="group" aria-label="发布状态">
            <button v-for="(label, key) in statuses" :key="key" :aria-pressed="filters.status === key"
              @click="filters.status = key; filters.page = 1">
              {{ label }}<span>{{ result.counts[key] }}</span>
            </button>
          </div>
          <div class="search">
            <el-input v-model="filters.query" clearable placeholder="搜索工作流名称或 ID" aria-label="搜索工作流名称或 ID" @input="filters.page = 1">
              <template #prefix>
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" /></svg>
              </template>
            </el-input>
            <el-button aria-label="刷新列表" title="刷新列表" :loading="loading" @click="refresh">
              <svg v-if="!loading" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 0 0-14-4L4 9m0-6v6h6M4 14a8 8 0 0 0 14 4l2-3m0 6v-6h-6" /></svg>
            </el-button>
          </div>
        </div>
        <div v-if="loading && !items.length" class="message" role="status">正在加载工作流…</div>
        <div v-else-if="!items.length" class="message">
          <div class="diagram" aria-hidden="true">
            <svg viewBox="0 0 260 116">
              <path d="M43 58h65m45 0h12q13 0 13-13v-4q0-13 13-13h25m-63 30h12q13 0 13 13v4q0 13 13 13h25" />
            </svg>
            <workflow-icon kind="start" /><workflow-icon kind="agent" />
            <workflow-icon kind="tool" /><workflow-icon kind="approval" />
          </div>
          <h3>还没有工作流</h3>
          <p>从空白画布开始，或用订单示例体验条件分支和人工审批。</p>
          <div class="starters">
            <el-button type="primary" :disabled="busy" @click="prepare('blank')">创建空白工作流</el-button>
            <el-button :disabled="busy" @click="prepare('example')">使用订单审批示例</el-button>
          </div>
        </div>
        <div v-else-if="!result.total" class="message" role="status">
          <h3>没有匹配的工作流</h3>
          <el-button @click="clearFilters">清除筛选</el-button>
        </div>
        <template v-else>
          <table>
            <thead><tr><th>工作流名称 / ID</th><th>节点数</th><th>发布状态</th><th>最近更新</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="item in result.rows" :key="item.id">
                <td>
                  <div class="identity">
                    <workflow-icon kind="parallel" />
                    <div>
                      <router-link :to="workflowEditor(item.id)" :title="item.name">{{ item.name }}</router-link>
                      <code :title="item.id">{{ item.id }}</code>
                    </div>
                  </div>
                </td>
                <td class="nodes">{{ item.nodeCount }}<span> 个节点</span></td>
                <td class="status">
                  <span :class="{ live: item.published }">{{ item.published ? '已发布 v' + item.published : '未发布' }}</span>
                  <small v-if="item.hasChanges">有新草稿</small>
                </td>
                <td class="date">{{ item.updatedAt ? dateFormat.format(new Date(item.updatedAt)) : '—' }}</td>
                <td>
                  <div class="links">
                    <router-link :to="workflowEditor(item.id)">编辑</router-link>
                    <router-link :to="workflowEditor(item.id, { mode: item.published ? 'run' : 'debug' })">
                      {{ item.published ? '运行' : '调试' }}
                    </router-link>
                    <el-dropdown trigger="click" :disabled="busy" @command="command => handle(command, item)">
                      <button class="more" :aria-label="item.name + '的更多操作'">•••</button>
                      <template #dropdown>
                        <el-dropdown-menu>
                          <el-dropdown-item command="copy">复制为新工作流</el-dropdown-item>
                          <el-dropdown-item command="export">导出草稿 JSON</el-dropdown-item>
                        </el-dropdown-menu>
                      </template>
                    </el-dropdown>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <footer>
            <span>共 {{ result.total }} 个工作流</span>
            <el-pagination v-if="result.total > pageSize" small layout="prev, pager, next" :page-size="pageSize"
              :pager-count="5" :total="result.total" :current-page="result.page" @current-change="filters.page = $event" />
          </footer>
        </template>
      </template>
    </div>

    <el-dialog v-model="dialog" :title="titles[source]" width="min(460px, 94vw)" :close-on-click-modal="false">
      <form id="create-workflow" @submit.prevent="create">
        <label for="new-name">工作流名称</label>
        <el-input id="new-name" v-model="name" maxlength="80" show-word-limit placeholder="输入工作流名称" />
        <div v-if="source === 'blank' || source === 'example'" class="options" role="group" aria-label="选择起点">
          <button v-for="(title, key) in templates" :key="key" type="button" :aria-pressed="source === key" @click="chooseTemplate(key)">
            <workflow-icon :kind="key === 'blank' ? 'start' : 'approval'" />
            <span>{{ title }}<small>{{ key === 'blank' ? '仅包含开始和结束节点' : '计算金额、条件分支和人工审批' }}</small></span>
          </button>
        </div>
        <p v-else-if="graph">包含 {{ graph.nodes.length }} 个节点和 {{ graph.edges.length }} 条连线，将保存为独立草稿。</p>
      </form>
      <template #footer>
        <el-button :disabled="busy" @click="dialog = false">取消</el-button>
        <el-button type="primary" form="create-workflow" native-type="submit" :loading="busy" :disabled="!name.trim()">创建并编辑</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import { downloadWorkflow, example, workflowEditor, workflowList } from '../utils/workflow.js';
import WorkflowIcon from '../components/workflow-icon.vue';
import WorkflowPending from '../components/workflow-pending.vue';

const store = useAiStudioStore();
const router = useRouter();
const statuses = { all: '全部', published: '已发布', draft: '未发布', changed: '有新草稿' };
const titles = { blank: '新建工作流', example: '新建工作流', copy: '复制工作流', import: '导入 JSON' };
const templates = { blank: '空白工作流', example: '订单审批示例' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false });
const items = ref([]);
const loading = ref(false);
const denied = ref(false);
const error = ref('');
const busy = ref(false);
const pending = ref(null);
const file = ref(null);
const filters = computed(() => store.workflowFilters);
const pageSize = 10;
const result = computed(() => workflowList(items.value, filters.value, pageSize));
const dialog = ref(false);
const source = ref('blank');
const name = ref('');
const graph = ref(null);
let active = true;
onBeforeUnmount(() => { active = false; });

function clearFilters() {
  store.workflowFilters = { query: '', page: 1, status: 'all' };
}
async function load() {
  const auth = store.auth;
  loading.value = true;
  error.value = '';
  try {
    const data = await aiApi.workflow('', undefined, auth);
    if (auth !== store.auth) return;
    items.value = data;
    denied.value = false;
  } catch (err) {
    if (auth !== store.auth) return;
    error.value = err.message;
    denied.value = err.status === 403;
  } finally {
    if (auth === store.auth) loading.value = false;
  }
}
function refresh() {
  pending.value.refresh();
  load();
}
watch(() => store.auth, () => {
  dialog.value = false;
  graph.value = null;
  items.value = [];
  load();
}, { immediate: true });

function prepare(type, definition = example(type === 'blank')) {
  source.value = type;
  graph.value = definition;
  name.value = type === 'copy' ? definition.name.slice(0, 75) + ' - 副本' : definition.name;
  dialog.value = true;
}
function chooseTemplate(key) {
  const next = example(key === 'blank');
  if (name.value === graph.value.name) name.value = next.name;
  source.value = key;
  graph.value = next;
}
async function perform(task) {
  if (busy.value) return;
  busy.value = true;
  const auth = store.auth;
  const api = async (route, body) => {
    if (!active || auth !== store.auth) throw new Error('已切换页面或身份');
    const data = await aiApi.workflow(route, body, auth);
    if (!active || auth !== store.auth) throw new Error('已切换页面或身份');
    return data;
  };
  try {
    await task(api);
  } catch (err) {
    if (active && auth === store.auth) ElMessage.error(err.message);
  } finally {
    busy.value = false;
  }
}
function handle(command, item) {
  perform(async api => {
    const { draft } = await api('/' + item.id);
    if (command === 'copy') prepare('copy', draft);
    else downloadWorkflow(draft);
  });
}
function importFile(event) {
  const selected = event.target.files[0];
  event.target.value = '';
  if (!selected) return;
  perform(async api => {
    if (selected.size > 1024 * 1024) throw new Error('请选择 1 MB 以内的 JSON 文件');
    const definition = JSON.parse(await selected.text());
    await api('/import', { definition });
    prepare('import', definition);
  });
}
function create() {
  if (!name.value.trim()) return;
  perform(async api => {
    const uid = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const definition = { ...graph.value, name: name.value.trim() };
    const doc = await api('/wf-' + uid + '/draft', { revision: 0, definition });
    dialog.value = false;
    clearFilters();
    await router.push(workflowEditor(doc.id));
  });
}
</script>

<style scoped lang="less">
.workflows {
  --line: #282f3e;
  --muted: #94a1b7;
  max-width: 1440px;
  margin: 0 auto;
  padding: 10px 6px;
  font-size: 13px;
}
.bar, .actions, .filters, .states, .search, .starters, .identity, .links, footer {
  display: flex; align-items: center; gap: 10px;
}
.bar, .filters, footer { justify-content: space-between; }
.bar { margin-bottom: 20px; flex-wrap: wrap; }
h2 { margin: 0; font-size: 21px; font-weight: 600; }
button:not(.el-button) { border: none; background: none; color: inherit; cursor: pointer; font: inherit; }
.actions :deep(.el-button), .starters .el-button { margin: 0; font-size: 13px; height: 34px; }
svg { width: 16px; height: 16px; stroke: currentColor; stroke-width: 1.8; fill: none; stroke-linecap: round; stroke-linejoin: round; }
.actions svg { margin-right: 6px; }
.panel { background: #151a25; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
.filters { padding: 0 20px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.states { gap: 22px; }
.states button { color: #a5b0c5; height: 62px; padding: 0; white-space: nowrap; }
.states span { display: inline-block; margin-left: 5px; font-size: 11px; line-height: 18px; border-radius: 5px; background: #232b3a; padding: 0 6px; }
.states [aria-pressed=true] { box-shadow: inset 0 -2px #50a6ff; color: #6cb3ff; }
.states [aria-pressed=true] span { background: #1c3855; }
.search { width: min(290px, 100%); gap: 8px; }
.search :deep(.el-input__wrapper) { background: #101520; box-shadow: 0 0 0 1px #303a4c inset; font-size: 13px; }
.search :deep(.el-input__wrapper.is-focus) { box-shadow: 0 0 0 1px #409eff inset; }
.search .el-button { width: 32px; padding: 0; }
.message { padding: clamp(48px, 11vh, 135px) 18px; text-align: center; color: var(--muted); }
h3 { font-size: 17px; font-weight: 600; color: #e5eaf3; margin: 16px 0 10px; }
p { margin: 8px 0 22px; line-height: 1.7; color: var(--muted); }
.starters { justify-content: center; flex-wrap: wrap; }
.diagram { position: relative; margin: 0 auto; width: 260px; height: 116px; }
.diagram::before {
  content: ''; position: absolute; inset: -26px -56px; background: radial-gradient(#344660 1px, transparent 1px) center / 13px 13px;
  mask-image: radial-gradient(ellipse, black 12%, transparent 72%);
}
.diagram > svg { position: absolute; inset: 0; width: 100%; height: 100%; color: #496182; stroke-width: 1.5; }
.diagram .wf-icon {
  position: absolute; width: 38px; height: 38px; left: 20px; top: 38px; background: #192536;
  border: 1px solid color-mix(in srgb, currentColor 42%, #192536); border-radius: 11px;
}
.diagram .wf-icon:nth-of-type(2) { left: 104px; top: 32px; width: 50px; height: 50px; background: #262443; box-shadow: 0 0 28px #766aff29; }
.diagram .wf-icon:nth-of-type(2) :deep(svg) { width: 26px; height: 26px; }
.diagram .wf-icon:nth-of-type(3) { left: 200px; top: 8px; }
.diagram .wf-icon:nth-of-type(4) { left: 200px; top: 68px; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; text-align: left; }
th, td { padding: 16px 10px; border-bottom: 1px solid var(--line); }
th { padding-block: 12px; color: var(--muted); background: #191f2b; font-size: 12px; font-weight: 500; }
th:nth-child(2) { width: 8%; }
th:nth-child(3) { width: 15%; }
th:nth-child(4) { width: 18%; }
th:last-child { width: 120px; }
th:first-child, td:first-child { padding-left: 20px; }
th:last-child, td:last-child { text-align: right; padding-right: 20px; }
tbody tr:hover { background: #192232; }
.identity { gap: 12px; }
.identity .wf-icon { width: 36px; height: 36px; border-radius: 9px; }
.identity div { min-width: 0; }
.identity a, code { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.identity a { font-size: 14px; color: #e6eefa; font-weight: 500; }
code { color: var(--muted); font: 11px/1.4 ui-monospace, monospace; margin-top: 5px; }
.nodes span { display: none; }
.status span { color: #b2bdd0; font-size: 12px; white-space: nowrap; }
.status span::before { content: ''; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: currentColor; margin: 0 7px 2px 0; }
.status .live { color: #59d3ad; }
.status small { display: block; margin: 3px 0 0 13px; color: #efb566; }
.date { color: #a8b5cb; font-size: 12px; }
.links { gap: 15px; justify-content: flex-end; }
.more { padding: 7px 2px; letter-spacing: 1px; color: #b2bdd0; }
a { text-decoration: none; color: #72b6ff; }
a:hover, .more:hover, .states button:hover { color: #a6d4ff; }
footer { padding: 14px 20px; color: var(--muted); font-size: 12px; }
form label { display: block; margin-bottom: 9px; }
.options { margin-top: 18px; display: grid; gap: 10px; }
.options button {
  display: flex; gap: 13px; align-items: center; text-align: left; color: #d9e1ef; padding: 14px;
  border-radius: 8px; border: 1px solid #363d4e;
}
.options button[aria-pressed=true] { background: #1c2b41; border-color: #469cff; }
.options small { display: block; color: #a0adc0; margin-top: 4px; }
@media (max-width: 780px) {
  .filters { padding: 14px 14px 0; flex-direction: column-reverse; align-items: stretch; gap: 2px; }
  .states { gap: 14px; justify-content: space-between; overflow: auto; }
  .states button { height: 46px; }
  .search { width: 100%; }
  .bar { margin-bottom: 14px; }
}
@media (max-width: 680px) {
  h2 { font-size: 18px; }
  .actions { gap: 6px; flex-wrap: wrap; }
  .actions :deep(.el-button) { padding: 7px; font-size: 12px; }
  .states { gap: 9px; font-size: 12px; }
  .states span { padding: 0 4px; margin-left: 3px; }
  table, tbody, td { display: block; }
  thead { display: none; }
  tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: center; border-bottom: 1px solid var(--line); padding: 14px; }
  td, td:first-child, td:last-child { padding: 0; border: none; min-width: 0; }
  .nodes { color: var(--muted); text-align: right; font-size: 12px; }
  .nodes span { display: inline; }
  .status small { display: inline-block; margin: 0 0 0 6px; }
  .date { grid-column: 1; }
  td:last-child { grid-area: 2 / 2 / 4 / 3; }
  footer { flex-wrap: wrap; padding: 12px; }
}
</style>
