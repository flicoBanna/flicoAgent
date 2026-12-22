<template>
  <div class="playground-layout">
    <section class="thread-panel">
      <div class="panel-top">
        <span class="panel-title">会话线程</span>
        <el-button type="primary" size="small" @click="startNewThread">新对话</el-button>
      </div>

      <div class="thread-filter">
        <el-input v-model="threadSearch" size="small" clearable placeholder="搜索线程标题 / ID" />
      </div>

      <div v-loading="loadingThreads" class="thread-list">
        <div
          v-for="item in filteredThreads"
          :key="item.threadId"
          class="thread-item"
          :class="{ active: activeThreadId === item.threadId }"
          @click="selectThread(item.threadId)"
        >
          <div class="thread-title-row">
            <span class="thread-name">{{ item.title || item.threadId }}</span>
            <el-tag v-if="item.hasSummary" size="small" type="success">摘要</el-tag>
          </div>
          <div class="thread-meta">
            <span>{{ item.agent || 'agent' }} · {{ item.messageCount }} msgs</span>
            <span>{{ item.estimatedTokens }} tok</span>
          </div>
          <div class="thread-actions" @click.stop>
            <el-button link size="small" @click="renameThread(item)">重命名</el-button>
            <el-button link size="small" type="warning" @click="clearThread(item)">清空</el-button>
            <el-button link size="small" type="danger" @click="deleteThread(item)">删除</el-button>
          </div>
        </div>
        <el-empty v-if="!loadingThreads && filteredThreads.length === 0" description="暂无会话记录" :image-size="48" />
      </div>
    </section>

    <section class="chat-panel">
      <div class="chat-toolbar">
        <div class="toolbar-left">
          <el-select v-model="selectedAgent" size="small" placeholder="选择 Agent" style="width: 200px">
            <el-option
              v-for="ag in studioStore.agents"
              :key="ag.name"
              :label="ag.name"
              :value="ag.name"
            />
          </el-select>
          <el-tag v-if="activeAgentObj" size="small" type="info">
            {{ activeAgentObj.mode || 'react' }}
          </el-tag>
          <el-tag v-if="activeAgentObj && activeAgentObj.outputSchema" size="small" type="success">
            Structured JSON
          </el-tag>
          <span v-if="activeThreadId" class="thread-id-chip">Thread: {{ activeThreadId }}</span>
        </div>
        <div class="toolbar-right">
          <el-input
            v-model="profileUserId"
            size="small"
            clearable
            placeholder="长期记忆 userId (可选)"
            style="width: 165px"
            :disabled="isUserIdLocked"
          />
          <el-button size="small" plain @click="openProfileDrawer">
            用户记忆
            <template v-if="profileFacts.length"> ({{ profileFacts.length }})</template>
          </el-button>
          <el-button size="small" @click="loadThreads">刷新线程</el-button>
        </div>
      </div>

      <el-alert
        v-if="threadSummary"
        type="info"
        :closable="false"
        class="summary-banner"
      >
        <template #title>历史对话压缩摘要</template>
        <div class="summary-text">{{ threadSummary }}</div>
      </el-alert>

      <div ref="messagesRef" class="chat-messages">
        <el-empty v-if="messages.length === 0" description="选择 Agent 后发送消息，体验 SSE 实时流式推理、步骤调试与引用溯源" />

        <div
          v-for="(msg, index) in messages"
          :key="msg.id || index"
          class="msg-row"
          :class="msg.role"
        >
          <div class="msg-bubble">
            <div class="msg-head">
              <span class="role-label">{{ msg.role === 'user' ? 'User' : (msg.agent || selectedAgent || 'Assistant') }}</span>
              <div class="msg-badges">
                <el-tag v-if="msg.status === 'streaming'" size="small" type="primary">流式生成中...</el-tag>
                <el-tag v-if="msg.status === 'waiting_approval'" size="small" type="warning">待人工审批</el-tag>
                <el-tag v-if="msg.usage && msg.usage.totalTokens" size="small" type="info">
                  {{ msg.usage.totalTokens }} tok
                </el-tag>
                <el-tag v-if="msg.cost" size="small" type="success">
                  {{ msg.cost.totalCost }} {{ msg.cost.currency }}
                </el-tag>
              </div>
            </div>

            <div
              class="msg-markdown"
              v-html="renderMessageHtml(msg)"
              @click="onMarkdownClick($event, msg)"
            />

            <div v-if="msg.attachments && msg.attachments.length > 0" class="msg-attachments">
              <div
                v-for="(att, aIdx) in msg.attachments"
                :key="aIdx"
                class="msg-attachment-chip"
              >
                <img
                  v-if="att.type === 'image_url' && att.image_url && att.image_url.url"
                  :src="att.image_url.url"
                  alt="attachment"
                  class="msg-attachment-thumb"
                >
                <span v-else class="mono">
                  📎 {{ (att.file && att.file.filename) || (att.file && att.file.mimeType) || 'file' }}
                </span>
              </div>
            </div>

            <div v-if="msg.structuredOutput !== undefined" class="structured-box">
              <div class="sub-label">Structured Output</div>
              <pre>{{ formatJson(msg.structuredOutput) }}</pre>
            </div>

            <div v-if="msg.approval" class="approval-box">
              <div class="approval-title">
                能力调用「{{ msg.approval.name }}」需要人工批准 ({{ msg.approval.kind }})
              </div>
              <pre class="approval-input">{{ formatJson(msg.approval.input) }}</pre>
              <div class="approval-actions">
                <el-button type="success" size="small" @click="submitInlineApproval(msg, true)">批准执行</el-button>
                <el-button type="danger" size="small" @click="submitInlineApproval(msg, false)">拒绝调用</el-button>
              </div>
            </div>

            <div v-if="msg.citations && msg.citations.length > 0" class="citation-list">
              <span class="sub-label">引用证据:</span>
              <el-button
                v-for="(cite, cIdx) in msg.citations"
                :key="cite.ref"
                size="small"
                plain
                @click="openCitationFromMessage(cite, msg)"
              >
                [{{ cIdx + 1 }}] {{ cite.docId }}
              </el-button>
            </div>

            <RunReview v-if="msg.runId && msg.status === 'succeeded'" :run-id="msg.runId" compact />
            <div v-if="msg.steps && msg.steps.length > 0" class="msg-steps">
              <el-collapse>
                <el-collapse-item :title="`执行步骤时间线 (${msg.steps.length} 步)`">
                  <step-timeline :steps="msg.steps" @select-run="jumpToRun" />
                </el-collapse-item>
              </el-collapse>
            </div>
          </div>
        </div>
      </div>

      <div class="chat-composer">
        <div v-if="pendingAttachments.length > 0" class="pending-attachments">
          <div
            v-for="(att, idx) in pendingAttachments"
            :key="att.id"
            class="attachment-pill"
          >
            <img v-if="att.previewUrl" :src="att.previewUrl" alt="preview" class="pill-thumb">
            <span class="pill-name">{{ att.label }}</span>
            <el-button link size="small" type="danger" @click="removeAttachment(idx)">×</el-button>
          </div>
        </div>
        <el-input
          v-model="promptInput"
          type="textarea"
          :rows="3"
          placeholder="输入提问内容，或附加图片/文档多模态提问（Ctrl/Cmd + Enter 发送）..."
          @keydown.ctrl.enter.prevent="sendMessage"
          @keydown.meta.enter.prevent="sendMessage"
        />
        <input
          ref="fileInputRef"
          type="file"
          class="hidden-file-input"
          accept="image/*,.pdf,.docx,.xlsx,.csv,.tsv,.html,.htm,.md,.txt,.json"
          multiple
          @change="onFilesSelected"
        >
        <div class="composer-bar">
          <div class="composer-left">
            <el-button size="small" plain @click="triggerFilePicker">上传图片/文档</el-button>
            <el-button size="small" plain @click="addImageUrlPrompt">图片 URL</el-button>
            <span class="composer-hint">支持 SSE 流式、多模态附件、步骤回放与引用溯源</span>
          </div>
          <div class="composer-btns">
            <el-button v-if="streaming" type="danger" plain size="small" @click="abortStream">停止生成</el-button>
            <el-button type="primary" :loading="streaming" :disabled="!selectedAgent" @click="sendMessage">
              发送
            </el-button>
          </div>
        </div>
      </div>
    </section>

    <!-- E15: 跨会话用户长期记忆 (User Profile) 抽屉 -->
    <el-drawer v-model="profileDrawerVisible" title="跨会话长期记忆 (User Profile · E15)" size="460px">
      <div class="profile-drawer-body">
        <div class="profile-status-row">
          <el-tag
            size="small"
            :type="longTermEnabled ? 'success' : 'info'"
            effect="dark"
          >
            {{ longTermEnabled ? '长期记忆已启用' : '长期记忆未启用 (ai.memory.longTerm.enabled)' }}
          </el-tag>
          <el-button size="small" :loading="loadingProfile" @click="loadMemoryProfile">刷新画像</el-button>
        </div>

        <div class="profile-user-row">
          <el-input
            v-model="profileUserId"
            size="small"
            placeholder="输入目标 userId"
            :disabled="isUserIdLocked"
            @keyup.enter="loadMemoryProfile"
          />
          <el-button size="small" type="primary" plain @click="loadMemoryProfile">加载</el-button>
          <el-button
            size="small"
            type="danger"
            plain
            :disabled="!profileUserId.trim() || profileFacts.length === 0"
            @click="clearAllProfileFacts"
          >
            清空
          </el-button>
        </div>

        <div v-if="adminProfiles.length > 0" class="admin-profiles-row">
          <span class="sub-label">当前租户用户画像：</span>
          <el-tag
            v-for="p in adminProfiles"
            :key="p.userId"
            size="small"
            class="clickable-tag"
            :type="profileUserId === p.userId ? 'primary' : 'info'"
            @click="selectAdminProfile(p.userId)"
          >
            {{ p.userId }} ({{ p.factCount }})
          </el-tag>
        </div>

        <div class="add-fact-box">
          <div class="sub-label">手动新增长期记忆事实</div>
          <div class="add-fact-row">
            <el-select v-model="newFact.category" size="small" style="width: 120px">
              <el-option label="偏好 (preference)" value="preference" />
              <el-option label="画像 (profile)" value="profile" />
              <el-option label="约束 (constraint)" value="constraint" />
              <el-option label="目标 (goal)" value="goal" />
              <el-option label="事实 (fact)" value="fact" />
            </el-select>
            <el-input v-model="newFact.content" size="small" placeholder="例如：偏好中文精简要点回答" />
            <el-button size="small" type="primary" :loading="savingFact" @click="addManualFact">添加</el-button>
          </div>
        </div>

        <div v-loading="loadingProfile" class="facts-list">
          <el-empty v-if="!loadingProfile && profileFacts.length === 0" description="暂无长期记忆事实" :image-size="48" />
          <div v-for="fact in profileFacts" :key="fact.id" class="fact-card">
            <div class="fact-head">
              <el-tag size="small" :type="factCategoryType(fact.category)">{{ fact.category }}</el-tag>
              <span class="mono muted">conf={{ Number(fact.confidence || 0).toFixed(2) }}</span>
              <el-button link size="small" type="danger" @click="removeMemoryFact(fact)">删除</el-button>
            </div>
            <div class="fact-content">{{ fact.content }}</div>
          </div>
        </div>
      </div>
    </el-drawer>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import RunReview from '../components/run-review.vue';
