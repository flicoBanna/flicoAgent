<template>
  <el-config-provider :locale="zhCn">
    <div class="studio-shell" :class="{ 'workflow-mode': activeMenu === '/view/ai-studio/workflows', 'nav-open': navOpen }">
      <button v-if="navOpen" class="nav-cover" aria-label="关闭导航" @click="navOpen = false" />
      <aside class="studio-sidebar" aria-label="AI Studio 导航">
        <div class="brand">
          <div class="brand-badge">AI</div>
          <div class="brand-copy">
            <div class="brand-title">flicoAgent Studio</div>
            <div class="brand-sub">Runtime &amp; Ops Console</div>
          </div>
        </div>

        <el-menu
          :default-active="activeMenu"
          background-color="transparent"
          text-color="#a3a6ad"
          active-text-color="#409eff"
          @select="onSelectMenu"
        >
          <el-menu-item index="/view/ai-studio/playground">
            <span>对话与调试台</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/workflows">
            <span>可视化工作流</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/runs">
            <span>运行追踪与审批</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/rag">
            <span>知识库与 Wiki</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/analytics">
            <span>运营大盘与配置</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/triggers">
            <span>自动化触发器</span>
          </el-menu-item>
          <el-menu-item index="/view/ai-studio/access">
            <span>用户与租户配置</span>
          </el-menu-item>
        </el-menu>

        <div class="sidebar-footer">
          <div v-if="studioStore.config" class="env-pill">
            <span>LLM: {{ studioStore.config.llm && studioStore.config.llm.default || '未配置' }}</span>
            <span>RAG: {{ studioStore.config.rag && studioStore.config.rag.mode || 'rag' }}</span>
          </div>
          <el-button size="small" plain class="full-btn" @click="openAuthDrawer">
            鉴权设置 ({{ studioStore.auth.mode === 'hmac' ? 'HMAC' : 'Session' }})
          </el-button>
        </div>
      </aside>

      <div class="studio-main">
        <header class="studio-header">
          <div class="header-left">
            <button class="nav-toggle" aria-label="展开导航" @click="navOpen = true">☰</button>
            <h1 class="page-title">{{ currentTitle }}</h1>
            <el-tag v-if="studioStore.agents.length" size="small" type="info">
              {{ studioStore.agents.length }} Agents
            </el-tag>
            <el-tag v-if="studioStore.tools.length" size="small" type="info">
              {{ studioStore.tools.length }} Tools
            </el-tag>
          </div>
          <div class="header-right">
            <el-tag
              v-if="studioStore.identity && (studioStore.identity.scope || studioStore.identity.userId || studioStore.identity.keyId)"
              size="small"
              :type="studioStore.identity.admin ? 'success' : 'info'"
            >
              {{ studioStore.identity.userId || studioStore.identity.keyId || studioStore.identity.scope }}
              <template v-if="studioStore.identity.admin"> · Admin</template>
            </el-tag>
            <el-tag
              v-if="studioStore.quota && studioStore.quota.enabled"
              size="small"
              type="warning"
            >
              今日 Token: {{ studioStore.quota.used.tokens }}
              <template v-if="studioStore.quota.limits.dailyTokens">
                / {{ studioStore.quota.limits.dailyTokens }}
              </template>
            </el-tag>
            <el-button
              size="small"
              :loading="studioStore.loadingMeta"
              @click="studioStore.refreshMetadata"
            >
              刷新元数据
            </el-button>
          </div>
        </header>

        <main class="studio-content">
          <router-view :key="editingWorkflow ? route.fullPath : undefined" />
        </main>
      </div>

      <citation-drawer />

      <el-drawer v-model="authDrawerVisible" title="AI 接口鉴权设置" size="420px">
        <el-form label-position="top">
          <el-form-item label="鉴权模式">
            <el-radio-group v-model="authDraft.mode">
              <el-radio label="session">Session / 默认本地签名</el-radio>
              <el-radio label="hmac">HMAC Service Key</el-radio>
            </el-radio-group>
          </el-form-item>

          <template v-if="authDraft.mode === 'hmac'">
            <el-form-item label="Key ID (x-agent-key-id)">
              <el-input v-model="authDraft.keyId" placeholder="输入 ai.access.keys 中的 keyId" />
            </el-form-item>
            <el-form-item label="Secret">
              <el-input
                v-model="authDraft.secret"
                type="password"
                show-password
                placeholder="仅保存于当前标签页 sessionStorage"
              />
            </el-form-item>
          </template>

          <el-alert
            type="info"
            :closable="false"
            title="HMAC 密钥仅缓存在当前浏览器的 sessionStorage，关闭标签页后自动清除。"
            class="auth-tip"
          />

          <div class="auth-actions">
            <el-button type="primary" @click="saveAuth">保存并刷新</el-button>
            <el-button @click="clearAuth">清空凭据</el-button>
          </div>
        </el-form>
      </el-drawer>
    </div>
  </el-config-provider>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import { ElMessage } from 'element-plus';
