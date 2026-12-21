<template>
  <el-button text :disabled="disabled || busy" @click="show">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" />
    </svg>
    待处理<span v-if="items.length" class="count">{{ items.length }}</span>
  </el-button>
  <el-dialog v-model="open" title="待处理运行" width="min(510px, 94vw)" append-to-body>
    <el-empty v-if="!items.length" description="暂无暂停的运行" />
    <section v-for="item in items" :key="item.id" class="pending-item">
      <div class="run">
        <span>{{ item.name }} · {{ item.node.label || item.node.id }}<br /><small>{{ new Date(item.createdAt).toLocaleString() }}</small></span>
        <el-button v-if="item.mine" :disabled="busy" @click="view(item)">查看运行</el-button>
        <div v-else>
          <el-button :disabled="busy" type="success" @click="decide(item, true)">通过</el-button>
          <el-button :disabled="busy" type="danger" @click="decide(item, false)">拒绝</el-button>
        </div>
      </div>
      <pre v-if="!item.mine">{{ item.node.resource || '人工审批' }} · {{ format(item.pause.input) }}</pre>
    </section>
  </el-dialog>
</template>

<script setup>
import { ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import { format, workflowEditor } from '../utils/workflow.js';

const props = defineProps({ disabled: Boolean, workflowId: String });
const emit = defineEmits(['view']);
const store = useAiStudioStore();
const router = useRouter();
const items = ref([]);
const open = ref(false);
const busy = ref(false);
let request = 0;

async function refresh(showDialog = false) {
  const current = ++request;
  try {
    const waiting = await aiApi.workflow('/paused', undefined, store.auth);
    if (current !== request) return;
    items.value = waiting;
    if (showDialog) open.value = true;
  } catch (err) {
    if (current === request && (showDialog || open.value)) ElMessage.error(err.message);
  }
}
watch(() => store.auth, () => {
  open.value = false;
  items.value = [];
  refresh();
}, { immediate: true });
defineExpose({ refresh });

function show() {
  refresh(true);
}
function view(item) {
  open.value = false;
  if (item.workflowId === props.workflowId) emit('view', item.id);
  else router.push(workflowEditor(item.workflowId, { run: item.id }));
}
async function decide(item, approved) {
  busy.value = true;
  try {
    await aiApi.workflow('/runs/' + item.id + '/resume', { pauseId: item.pause.id, approved }, store.auth);
    ElMessage.success(approved ? '已通过审批' : '已拒绝审批');
  } catch (err) {
    ElMessage.error(err.message);
  } finally {
    await refresh();
    busy.value = false;
  }
}
</script>

<style scoped>
svg { margin-right: 6px; }
.count { margin-left: 6px; color: #f7b55e; }
.pending-item { border-top: 1px solid #303744; padding-top: 14px; margin-top: 14px; }
.run { display: flex; align-items: center; gap: 10px; justify-content: space-between; overflow-wrap: anywhere; }
.run > div { flex-shrink: 0; }
small { color: #93a4bd; }
pre { font-size: 12px; background: #0e141f; padding: 10px; overflow: auto; border-radius: 6px; max-height: 230px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
