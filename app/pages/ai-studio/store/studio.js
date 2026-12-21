import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import {
  aiApi,
  clearStudioAuth,
  loadStudioAuth,
  saveStudioAuth,
} from '../api/ai-client.js';

export const useAiStudioStore = defineStore('aiStudio', () => {
  const auth = ref(loadStudioAuth());
  const workflowFilters = ref({ query: '', status: 'all', page: 1 });
  watch(auth, () => {
    workflowFilters.value = { query: '', status: 'all', page: 1 };
  });
  const config = ref(null);
  const agents = ref([]);
  const tools = ref([]);
  const quota = ref(null);
  const identity = ref(null);
  const loadingMeta = ref(false);
  const lastError = ref('');

  // 全局引用溯源抽屉状态
  const citationDrawer = ref({
    visible: false,
    loading: false,
    citation: null,
    chunk: null,
    fallbackSnapshot: null,
    error: '',
  });

  function updateAuth(nextAuth) {
    auth.value = {
      mode: nextAuth && nextAuth.mode === 'hmac' ? 'hmac' : 'session',
      keyId: nextAuth && typeof nextAuth.keyId === 'string' ? nextAuth.keyId.trim() : '',
      secret: nextAuth && typeof nextAuth.secret === 'string' ? nextAuth.secret.trim() : '',
    };
    saveStudioAuth(auth.value);
  }

  function resetAuth() {
    clearStudioAuth();
    auth.value = { mode: 'session', keyId: '', secret: '' };
  }

  async function refreshMetadata() {
    loadingMeta.value = true;
    lastError.value = '';
    try {
      const results = await Promise.allSettled([
        aiApi.getConfig(auth.value),
        aiApi.listAgents(auth.value),
        aiApi.listTools(auth.value),
        aiApi.getQuota(auth.value),
        aiApi.getAccessMe(auth.value),
      ]);
      if (results[0].status === 'fulfilled') {
        config.value = results[0].value;
      }
      if (results[1].status === 'fulfilled' && Array.isArray(results[1].value)) {
        agents.value = results[1].value;
      }
      if (results[2].status === 'fulfilled' && Array.isArray(results[2].value)) {
        tools.value = results[2].value;
      }
      if (results[3].status === 'fulfilled' && results[3].value && results[3].value.data) {
        quota.value = results[3].value.data;
      } else {
        quota.value = null;
      }
      if (results[4].status === 'fulfilled' && results[4].value && results[4].value.data) {
        identity.value = results[4].value.data;
      } else {
        identity.value = null;
      }
    } catch (error) {
      lastError.value = error && error.message ? error.message : '加载运行时元数据失败';
    } finally {
      loadingMeta.value = false;
    }
  }

  async function openCitation(citation, fallbackSnapshot = null) {
    citationDrawer.value = {
      visible: true,
      loading: true,
      citation,
      chunk: null,
      fallbackSnapshot,
      error: '',
    };
    if (!citation || !citation.chunkId) {
      citationDrawer.value.loading = false;
      return;
    }
    try {
      const res = await aiApi.getRagChunk(citation.chunkId, auth.value);
      citationDrawer.value.chunk = (res && res.data) || null;
    } catch (error) {
      citationDrawer.value.error = error && error.message
        ? error.message
        : '实时切片定位失败（可能已更新或无 ragRead 权限），已回退展示运行快照';
    } finally {
      citationDrawer.value.loading = false;
    }
  }

  function closeCitation() {
    citationDrawer.value.visible = false;
  }

  return {
    auth,
    workflowFilters,
    config,
    agents,
    tools,
    quota,
    identity,
    loadingMeta,
    lastError,
    citationDrawer,
    updateAuth,
    resetAuth,
    refreshMetadata,
    openCitation,
    closeCitation,
  };
});
