<template>
  <section class="replay">
    <header><strong>{{ run.agent }}</strong><code>{{ run.runId }}</code></header>
    <p>按记录顺序回放，不会再次调用模型或工具。遇到断点、错误或执行结果未知的步骤时自动暂停。</p>
    <div class="controls">
      <el-button size="small" type="primary" :disabled="steps.length < 2" @click="playing ? pause() : play()">
        {{ playing ? '暂停' : index === steps.length - 1 ? '重新播放' : '播放' }}
      </el-button>
      <el-button size="small" :disabled="!index" @click="seek(index - 1)">上一步</el-button>
      <el-button size="small" :disabled="index >= steps.length - 1" @click="seek(index + 1)">下一步</el-button>
      <el-button size="small" :disabled="!errors.length" @click="nextError">定位异常 ({{ errors.length }})</el-button>
      <select v-model.number="speed" aria-label="播放速度">
        <option v-for="rate in [0.5, 1, 2, 4]" :key="rate" :value="rate">{{ rate }}×</option>
      </select>
    </div>
    <div class="controls">
      <input aria-label="回放进度" type="range" min="0" :max="steps.length - 1" :value="index" @input="seek(Number($event.target.value))" />
      {{ index + 1 }} / {{ steps.length }}
    </div>
    <div class="track">
      <button v-for="(s, i) in steps" :key="i" :class="{ selected: i === index, failed: errors.includes(i) }"
        :aria-pressed="index === i" @click="seek(i)">
        <span v-if="stops.has(i)" aria-label="断点">●</span> {{ i + 1 }} · {{ s.name || s.type }}
      </button>
    </div>
    <header>
      <strong>{{ current.type }} · {{ current.name || current.model || '第 ' + current.iteration + ' 轮' }}</strong>
      <el-button size="small" :type="stops.has(index) ? 'danger' : 'default'" @click="toggleStop(index)">
        {{ stops.has(index) ? '移除断点' : '设置断点' }}
      </el-button>
      <el-button v-if="current.childRunId" link type="primary" @click="$emit('select-run', current.childRunId)">查看子运行</el-button>
    </header>
    <p>{{ current.timestamp }} · {{ current.model || current.source || current.type }}
      <template v-if="current.modelDurationMs != null"> · {{ current.modelDurationMs }} ms</template>
      <template v-if="current.usage"> · {{ current.usage.totalTokens }} tokens</template>
    </p>
    <p v-if="current.redacted || current.truncated">此步骤已脱敏或截断，仅展示公开记录。</p>
    <pre v-if="current.error || current.outcomeUnknown" class="failed">{{ format(current.error || '执行结果未知') }}</pre>
    <div class="payloads">
      <div>输入<pre>{{ format(current.input) }}</pre></div>
      <div>输出<pre>{{ format(current.output) }}</pre></div>
    </div>
    <details><summary>完整步骤记录</summary><pre>{{ format(current) }}</pre></details>
  </section>
</template>
<script setup>
import { watch } from 'vue';
import { useRunReplay } from '../utils/run-replay.js';
const props = defineProps({ run: { type: Object, required: true }, visible: Boolean });
defineEmits(['select-run']);
const steps = props.run.steps;
const { index, current, speed, stops, errors, playing, play, pause, seek, toggleStop, nextError } = useRunReplay(steps);
watch(() => props.visible, visible => { if (!visible) pause(); });
const format = value => value === undefined ? '未记录' : JSON.stringify(value, null, 2);
</script>
<style scoped>
.replay { font-size: 13px; color: #dce5f5; }
header, .controls, .track { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; }
.controls .el-button { margin: 0; }
input { flex: 1; accent-color: #409eff; }
p, code { color: #99abc5; font-size: 12px; overflow-wrap: anywhere; }
.track { max-height: 150px; overflow: auto; padding-block: 6px; }
.track button, select { border-radius: 5px; padding: 5px 8px; background: #1b2434; border: 1px solid #354159; color: #bdcce2; cursor: pointer; }
.track .selected { background: #1d3959; border-color: #5eacff; color: #9ecfff; }
.track span, .replay .failed { color: #ff8888; }
.payloads { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 245px), 1fr)); gap: 12px; }
pre { font-size: 12px; line-height: 1.6; padding: 12px; border-radius: 6px; background: #10151f; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 340px; }
summary { cursor: pointer; color: #89beff; }
</style>
