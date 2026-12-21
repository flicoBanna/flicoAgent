<template>
  <div v-if="!doc" class="workflow-load">
    <p role="status">{{ error || '正在加载工作流…' }}</p>
    <el-button @click="router.push({ name: 'ai-studio-workflows' })">返回列表</el-button>
    <el-button v-if="error" :disabled="busy" @click="perform(initialize)">重试</el-button>
  </div>
  <div v-else class="workflow-workspace">
    <header class="toolbar">
      <router-link :to="{ name: 'ai-studio-workflows' }" class="back">← 返回列表</router-link>
      <input v-model="name" aria-label="工作流名称" class="name" maxlength="80" placeholder="工作流名称" />
      <span class="state">{{ dirty ? '未保存' : doc.revision ? '已保存' : '草稿' }}</span>
      <div class="actions">
        <workflow-pending ref="pending" :disabled="busy" :workflow-id="doc.id" @view="openRun" />
        <el-button text :disabled="busy" @click="exportDraft">导出 JSON</el-button>
        <el-button text :disabled="busy" @click="versionsOpen = true">版本{{ doc.published ? ' v' + doc.published : '' }}</el-button>
        <el-button :disabled="busy" @click="validate">校验</el-button>
        <el-button :disabled="busy" @click="save">保存草稿</el-button>
        <el-button type="primary" plain :disabled="busy" @click="publish">发布</el-button>
        <el-button type="primary" :disabled="busy" @click="debug('debug')">▷ 试运行</el-button>
      </div>
    </header>
    <div v-if="error" class="warning" role="alert">{{ error }}<button @click="error = ''">关闭</button></div>
    <div class="body">
      <workflow-canvas :key="epoch" v-model:nodes="nodes" v-model:edges="edges" :selected="selected"
        :run="run?.workflowId === doc.id ? run : null" @select="selectNode" />
      <aside class="inspector">
        <div class="tabs">
          <button :class="{ current: tab === 'config' }" @click="tab = 'config'">节点配置</button>
          <button :class="{ current: tab === 'debug' }" @click="tab = 'debug'">运行调试</button>
        </div>
        <div class="scroll" :key="tab === 'config' ? selected : tab">
          <workflow-inspector v-if="tab === 'config'" :node="node" :nodes="nodes" :edges="edges" @debug="debug('single')" @remove="remove" />
          <workflow-debug v-else v-model:mode="mode" v-model:input="input" v-model:vars="vars"
            :node="node" :version="doc.published" :busy="busy" :run="run" @execute="execute" @resume="resume" @select="selected = $event" />
        </div>
      </aside>
    </div>
    <el-dialog v-model="versionsOpen" title="发布记录" width="min(520px, 94vw)">
      <p>工作流 ID　{{ doc.id }}</p>
      <p>回滚仅切换生效版本，保留当前草稿和历史版本。</p>
      <el-empty v-if="!doc.versions.length" description="还没有发布过此工作流" />
      <div v-for="v in [...doc.versions].reverse()" :key="v.version" class="version">
        <span>v{{ v.version }} · {{ v.definition.name }}<br /><small>{{ new Date(v.createdAt).toLocaleString() }}</small></span>
        <div>
          <el-button size="small" :disabled="busy" @click="restore(v)">载入草稿</el-button>
          <el-button size="small" :disabled="busy || doc.published === v.version" @click="rollback(v)">
            {{ doc.published === v.version ? '生效中' : '回滚' }}
          </el-button>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import { definitionOf, downloadWorkflow, format, initialWorkflowInput, toNode, toEdge } from '../utils/workflow.js';
import WorkflowCanvas from '../components/workflow-canvas.vue';
import WorkflowInspector from '../components/workflow-inspector.vue';
import WorkflowDebug from '../components/workflow-debug.vue';
import WorkflowPending from '../components/workflow-pending.vue';

const store = useAiStudioStore();
const router = useRouter();
const route = useRoute();
const workflowId = route.params.id;
const runId = route.query.run;
const nodes = ref([]);
const edges = ref([]);
const selected = ref('');
const node = computed(() => nodes.value.find(n => n.id === selected.value));
const epoch = ref(0);
const doc = ref(null);
const name = ref('');
const tab = ref('config');
const mode = ref('debug');
const input = ref('');
const vars = ref('{}');
const run = ref(null);
const pending = ref(null);
const versionsOpen = ref(false);
const busy = ref(false);
const error = ref('');
const baseline = ref('');
const fingerprint = computed(() => JSON.stringify([name.value,
  nodes.value.map(n => [n.id, n.position.x, n.position.y, n.data]),
  edges.value.map(e => [e.source, e.target, e.sourceHandle]),
]));
const dirty = computed(() => !!doc.value && baseline.value !== fingerprint.value);
const definition = () => definitionOf(name.value, nodes.value, edges.value);
let session = store.auth;
async function api(route, body) {
  const auth = session;
  if (auth !== store.auth) throw new Error('鉴权已切换，请重试');
  const response = await aiApi.workflow(route, body, auth);
  if (auth !== store.auth) throw new Error('鉴权已切换，请重试');
  return response;
}
const action = (path, body) => api('/' + doc.value.id + '/' + path, body);

