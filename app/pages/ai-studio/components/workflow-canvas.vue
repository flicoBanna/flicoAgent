<template>
  <div class="editor">
    <aside class="palette">
      <strong>节点库</strong>
      <template v-for="(group, title) in groups" :key="title">
        <small>{{ title }}</small>
        <button v-for="kind in group" :key="kind" draggable="true"
          :title="palette[kind][0]" :aria-label="palette[kind][0]"
          :disabled="kind === 'start' && nodes.some(n => n.data.type === 'start')"
          @dragstart="drag($event, kind)" @click="add(kind)">
          <workflow-icon :kind="kind" />{{ palette[kind][0] }}
        </button>
      </template>
    </aside>
    <div ref="canvas" class="canvas" @dragover.prevent @drop.prevent="drop">
      <VueFlow v-model:nodes="nodes" v-model:edges="edges" fit-view :fit-view-options="fitOptions"
        :min-zoom="0.18" :max-zoom="2" force-color-mode="dark" :delete-key-code="['Backspace', 'Delete']"
        @connect="connect" @node-click="select($event.node.id)" @edge-click="edgeId = $event.edge.id"
        @pane-click="edgeId = ''">
        <Background :gap="20" :size="1.3" color="#394559" />
        <Controls :show-interactive="false" :fit-view-options="fitOptions" />
        <template #node-workflow="{ id, data }">
          <div class="block" :class="{ active: selected === id, done: visited.has(id), paused: run?.pause?.nodeId === id, failed: failed === id }">
            <Handle v-if="data.type !== 'start'" type="target" position="top" />
            <workflow-icon :kind="data.type" />
            <div class="text">
              <b>{{ data.label || palette[data.type][0] }}</b>
              <span>{{ caption(data, id) }}</span>
            </div>
            <i v-if="data.breakpoint" title="已设断点" />
            <span v-if="visited.has(id)" class="tick">{{ failed === id ? '!' : '✓' }}</span>
            <template v-if="['condition', 'loop'].includes(data.type)">
              <template v-for="(port, i) in data.type === 'condition' ? ['true', 'false'] : ['body', 'done']" :key="port">
                <Handle :id="port" type="source" position="bottom" :class="i ? 'right' : 'left'" />
                <small class="port" :class="i ? 'right' : 'left'">{{ ports[port] }}</small>
              </template>
            </template>
            <Handle v-else-if="data.type !== 'end'" type="source" position="bottom" />
          </div>
        </template>
      </VueFlow>
      <button v-if="edgeId && edges.some(e => e.id === edgeId)" class="remove" @click="removeEdge">删除所选连线</button>
      <small class="hint">拖入节点 · 连接端口 · 选中后按 Delete 删除</small>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { VueFlow, Background, Controls, Handle, setupVueFlow } from '@xyflow/vue';
import '@xyflow/vue/style.css';
import WorkflowIcon from './workflow-icon.vue';
import { palette, ports, toEdge, newNode, operators } from '../utils/workflow.js';

const nodes = defineModel('nodes', { type: Array, required: true });
const edges = defineModel('edges', { type: Array, required: true });
const props = defineProps({ selected: String, run: Object });
const emit = defineEmits(['select']);
const groups = { 能力: ['agent', 'model', 'tool', 'knowledge', 'approval'], 逻辑: ['map', 'condition', 'loop', 'parallel'], 流程: ['start', 'end'] };
const canvas = ref(null);
const edgeId = ref('');
const { screenToFlowPosition } = setupVueFlow();
const fitOptions = { padding: { top: 25, bottom: 48, left: 20, right: 20 }, maxZoom: 1.24 };
const visited = computed(() => new Set(props.run?.steps.map(s => s.nodeId)));
const failed = computed(() => props.run?.steps.find(s => s.error)?.nodeId);

function caption(data, id) {
  if (data.type === 'condition') return operators[data.operator] + ' ' + (data.operator === 'truthy' ? '' : data.comparison);
  if (data.type === 'loop') return data.iterations + ' 次';
  if (data.type === 'parallel') return '汇合至 ' + (data.join || '待选择');
  if (data.type === 'model') return data.resource || '默认模型';
  if (data.type === 'agent' || data.type === 'tool') return data.resource || '待选择';
  return palette[data.type][0] + ' · ' + (data.output || id);
}