import CitationDrawer from './components/citation-drawer.vue';
import { useAiStudioStore } from './store/studio.js';

const route = useRoute();
const router = useRouter();
const studioStore = useAiStudioStore();

const navOpen = ref(false);
const authDrawerVisible = ref(false);
const authDraft = reactive({
  mode: 'session',
  keyId: '',
  secret: '',
});

const titleMap = {
  '/view/ai-studio/playground': 'Agent 对话与调试台',
  '/view/ai-studio/workflows': 'Agent 可视化工作流',
  '/view/ai-studio/runs': '运行追踪、执行图与审批中心',
  '/view/ai-studio/rag': '知识库与 LLM Wiki 管理台',
  '/view/ai-studio/analytics': '运营大盘与运行时配置',
  '/view/ai-studio/triggers': 'Cron 定时与 Webhook 自动化触发器',
  '/view/ai-studio/access': '多用户与多租户配置管理台',
};

const editingWorkflow = computed(() => route.name === 'ai-studio-workflow-editor');
const activeMenu = computed(() => editingWorkflow.value ? '/view/ai-studio/workflows' : route.path);
const currentTitle = computed(() => editingWorkflow.value ? '工作流编辑器' : titleMap[route.path] || 'flicoAgent Studio');

function onSelectMenu(path) {
  navOpen.value = false;
  if (path && path !== route.path) {
    router.push(path);
  }
}

function openAuthDrawer() {
  navOpen.value = false;
  authDraft.mode = studioStore.auth.mode;
  authDraft.keyId = studioStore.auth.keyId;
  authDraft.secret = studioStore.auth.secret;
  authDrawerVisible.value = true;
}

async function saveAuth() {
  studioStore.updateAuth({
    mode: authDraft.mode,
    keyId: authDraft.keyId,
    secret: authDraft.secret,
  });
  authDrawerVisible.value = false;
  ElMessage.success('鉴权设置已更新');
  await studioStore.refreshMetadata();
}

async function clearAuth() {
  studioStore.resetAuth();
  authDraft.mode = 'session';
  authDraft.keyId = '';
  authDraft.secret = '';
  authDrawerVisible.value = false;
  ElMessage.info('已清空本地鉴权凭据');
  await studioStore.refreshMetadata();
}

onMounted(() => {
  studioStore.refreshMetadata();
});
</script>

<style lang="less" scoped>
.studio-shell {
  display: flex;
  height: 100vh;
  width: 100%;
  background: #0f1117;
  color: #e5eaf3;
  overflow: hidden;
}

.studio-sidebar {
  width: 224px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid #242834;
  background: #141720;

  :deep(.el-menu) {
    border-right: none;
    flex: 1;
  }
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 18px 16px;
  border-bottom: 1px solid #242834;
}

.brand-badge {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: linear-gradient(135deg, #409eff, #67c23a);
  color: #fff;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
}

.brand-title {
  font-size: 14px;
  font-weight: 700;
  color: #f0f2f5;
}

.brand-sub {
  font-size: 11px;
  color: #8c939d;
}

.sidebar-footer {
  padding: 14px;
  border-top: 1px solid #242834;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.env-pill {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: #909399;
  font-family: monospace;
}

.full-btn {
  width: 100%;
}

.studio-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}

.studio-header {
  height: 56px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  border-bottom: 1px solid #242834;
  background: #141720;
}

.header-left,
.header-right {
  display: flex;
  align-items: center;
  gap: 10px;
}

.page-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: #f0f2f5;
}

.studio-content {
  flex: 1;
  overflow: auto;
  padding: 16px 20px;
}

.auth-tip {
  margin-bottom: 16px;
}

.auth-actions {
  display: flex;
  gap: 10px;
}

.nav-toggle, .nav-cover { display: none; }
@media (max-width: 1110px) {
  .workflow-mode {
    .nav-toggle { display: block; color: #c8d3e8; background: transparent; border: 0; padding: 5px; font-size: 18px; cursor: pointer; }
    .nav-cover { display: block; position: fixed; inset: 0; z-index: 19; border: none; background: #070b1380; }
    .studio-sidebar { display: none; }
    &.nav-open .studio-sidebar { display: flex; position: fixed; inset: 0 auto 0 0; z-index: 20; overflow: auto; }
    .studio-content { padding: 8px; }
    .studio-header { padding: 0 10px; }
  }
}
@media (max-width: 620px) {
  .workflow-mode {
    .studio-header :deep(.el-tag) { display: none; }
    .page-title { font-size: 14px; }
  }
}
</style>