function load(record, graph = record.draft) {
  const copy = JSON.parse(JSON.stringify(graph));
  const nextNodes = copy.nodes.map(toNode);
  const nextEdges = copy.edges.map(toEdge);
  doc.value = record;
  name.value = copy.name;
  nodes.value = nextNodes;
  edges.value = nextEdges;
  selected.value = nextNodes.find(n => n.data.type !== 'start')?.id || nextNodes[0]?.id || '';
  run.value = null;
  tab.value = 'config';
  mode.value = 'debug';
  input.value = format(initialWorkflowInput(copy));
  vars.value = '{}';
  epoch.value += 1;
  baseline.value = fingerprint.value;
}
async function perform(task) {
  if (busy.value) return;
  session = store.auth;
  busy.value = true;
  error.value = '';
  try {
    await task();
  } catch (err) {
    if (err !== 'cancel' && err !== 'close') {
      error.value = err.message || '操作失败';
      ElMessage.error(error.value);
    }
  } finally {
    busy.value = false;
    if (session !== store.auth) perform(initialize);
  }
}
async function confirmLeave() {
  if (dirty.value) await ElMessageBox.confirm('未保存的修改将丢失，确定继续吗？', '切换工作流');
}
const guard = () => confirmLeave().then(() => true, () => false);
onBeforeRouteLeave(guard);
onBeforeRouteUpdate(guard);

async function fetchRun(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z][\w-]{0,63}$/.test(id)) throw new Error('运行 ID 无效');
  const record = await api('/runs/' + id);
  if (record.workflowId !== workflowId) throw new Error('运行记录与工作流不匹配');
  return record;
}
async function initialize() {
  if (!/^[a-zA-Z][\w-]{0,63}$/.test(workflowId) || workflowId.toLowerCase() === 'paused') throw new Error('工作流 ID 无效');
  const record = runId ? await fetchRun(runId) : null;
  const saved = await api('/' + workflowId).catch(err => {
    // A debug run can be paused before the first save.
    if (err.status === 404 && record) return { id: workflowId, revision: 0, versions: [], draft: record.definition };
    throw err;
  });
  load(saved);
  if (record) showRun(record);
  else if (route.query.mode === 'debug' || route.query.mode === 'run') {
    debug(route.query.mode === 'run' && saved.published ? 'run' : 'debug');
  }
}
onMounted(() => perform(initialize));
watch(() => store.auth, () => {
  versionsOpen.value = false;
  doc.value = null;
  run.value = null;
  nodes.value = [];
  edges.value = [];
  perform(initialize);
});

function selectNode(id) {
  selected.value = id;
  tab.value = 'config';
}
function remove() {
  const id = selected.value;
  nodes.value = nodes.value.filter(n => n.id !== id);
  edges.value = edges.value.filter(e => e.source !== id && e.target !== id);
  selected.value = '';
}
function exportDraft() {
  perform(() => downloadWorkflow(definition()));
}
async function saveDraft() {
  const snapshot = fingerprint.value;
  doc.value = await action('draft', { definition: definition(), revision: doc.value.revision });
  baseline.value = snapshot;
}
function save() {
  perform(async () => {
    await saveDraft();
    ElMessage.success('已保存草稿');
  });
}
function validate() {
  perform(async () => {
    await action('validate', { definition: definition() });
    ElMessage.success('工作流校验通过');
  });
}
function publish() {
  perform(async () => {
    await ElMessageBox.confirm('保存并发布当前草稿？新运行将使用此版本。', name.value);
    const graph = definition();
    await action('validate', { definition: graph });
    if (format(graph) !== format(definition())) throw new Error('校验期间草稿已变更，请重新发布');
    await saveDraft();
    doc.value = await action('publish', { revision: doc.value.revision });
    ElMessage.success('已发布 v' + doc.value.published);
  });
}
function restore(v) {
  perform(async () => {
    await confirmLeave();
    const original = baseline.value;
    load(doc.value, v.definition);
    baseline.value = original;
    versionsOpen.value = false;
  });
}
function rollback(v) {
  perform(async () => {
    await ElMessageBox.confirm('切换到 v' + v.version + '？已开始的运行不受影响。', '回滚版本');
    doc.value = await action('rollback', { revision: doc.value.revision, version: v.version });
    ElMessage.success('已切换生效版本');
  });
}
function debug(next) {
  tab.value = 'debug';
  mode.value = next;
  if (next === 'single') vars.value = format(run.value?.vars || {});
}
function display(result) {
  run.value = result;
  tab.value = 'debug';
  if (result.pause) selected.value = result.pause.nodeId;
}
function execute() {
  perform(async () => {
    const body = { input: JSON.parse(input.value) };
    if (mode.value !== 'run') body.definition = definition();
    if (mode.value === 'single') Object.assign(body, { single: node.value.id, vars: JSON.parse(vars.value) });
    run.value = null;
    display(await action(mode.value === 'run' ? 'run' : 'debug', body));
    pending.value?.refresh();
  });
}
function resume(approved) {
  perform(async () => {
    const { id, pause } = run.value;
    display(await api('/runs/' + id + '/resume', { pauseId: pause.id, approved }));
    pending.value?.refresh();
  });
}
function showRun(record) {
  input.value = format(record.input);
  mode.value = record.debug ? 'debug' : 'run';
  display(record);
}
function openRun(id) {
  perform(async () => showRun(await fetchRun(id)));
}
</script>

