<template>
  <details class="review" @toggle="toggle">
    <summary>{{ compact ? '评价这次回答' : '在线评测与用户反馈' }}</summary>
    <p v-if="error" role="alert">{{ error }} <el-button link type="primary" :disabled="busy" @click="load">重新读取</el-button></p>
    <p v-if="!ready && busy">正在读取…</p>
    <template v-if="ready">
      <fieldset :disabled="busy">
        <legend>回答评分</legend>
        <div class="row">
          <button v-for="n in 5" :key="n" class="star" :aria-label="n + ' 星'" :aria-pressed="rating === n"
            :class="{ lit: n <= rating }" @click="rating = n">★</button>
          <span>{{ rating ? rating + ' / 5' : '未评分' }}</span>
        </div>
        <el-input v-model="comment" :disabled="busy" type="textarea" maxlength="1000" :rows="2" show-word-limit
          aria-label="反馈说明" placeholder="哪些部分有帮助？还需要改进什么？请勿填写敏感信息。" />
        <div class="row">
          <el-button type="primary" size="small" :disabled="!rating || busy" @click="submitFeedback">保存反馈</el-button>
          <span v-if="saved">上次保存 {{ new Date(saved).toLocaleString() }}</span>
        </div>
      </fieldset>
      <fieldset v-if="!compact" :disabled="busy">
        <legend>在线评测</legend>
        <p>默认检查执行成功和输出非空。可添加以下规则，每项等权。未上报的耗时或用量无法通过对应检查。</p>
        <div class="rules">
          <label>输出包含<el-input v-model="contains" :disabled="busy" maxlength="200" placeholder="可选关键字" /></label>
          <label>成功调用<el-input v-model="capability" :disabled="busy" maxlength="200" placeholder="工具或技能名" /></label>
          <label>模型总耗时上限 (ms)<el-input v-model="maxModelMs" :disabled="busy" type="number" min="1" placeholder="不限" /></label>
          <label>Token 上限<el-input v-model="maxTokens" :disabled="busy" type="number" min="1" placeholder="不限" /></label>
        </div>
        <div class="row">
          <el-button type="primary" plain size="small" :disabled="busy" @click="evaluate">评测本次运行</el-button>
          <span>基于已有记录，不产生模型调用费用</span>
        </div>
        <template v-if="result">
          <strong>最近评测 {{ result.score }} / 100 · {{ result.passed ? '通过' : '未通过' }}</strong>
          <div class="row">
            <el-tag v-for="check in result.checks" :key="check.label" size="small" :type="check.pass ? 'success' : 'danger'">
              {{ check.pass ? '✓' : '×' }} {{ check.label }}
            </el-tag>
          </div>
        </template>
      </fieldset>
    </template>
  </details>
</template>
<script setup>
import { ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';

const props = defineProps({ runId: { type: String, required: true }, compact: Boolean });
const store = useAiStudioStore();
const busy = ref(false);
const ready = ref(false);
const error = ref('');
const rating = ref(0);
const comment = ref('');
const saved = ref('');
const result = ref(null);
const contains = ref('');
const capability = ref('');
const maxModelMs = ref('');
const maxTokens = ref('');
const opened = ref(false);
let sequence = 0;

async function request(action, body, apply) {
  const current = ++sequence;
  busy.value = true;
  error.value = '';
  try {
    const response = await aiApi.reviewRun(props.runId, action, body, store.auth);
    if (sequence === current) apply(response.data);
  } catch (err) {
    if (sequence === current) error.value = err.message;
  } finally {
    if (sequence === current) busy.value = false;
  }
}
function load() {
  request('feedback', undefined, ({ feedback, evaluation }) => {
    rating.value = feedback?.rating ?? 0;
    comment.value = feedback?.comment ?? '';
    saved.value = feedback?.updatedAt ?? '';
    result.value = evaluation;
    const criteria = evaluation?.criteria || {};
    contains.value = criteria.contains ?? '';
    capability.value = criteria.capability ?? '';
    maxModelMs.value = criteria.maxModelMs ?? '';
    maxTokens.value = criteria.maxTokens ?? '';
    ready.value = true;
  });
}
function toggle(event) {
  opened.value = event.target.open;
  if (opened.value && !ready.value && !busy.value) load();
}
watch([() => store.auth, () => props.runId], () => {
  sequence++;
  ready.value = busy.value = false;
  error.value = '';
  if (opened.value) load();
});
function submitFeedback() {
  request('feedback', { rating: rating.value, comment: comment.value }, data => {
    saved.value = data.feedback.updatedAt;
    ElMessage.success('已保存反馈');
  });
}
function evaluate() {
  const criteria = {};
  if (contains.value.trim()) criteria.contains = contains.value.trim();
  if (capability.value.trim()) criteria.capability = capability.value.trim();
  if (maxModelMs.value !== '') criteria.maxModelMs = Number(maxModelMs.value);
  if (maxTokens.value !== '') criteria.maxTokens = Number(maxTokens.value);
  request('evaluate', criteria, data => { result.value = data.evaluation; });
}
</script>
<style scoped>
.review { margin: 12px 0; font-size: 13px; }
summary { cursor: pointer; color: #7ebaff; }
fieldset { min-width: 0; margin: 14px 0 0; padding: 12px; border: 1px solid #323b4f; border-radius: 8px; }
legend { color: #d6e2f8; padding-inline: 6px; }
.row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 9px 0; }
.row span, p { color: #97a8bf; font-size: 12px; line-height: 1.7; }
.star { color: #677387; font-size: 22px; border: none; cursor: pointer; padding: 0 2px; background: transparent; }
.star.lit { color: #f3b452; }
.rules { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 175px), 1fr)); margin-bottom: 14px; }
label { display: grid; gap: 6px; min-width: 0; }
p[role=alert] { color: #ef9999; }
</style>
