<template>
  <section v-if="node">
    <div class="heading">
      <workflow-icon :kind="data.type" />
      <strong>{{ palette[data.type][0] }}</strong>
      <code>{{ node.id }}</code>
    </div>
    <label>节点名称<el-input v-model="data.label" maxlength="80" /></label>
    <label v-if="resources">
      {{ palette[data.type][0] }} 选择
      <el-select v-model="data.resource" :clearable="data.type === 'model'" filterable
        :placeholder="data.type === 'model' ? '默认模型' : '选择已注册资源'">
        <el-option v-for="option in resources" :key="option" :label="option" :value="option" />
      </el-select>
    </label>
    <details v-if="tool">
      <summary>工具入参{{ tool.approval === 'required' ? ' · 需审批' : '' }}</summary>
      <p>{{ tool.description }}</p>
      <pre>{{ format(tool.inputSchema) }}</pre>
    </details>
    <label v-if="data.type === 'knowledge'">召回数量
      <el-input-number v-model="data.topK" :min="1" :max="100" />
    </label>
    <template v-if="data.type === 'parallel'">
      <label>汇合节点
        <el-select v-model="data.join" placeholder="选择分支终点">
          <el-option v-for="n in targets" :key="n.id" :value="n.id" :label="(n.data.label || n.id) + ' · ' + n.id" />
        </el-select>
      </label>
      <p>从输出端口连接 2 到 8 条独立分支，全部连到所选节点后继续。分支内可使用条件和循环。</p>
    </template>
    <template v-if="data.type === 'loop'">
      <label>循环次数<el-input-number v-model="data.iterations" :min="1" :max="20" /></label>
      <p>将循环体末端连回本节点，完成端口连接下一步。输出变量是从 1 开始的轮次。</p>
    </template>
    <template v-if="!['start', 'parallel', 'loop'].includes(data.type)">
      <label>{{ data.type === 'end' ? '返回结果' : data.type === 'condition' ? '判断值' : '输入映射' }} · JSON
        <el-input ref="mapping" v-model="data.mapping" type="textarea" :autosize="{ minRows: 3, maxRows: 12 }" spellcheck="false" :placeholder="format(template('input'))" />
      </label>
      <p>留空使用工作流输入。选中文字后点击变量插入引用，可追加字段路径。</p>
      <div class="variables">
        <button v-for="v in variables" :key="v" @click="insert(v)">{{ v }}</button>
      </div>
    </template>
    <template v-if="data.type === 'condition'">
      <label>运算符
        <el-select v-model="data.operator">
          <el-option v-for="(name, op) in operators" :key="op" :label="name" :value="op" />
        </el-select>
      </label>
      <label v-if="data.operator !== 'truthy'">比较值 · JSON<el-input v-model="data.comparison" /></label>
    </template>
    <label v-if="data.type !== 'end'">输出变量
      <el-input v-model="data.output" :placeholder="node.id" maxlength="64" />
    </label>
    <div class="line">
      <span>执行前断点</span>
      <el-switch v-model="data.breakpoint" />
    </div>
    <div class="line">
      <el-button plain @click="$emit('debug')">调试此节点</el-button>
      <el-button text type="danger" @click="$emit('remove')">删除</el-button>
    </div>
  </section>
  <p v-else>将节点拖到画布上，选中后配置。</p>
</template>
<script setup>
import { computed, nextTick, ref } from 'vue';
import { useAiStudioStore } from '../store/studio.js';
import WorkflowIcon from './workflow-icon.vue';
import { format, operators, palette, template } from '../utils/workflow.js';

const props = defineProps({ node: Object, nodes: Array, edges: Array });
defineEmits(['remove', 'debug']);
const store = useAiStudioStore();
const data = computed(() => props.node?.data);
const targets = computed(() => props.nodes.filter(n => n.id !== props.node.id && n.data.type !== 'start'));
const tool = computed(() => data.value.type === 'tool' && store.tools.find(t => t.name === data.value.resource));
const resources = computed(() => {
  if (data.value.type === 'tool') return store.tools.map(t => t.name);
  if (data.value.type === 'agent') return store.agents.filter(a => !a.delegationOnly).map(a => a.name);
  if (data.value.type === 'model') return store.config?.llm?.models || [];
  return null;
});
const variables = computed(() => {
  const ids = new Set([props.node.id]);
  for (const id of ids) props.edges.filter(e => e.target === id).forEach(e => ids.add(e.source));
  return ['input', ...props.nodes.filter(n => ids.has(n.id) && n.id !== props.node.id).map(n => 'vars.' + (n.data.output || n.id))];
});

const mapping = ref(null);
async function insert(v) {
  const field = mapping.value.textarea;
  const text = field.value;
  const before = text.slice(0, field.selectionStart);
  const after = text.slice(field.selectionEnd);
  const inString = (before.match(/(?:^|[^\\])"/g) || []).length % 2 === 1;
  const value = inString ? template(v) : format(template(v));
  data.value.mapping = before + value + after;
  await nextTick();
  field.focus();
  field.setSelectionRange(before.length + value.length, before.length + value.length);
}
</script>