<style lang="less">
.workflow-load { text-align: center; padding: 60px 12px; color: #aebad0; }
.workflow-workspace {
  --stroke: #293043;
  height: 100%; min-height: 610px; min-width: 0; box-sizing: border-box; display: flex; flex-direction: column;
  border: 1px solid var(--stroke); border-radius: 12px; overflow: hidden; font-size: 13px; background: #151b27;
  .toolbar, .actions, .heading, .line, .version, .tabs, .body { display: flex; align-items: center; }
  .toolbar { flex-wrap: wrap; gap: 8px; padding: 13px; border-bottom: 1px solid var(--stroke); }
  .toolbar .back { font-size: 13px; text-decoration: none; padding: 5px 12px 5px 0; border-right: 1px solid var(--stroke); }
  .toolbar .back:hover { color: #a9d3ff; }
  .actions { gap: 6px; margin-left: auto; }
  .actions .el-button { margin: 0; padding: 8px 12px; font-size: 13px; }
  .name { flex: 1; width: 125px; min-width: 100px; max-width: 280px; border-radius: 5px; background: transparent; color: #eef4ff; font-weight: 600; font-size: 15px; border: 1px solid transparent; padding: 7px; }
  .name:hover { border-color: #43516a; }
  .state, small { color: #93a4bd; font-size: 12px; }
  .body { flex: 1; align-items: stretch; min-height: 0; }
  .inspector { width: clamp(256px, 22vw, 330px); display: flex; flex-direction: column; border-left: 1px solid var(--stroke); }
  .tabs { border-bottom: 1px solid var(--stroke); padding: 0 16px; gap: 22px; }
  .tabs button { padding: 16px 0; background: transparent; border: none; color: #95a3ba; cursor: pointer; font-size: 13px; }
  .tabs .current { color: #65afff; box-shadow: inset 0 -2px #4999f8; }
  .scroll { overflow-y: auto; padding: 16px; }
  .heading { gap: 9px; font-size: 14px; }
  code { margin-left: auto; color: #95a3ba; font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
  label { display: flex; flex-direction: column; margin-top: 17px; gap: 8px; color: #bcc8db; font-size: 12px; }
  label:first-child { margin-top: 0; }
  .el-input__wrapper, .el-select__wrapper, .el-textarea__inner { background: #0f1521; box-shadow: 0 0 0 1px #303c50 inset; font-size: 13px; }
  .el-textarea__inner, pre { font: 12px/1.6 ui-monospace, monospace; color: #bedafe; padding: 10px; }
  pre { background: #0e141f; overflow: auto; border-radius: 6px; max-height: 230px; white-space: pre-wrap; overflow-wrap: anywhere; }
  details { margin-top: 9px; }
  summary, a { cursor: pointer; color: #7ebaff; font-size: 12px; overflow-wrap: anywhere; }
  p { margin: 9px 0; color: #919fb6; line-height: 1.65; font-size: 12px; overflow-wrap: anywhere; }
  .variables { display: flex; gap: 5px; flex-wrap: wrap; }
  .variables button { background: #21324b; border: none; border-radius: 4px; color: #8bbfff; cursor: pointer; font: 11px monospace; padding: 4px 6px; overflow-wrap: anywhere; }
  .line, .version { gap: 10px; justify-content: space-between; margin-top: 14px; border-top: 1px solid var(--stroke); padding-top: 14px; overflow-wrap: anywhere; }
  .version > div { flex-shrink: 0; }
  .pause, .warning { background: #342c21; color: #efbd6c; padding: 12px; }
  .pause { margin-top: 12px; border-radius: 6px; }
  .warning button { float: right; background: transparent; border: 0; color: inherit; cursor: pointer; }
  .error { color: #f48585; }
}
@media (max-width: 1180px) {
  .workflow-workspace .actions .el-button { padding: 7px; }
}
@media (max-width: 920px) {
  .workflow-workspace {
    min-height: 760px;
    .body { display: grid; grid-template-rows: minmax(400px, 1fr) minmax(240px, 36%); grid-template-columns: minmax(0, 1fr); }
    .inspector { width: 100%; min-height: 0; border: 0; border-top: 1px solid var(--stroke); }
    .tabs button { padding: 10px 0; }
    .scroll { padding: 12px; }
    .actions { flex-wrap: wrap; gap: 4px; }
    .toolbar { padding: 8px; }
  }
}
@media (max-width: 700px) {
  .workflow-workspace .actions { justify-content: space-between; width: 100%; }
  .workflow-workspace .actions .el-button { font-size: 12px; padding: 6px; }
}
</style>