import StepTimeline from '../components/step-timeline.vue';
import { useAiStudioStore } from '../store/studio.js';
import { renderMarkdownWithCitations } from '../utils/markdown.js';

const router = useRouter();
const studioStore = useAiStudioStore();

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const threads = ref([]);
const loadingThreads = ref(false);
const threadSearch = ref('');
const activeThreadId = ref('');
const threadSummary = ref('');
const selectedAgent = ref('');
const messages = ref([]);
const promptInput = ref('');
const streaming = ref(false);
const messagesRef = ref(null);
const fileInputRef = ref(null);
const pendingAttachments = ref([]);
const profileDrawerVisible = ref(false);
const profileUserId = ref('');
const profileFacts = ref([]);
const adminProfiles = ref([]);
const loadingProfile = ref(false);
const savingFact = ref(false);
const newFact = reactive({
  category: 'preference',
  content: '',
});
let activeAbortController = null;
let activeRunId = '';

const longTermEnabled = computed(() => Boolean(
  studioStore.config
  && studioStore.config.memory
  && studioStore.config.memory.longTerm
  && studioStore.config.memory.longTerm.enabled,
));

const isUserIdLocked = computed(() => Boolean(
  studioStore.identity
  && studioStore.identity.userId
  && !studioStore.identity.admin,
));

