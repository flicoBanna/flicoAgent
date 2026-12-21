<template>
  <section>
    <label>运行方式
      <el-select v-model="mode">
        <el-option label="调试当前草稿" value="debug" />
        <el-option :label="'单节点 · ' + (node?.data.label || node?.id || '请选择')" value="single" :disabled="!node" />
        <el-option :label="'运行发布版' + (version ? ' v' + version : '')" value="run" :disabled="!version" />
      </el-select>
    </label>
    <label>工作流输入 · JSON
      <el-input v-model="input" type="textarea" :autosize="{ minRows: 3, maxRows: 8 }" spellcheck="false" />
    </label>
    <label v-if="mode === 'single'">模拟上游变量 vars · JSON
      <el-input v-model="vars" type="textarea" :rows="3" />
    </label>
    <p>调试会真实调用模型和工具。仅草稿调试会在断点暂停。</p>
    <el-button style="width:100%" type="primary" :loading="busy" :disabled="mode === 'single' && !node"
      @click="$emit('execute')">{{ mode === 'run' ? '运行发布版' : '开始调试' }}</el-button>
    <template v-if="run">
      <div class="line">
        <b>{{ run.definition.name }} · {{ run.version ? 'v' + run.version : '调试' }}</b>
        <el-tag :type="colors[run.status]">{{ status[run.status] }}</el-tag>
      </div>
      <p v-if="run.error" class="error">{{ run.error }}</p>
      <div v-if="run.pause" class="pause">
        <strong>{{ reasons[run.pause.kind] }} · {{ title(run.pause.nodeId) }}</strong>
        <p v-if="pausedTool">工具 {{ pausedTool.resource }}</p>
        <pre>{{ format(run.pause.input) }}</pre>
        <template v-if="run.pause.kind === 'agent'">
          <router-link to="/view/ai-studio/runs">前往运行追踪与审批</router-link>
          <p>{{ run.pause.childRunId }}</p>
        </template>
        <template v-if="run.pause.kind === 'approval'">
          <el-button type="success" size="small" :disabled="busy" @click="$emit('resume', true)">通过</el-button>
          <el-button type="danger" size="small" :disabled="busy" @click="$emit('resume', false)">拒绝</el-button>
        </template>
        <el-button v-else size="small" type="primary" :disabled="busy" @click="$emit('resume')">继续执行</el-button>
      </div>
      <pre v-if="run.status === 'succeeded'">{{ format(run.output) }}</pre>
      <h4>执行步骤 · {{ run.steps.length }}</h4>
      <details v-for="(step, i) in run.steps" :key="i">
        <summary @click="$emit('select', step.nodeId)">{{ i + 1 }}. {{ title(step.nodeId) }} · {{ step.durationMs }} ms</summary>
        <pre>{{ format(step) }}</pre>
      </details>
      <p>运行 ID {{ run.id }}</p>
    </template>
  </section>
</template>
<script setup>
import { computed } from 'vue';
import { format } from '../utils/workflow.js';
const mode = defineModel('mode', { type: String });
const input = defineModel('input', { type: String });
const vars = defineModel('vars', { type: String });
const props = defineProps({ run: Object, node: Object, version: Number, busy: Boolean });
defineEmits(['resume', 'execute', 'select']);
const status = { failed: '失败', succeeded: '已完成', paused: '已暂停', rejected: '已拒绝', running: '执行中' };
const colors = { failed: 'danger', succeeded: 'success', paused: 'warning', rejected: 'danger' };
const reasons = { approval: '等待审批', breakpoint: '断点暂停', agent: '等待 Agent 完成', approved: '审批通过' };
const pausedTool = computed(() => props.run?.definition.nodes.find(n => n.id === props.run.pause?.nodeId && n.type === 'tool'));
function title(id) {
  return props.run.definition.nodes.find(n => n.id === id)?.label || id;
}
</script>