function select(id) {
  edgeId.value = '';
  emit('select', id);
}
function drag(event, kind) {
  event.dataTransfer.setData('application/x-studio-node', kind);
  event.dataTransfer.effectAllowed = 'copy';
}
function drop(event) {
  const kind = event.dataTransfer.getData('application/x-studio-node');
  if (Object.hasOwn(palette, kind)) add(kind, { x: event.clientX, y: event.clientY });
}
function add(kind, point) {
  const rect = canvas.value.getBoundingClientRect();
  const pos = screenToFlowPosition(point || { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  const position = { x: Math.round(pos.x - 101), y: Math.round(pos.y - 32) };
  while (nodes.value.some(n => Math.abs(n.position.x - position.x) < 30 && Math.abs(n.position.y - position.y) < 30)) {
    position.x += 34;
    position.y += 34;
  }
  const node = newNode(kind, nodes.value, position);
  nodes.value = [...nodes.value, node];
  select(node.id);
}
function connect({ source, target, sourceHandle }) {
  if (source === target) return;
  const edge = toEdge({ source, target, port: sourceHandle });
  if (edges.value.some(e => e.id === edge.id)) return;
  const multiple = nodes.value.find(n => n.id === source)?.data.type === 'parallel';
  edges.value = [...edges.value.filter(e => multiple || e.source !== source || e.sourceHandle !== edge.sourceHandle), edge];
}
function removeEdge() {
  edges.value = edges.value.filter(e => e.id !== edgeId.value);
  edgeId.value = '';
}
</script>

<style scoped lang="less">
.editor { display: flex; min-width: 0; flex: 1; min-height: 0; }
.palette { width: 134px; padding: 18px 10px; overflow: auto; border-right: 1px solid #293043; }
.palette strong, .palette small { display: block; padding-left: 9px; }
.palette small { margin: 20px 0 6px; color: #8997ac; font-size: 11px; }
.palette button { display: flex; width: 100%; align-items: center; gap: 10px; padding: 7px 9px; font-size: 13px; color: #d6dfed; border-radius: 7px; border: 0; background: none; cursor: grab; }
.palette button:hover { background: #232e42; }
.palette button:disabled { cursor: default; opacity: .5; }
.canvas { flex: 1; min-width: 0; position: relative; }
.canvas :deep(.vue-flow) { background: #0e131e !important; --xy-controls-button-background-color: #1b2537; --xy-controls-button-color: #b6c6de; --xy-controls-button-border-color: #303c52; }
.block { width: 202px; height: 64px; box-sizing: border-box; background: #1a2333; border: 1px solid #3b4962; border-radius: 11px; display: flex; align-items: center; padding: 0 13px; gap: 11px; box-shadow: 0 4px 9px #05091455; color: #e8edf6; }
.block.active { border-color: #549dff; box-shadow: 0 0 0 3px #428eff29; }
.block.done { border-color: #41c8aa; }
.block.paused { border-color: #efb25e; box-shadow: 0 0 0 4px #ffa63030; }
.block.failed { border-color: #ff707b; }
.block .wf-icon { width: 32px; height: 32px; border-radius: 9px; }
.text { flex: 1; min-width: 0; }
.text b, .text span { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.text b { font-size: 13px; font-weight: 600; }
.text span { font-size: 11px; margin-top: 4px; color: #93a4bd; }
.block i { width: 8px; height: 8px; border-radius: 50%; background: #ff6e79; }
.tick { color: #53dbb8; }
.failed .tick { color: #ff707b; }
.block :deep(.vue-flow__handle) { width: 9px; height: 9px; background: #192435; border: 2px solid #97b4d6; }
.block :deep(.vue-flow__handle:hover) { background: #549dff; }
.block .left { left: 25%; color: #65d9be; border-color: currentColor; }
.block .right { left: 75%; color: #efb25e; border-color: currentColor; }
.port { position: absolute; top: calc(100% + 10px); transform: translateX(-50%); background: #101723; padding: 2px 5px; border-radius: 5px; font-size: 11px; pointer-events: none; white-space: nowrap; }
.hint { position: absolute; right: 15px; bottom: 23px; color: #8291a9; font-size: 11px; pointer-events: none; }
.remove { position: absolute; left: 12px; top: 12px; background: #36212e; border: 1px solid #934751; border-radius: 6px; color: #ff9898; padding: 6px 10px; cursor: pointer; }
@media(max-width: 1260px) {
  .palette { width: 112px; padding: 15px 4px; }
  .palette button { padding: 6px; gap: 6px; }
}
@media (max-width: 560px) {
  .palette { width: 42px; }
  .palette strong, .palette small, .hint { display: none; }
  .palette button { font-size: 0; padding: 5px 8px; }
}
</style>