watch(() => studioStore.identity, (identity) => {
  if (identity && identity.userId && (!profileUserId.value || !identity.admin)) {
    profileUserId.value = identity.userId;
  }
}, { immediate: true });

const activeAgentObj = computed(() =>
  studioStore.agents.find(a => a.name === selectedAgent.value) || null,
);

const filteredThreads = computed(() => {
  const kw = threadSearch.value.trim().toLowerCase();
  if (!kw) return threads.value;
  return threads.value.filter(t =>
    String(t.title || '').toLowerCase().includes(kw)
    || String(t.threadId || '').toLowerCase().includes(kw),
  );
});

watch(() => studioStore.agents, (list) => {
  if (!selectedAgent.value && Array.isArray(list) && list.length > 0) {
    selectedAgent.value = list[0].name;
  }
}, { immediate: true });

function scrollToBottom() {
  nextTick(() => {
    if (messagesRef.value) {
      messagesRef.value.scrollTop = messagesRef.value.scrollHeight;
    }
  });
}

function formatJson(val) {
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch (_) {
    return String(val);
  }
}

function renderMessageHtml(msg) {
  return renderMarkdownWithCitations(msg.content || '', msg.citations || []);
}

function findSnapshotInSteps(refMarker, steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s && s.type === 'tool' && s.output && Array.isArray(s.output.hits)) {
      const hit = s.output.hits.find(h => h && h.citation === refMarker);
      if (hit) return hit;
    }
  }
  return null;
}

function openCitationFromMessage(cite, msg) {
  const snapshot = findSnapshotInSteps(cite.ref, msg.steps);
  studioStore.openCitation(cite, snapshot);
}

function onMarkdownClick(event, msg) {
  const target = event.target && event.target.closest ? event.target.closest('.studio-cite-pill') : null;
  if (!target) return;
  const refMarker = target.getAttribute('data-cite-ref');
  if (!refMarker) return;
  const matched = (msg.citations || []).find(c => c.ref === refMarker) || { ref: refMarker, docId: 'unknown' };
  openCitationFromMessage(matched, msg);
}

function jumpToRun(runId) {
  router.push({ path: '/view/ai-studio/runs', query: { runId } });
}

async function loadThreads() {
  loadingThreads.value = true;
  try {
    const res = await aiApi.listThreads({ limit: 50, offset: 0 }, studioStore.auth);
    threads.value = (res && res.data && res.data.items) || [];
  } catch (error) {
    ElMessage.warning(error.message || '加载线程列表失败');
  } finally {
    loadingThreads.value = false;
  }
}

async function selectThread(threadId) {
  activeThreadId.value = threadId;
  try {
    const res = await aiApi.getThread(threadId, studioStore.auth);
    const detail = res && res.data;
    if (!detail) return;
    threadSummary.value = detail.summary || '';
    if (detail.agent && studioStore.agents.some(a => a.name === detail.agent)) {
      selectedAgent.value = detail.agent;
    }
    messages.value = (detail.messages || []).map((m, idx) => ({
      id: `${threadId}-${idx}`,
      role: m.role,
      content: m.content,
      agent: detail.agent,
      steps: [],
      citations: [],
    }));
    scrollToBottom();
  } catch (error) {
    ElMessage.error(error.message || '加载线程历史失败');
  }
}

function startNewThread() {
  activeThreadId.value = '';
  threadSummary.value = '';
  messages.value = [];
}

async function renameThread(item) {
  try {
    const res = await ElMessageBox.prompt('输入新的会话标题', '重命名线程', {
      inputValue: item.title || '',
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    });
    const title = res && res.value ? res.value.trim() : '';
    if (!title) return;
    await aiApi.renameThread(item.threadId, title, studioStore.auth);
    ElMessage.success('标题已更新');
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

async function clearThread(item) {
  try {
    await ElMessageBox.confirm('确认清空该线程的消息历史与摘要？', '清空线程', { type: 'warning' });
    await aiApi.clearThread(item.threadId, studioStore.auth);
    ElMessage.success('线程已清空');
    if (activeThreadId.value === item.threadId) {
      messages.value = [];
      threadSummary.value = '';
    }
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

async function deleteThread(item) {
  try {
    await ElMessageBox.confirm('确认永久删除该线程？', '删除线程', { type: 'warning' });
    await aiApi.deleteThread(item.threadId, studioStore.auth);
    ElMessage.success('线程已删除');
    if (activeThreadId.value === item.threadId) {
      startNewThread();
    }
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

function abortStream() {
  const runId = activeRunId;
  activeRunId = '';
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (runId) {
    aiApi.cancelRun(runId, studioStore.auth).catch(() => undefined);
  }
}

function triggerFilePicker() {
  if (fileInputRef.value) {
    fileInputRef.value.value = '';
    fileInputRef.value.click();
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function onFilesSelected(event) {
  const files = Array.from((event.target && event.target.files) || []);
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (file.size > MAX_ATTACHMENT_BYTES) {
      ElMessage.warning(`文件 ${file.name} 超过 10MB 上限，已跳过`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const isImage = /^image\//i.test(file.type || '');
      if (isImage) {
        pendingAttachments.value.push({
          id: `att-${Date.now()}-${i}`,
          label: file.name,
          previewUrl: dataUrl,
          part: {
            type: 'image_url',
            image_url: { url: dataUrl, detail: 'auto' },
          },
        });
      } else {
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        pendingAttachments.value.push({
          id: `att-${Date.now()}-${i}`,
          label: `📎 ${file.name}`,
          previewUrl: '',
          part: {
            type: 'file',
            file: {
              filename: file.name,
              mimeType: file.type || 'application/octet-stream',
              data: base64,
            },
          },
        });
      }
    } catch (err) {
      ElMessage.error(err.message || '附件读取失败');
    }
  }
}

async function addImageUrlPrompt() {
  try {
    const res = await ElMessageBox.prompt('输入公开可访问的图片 URL (http/https)', '添加图片附件', {
      inputPlaceholder: 'https://example.com/diagram.png',
      confirmButtonText: '添加',
      cancelButtonText: '取消',
    });
    const url = res && res.value ? res.value.trim() : '';
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      ElMessage.warning('仅支持 http:// 或 https:// 图片地址');
      return;
    }
    pendingAttachments.value.push({
      id: `img-${Date.now()}`,
      label: url.slice(0, 36),
      previewUrl: url,
      part: {
        type: 'image_url',
        image_url: { url, detail: 'auto' },
      },
    });
  } catch (_) {
    // cancelled
  }
}

function removeAttachment(idx) {
  pendingAttachments.value.splice(idx, 1);
}

function factCategoryType(category) {
  if (category === 'constraint') return 'danger';
  if (category === 'preference') return 'primary';
  if (category === 'profile') return 'success';
  if (category === 'goal') return 'warning';
  return 'info';
}

async function openProfileDrawer() {
  profileDrawerVisible.value = true;
  await loadMemoryProfile();
}

async function loadMemoryProfile() {
  loadingProfile.value = true;
  try {
    const target = profileUserId.value.trim();
    if (target || (studioStore.identity && (studioStore.identity.userId || studioStore.identity.keyId))) {
      const res = await aiApi.getMemoryProfile(target || undefined, studioStore.auth);
      const data = res && res.data;
      profileFacts.value = (data && Array.isArray(data.facts)) ? data.facts : [];
      if (data && data.userId && !profileUserId.value) {
        profileUserId.value = data.userId;
      }
    } else {
      profileFacts.value = [];
    }
    if (studioStore.identity && studioStore.identity.admin) {
      const listRes = await aiApi.listMemoryProfiles({ limit: 50 }, studioStore.auth).catch(() => null);
      adminProfiles.value = (listRes && Array.isArray(listRes.data)) ? listRes.data : [];
    }
  } catch (error) {
    if (profileDrawerVisible.value) {
      ElMessage.warning(error.message || '读取用户长期记忆失败');
    }
  } finally {
    loadingProfile.value = false;
  }
}

function selectAdminProfile(uid) {
  profileUserId.value = uid;
  loadMemoryProfile();
}

async function addManualFact() {
  const uid = profileUserId.value.trim();
  const content = newFact.content.trim();
  if (!uid) {
    ElMessage.warning('请先填写目标 userId');
    return;
  }
  if (!content) {
    ElMessage.warning('请填写记忆内容');
    return;
  }
  savingFact.value = true;
  try {
    await aiApi.upsertMemoryFact({
      userId: uid,
      category: newFact.category,
      content,
      confidence: 0.95,
    }, studioStore.auth);
    newFact.content = '';
    ElMessage.success('长期记忆已写入');
    await loadMemoryProfile();
  } catch (error) {
    ElMessage.error(error.message || '新增记忆失败');
  } finally {
    savingFact.value = false;
  }
}

async function removeMemoryFact(fact) {
  try {
    await aiApi.deleteMemoryFact(fact.id, profileUserId.value.trim() || undefined, studioStore.auth);
    ElMessage.success('已删除该条记忆');
    await loadMemoryProfile();
  } catch (error) {
    ElMessage.error(error.message || '删除记忆失败');
  }
}

async function clearAllProfileFacts() {
  try {
    await ElMessageBox.confirm(`确认清空用户「${profileUserId.value.trim()}」的全部长期记忆？`, '清空画像', { type: 'warning' });
    await aiApi.clearMemoryProfile(profileUserId.value.trim() || undefined, studioStore.auth);
    ElMessage.success('用户长期记忆已清空');
    await loadMemoryProfile();
  } catch (_) {
    // cancelled
  }
}

async function sendMessage() {
  const text = promptInput.value.trim();
  const attachments = pendingAttachments.value.map(item => item.part);
  if ((!text && attachments.length === 0) || !selectedAgent.value || streaming.value) return;

  promptInput.value = '';
  pendingAttachments.value = [];
  messages.value.push({
    id: `u-${Date.now()}`,
    role: 'user',
    content: text || '（多模态附件输入）',
    attachments,
  });

  const assistantMsg = {
    id: `a-${Date.now()}`,
    role: 'assistant',
    agent: selectedAgent.value,
    content: '',
    status: 'streaming',
    runId: '',
    steps: [],
    citations: [],
    usage: null,
    cost: null,
    approval: null,
    structuredOutput: undefined,
  };
  messages.value.push(assistantMsg);
  const reactiveMsg = messages.value[messages.value.length - 1];
  scrollToBottom();

  streaming.value = true;
  activeAbortController = new AbortController();

  try {
    const inputPayload = attachments.length > 0
      ? { ...(text ? { text } : {}), attachments }
      : text;
    const payload = {
      agent: selectedAgent.value,
      input: inputPayload,
    };
    if (activeThreadId.value) {
      payload.threadId = activeThreadId.value;
    }
    if (profileUserId.value.trim() && !isUserIdLocked.value) {
      payload.userId = profileUserId.value.trim();
    }

    await aiApi.runAgentStream(payload, {
      auth: studioStore.auth,
      signal: activeAbortController.signal,
      onEvent: (evt) => {
        if (evt.event === 'start' && evt.data && evt.data.runId) {
          reactiveMsg.runId = evt.data.runId;
          activeRunId = evt.data.runId;
        } else if (evt.event === 'delta' && evt.data && typeof evt.data.content === 'string') {
          reactiveMsg.content += evt.data.content;
          scrollToBottom();
        } else if (evt.event === 'delta_reset') {
          reactiveMsg.content = '';
        } else if (evt.event === 'step' && evt.data) {
          const stepObj = evt.data.step || evt.data;
          reactiveMsg.steps.push(stepObj);
        } else if (evt.event === 'status' && evt.data) {
          reactiveMsg.status = evt.data.status;
          if (evt.data.approval) {
            reactiveMsg.approval = evt.data.approval;
          }
        } else if (evt.event === 'done' && evt.data) {
          const run = evt.data.data || evt.data;
          if (run.runId) reactiveMsg.runId = run.runId;
          reactiveMsg.status = run.status || 'succeeded';
          if (typeof run.output === 'string' && run.output) {
            reactiveMsg.content = run.output;
          }
          if (Array.isArray(run.steps)) reactiveMsg.steps = run.steps;
          if (Array.isArray(run.citations)) reactiveMsg.citations = run.citations;
          if (run.usage) reactiveMsg.usage = run.usage;
          if (run.cost) reactiveMsg.cost = run.cost;
          if (run.approval) reactiveMsg.approval = run.approval;
          if (run.structuredOutput !== undefined) reactiveMsg.structuredOutput = run.structuredOutput;
          if (run.threadId) activeThreadId.value = run.threadId;
          scrollToBottom();
        } else if (evt.event === 'error' && evt.data) {
          ElMessage.error(evt.data.message || '流式执行出错');
        }
      },
    });
    const postTasks = [loadThreads(), studioStore.refreshMetadata()];
    if (longTermEnabled.value && profileUserId.value.trim()) {
      postTasks.push(loadMemoryProfile());
    }
    await Promise.all(postTasks);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      reactiveMsg.status = 'cancelled';
      if (!reactiveMsg.content) reactiveMsg.content = '（已取消生成）';
    } else {
      reactiveMsg.status = 'failed';
      reactiveMsg.content = `错误：${error.message || '执行失败'}`;
      ElMessage.error(error.message || '请求失败');
    }
  } finally {
    streaming.value = false;
    activeAbortController = null;
    activeRunId = '';
  }
}

async function submitInlineApproval(msg, approved) {
  if (!msg.runId || !msg.approval) return;
  try {
    await aiApi.decideApproval(msg.runId, msg.approval.id, approved, studioStore.auth);
    ElMessage.success(approved ? '已提交批准，后台恢复执行中' : '已提交拒绝决策');
    msg.approval = null;
    msg.status = 'running';
    setTimeout(async () => {
      try {
        const res = await aiApi.getRun(msg.runId, studioStore.auth);
        const run = res && res.data;
        if (run) {
          msg.status = run.status;
          if (run.output) msg.content = run.output;
          if (run.steps) msg.steps = run.steps;
          if (run.citations) msg.citations = run.citations;
          if (run.usage) msg.usage = run.usage;
          if (run.cost) msg.cost = run.cost;
        }
      } catch (_) {
        // ignore poll error
      }
    }, 600);
  } catch (error) {
    ElMessage.error(error.message || '审批提交失败');
  }
}

onMounted(() => {
  loadThreads();
});
</script>

<style lang="less" scoped>
.playground-layout {
  display: flex;
  gap: 16px;
  height: calc(100vh - 92px);
  min-height: 520px;
}

.thread-panel {
  width: 270px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: #141720;
  border: 1px solid #242834;
  border-radius: 10px;
  padding: 12px;
  overflow: hidden;
}

.panel-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

.panel-title {
  font-size: 13px;
  font-weight: 600;
}

.thread-filter {
  margin-bottom: 10px;
}

.thread-list {
  flex: 1;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.thread-item {
  padding: 10px;
  border-radius: 8px;
  background: #1a1e29;
  border: 1px solid transparent;
  cursor: pointer;

  &:hover {
    border-color: #363c4e;
  }

  &.active {
    border-color: #409eff;
    background: rgba(64, 158, 255, 0.1);
  }
}

.thread-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}

.thread-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.thread-meta {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 11px;
  color: #8c939d;
}

.thread-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.chat-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #141720;
  border: 1px solid #242834;
  border-radius: 10px;
  overflow: hidden;
}

.chat-toolbar {
  padding: 10px 16px;
  border-bottom: 1px solid #242834;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.thread-id-chip {
  font-size: 11px;
  color: #909399;
  font-family: monospace;
}

.summary-banner {
  margin: 10px 16px 0;
}

.summary-text {
  font-size: 12px;
  white-space: pre-wrap;
}

.chat-messages {
  flex: 1;
  overflow: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.msg-row {
  display: flex;

  &.user {
    justify-content: flex-end;

    .msg-bubble {
      background: #1d3557;
      border-color: #2c4f82;
      max-width: 78%;
    }
  }

  &.assistant {
    justify-content: flex-start;

    .msg-bubble {
      background: #1a1e29;
      border-color: #2b2f3a;
      width: 100%;
      max-width: 90%;
    }
  }
}

.msg-bubble {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid #2b2f3a;
}

.msg-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.role-label {
  font-size: 12px;
  font-weight: 600;
  color: #a3a6ad;
}

.msg-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.msg-markdown {
  font-size: 14px;
  line-height: 1.65;
  color: #e5eaf3;
  word-break: break-word;

  :deep(p) {
    margin: 0 0 8px;
  }

  :deep(pre) {
    background: #0f1117;
    padding: 10px;
    border-radius: 6px;
    overflow: auto;
  }

  :deep(.studio-cite-pill) {
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    margin: 0 2px;
    border-radius: 4px;
    border: 1px solid #409eff;
    background: rgba(64, 158, 255, 0.16);
    color: #79bbff;
    font-size: 11px;
    cursor: pointer;
    vertical-align: middle;
  }
}

.structured-box,
.approval-box {
  margin-top: 10px;
  padding: 10px;
  border-radius: 6px;
  background: #14161a;
  border: 1px solid #2b2f3a;

  pre {
    margin: 6px 0 0;
    font-size: 12px;
    overflow: auto;
  }
}

.approval-box {
  border-color: #e6a23c;
}

.approval-title {
  font-size: 13px;
  font-weight: 600;
  color: #e6a23c;
}

.approval-actions {
  margin-top: 10px;
  display: flex;
  gap: 8px;
}

.citation-list {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sub-label {
  font-size: 12px;
  color: #909399;
}

.msg-steps {
  margin-top: 10px;
}

.chat-composer {
  padding: 12px 16px;
  border-top: 1px solid #242834;
  background: #12151d;
}

.composer-bar {
  margin-top: 8px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.composer-hint {
  font-size: 12px;
  color: #8c939d;
}

.composer-btns {
  display: flex;
  gap: 8px;
}

.toolbar-right,
.composer-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.hidden-file-input {
  display: none;
}

.pending-attachments,
.msg-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.msg-attachments {
  margin-top: 8px;
  margin-bottom: 0;
}

.attachment-pill,
.msg-attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  background: #1a1e29;
  border: 1px solid #303647;
  font-size: 12px;
  color: #cfd3dc;
}

.pill-thumb,
.msg-attachment-thumb {
  width: 36px;
  height: 36px;
  object-fit: cover;
  border-radius: 4px;
}

.pill-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.profile-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.profile-status-row,
.profile-user-row,
.add-fact-row,
.fact-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.profile-status-row,
.fact-head {
  justify-content: space-between;
}

.admin-profiles-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.clickable-tag {
  cursor: pointer;
}

.add-fact-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 8px;
  background: #141720;
  border: 1px solid #262932;
}

.facts-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fact-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: #1a1e29;
  border: 1px solid #2b2f3a;
}

.fact-content {
  margin-top: 6px;
  font-size: 13px;
  color: #e5eaf3;
  line-height: 1.5;
}

.mono {
  font-family: monospace;
}

.muted {
  color: #909399;
  font-size: 12px;
}
</style>
