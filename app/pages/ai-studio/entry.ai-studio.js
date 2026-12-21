import boot from '$elpisPages/boot';
import AiStudio from './ai-studio.vue';

const routes = [
  {
    path: '/view/ai-studio',
    redirect: '/view/ai-studio/playground',
  },
  {
    path: '/view/ai-studio/playground',
    name: 'ai-studio-playground',
    component: () => import('./views/playground-view.vue'),
  },
  {
    path: '/view/ai-studio/workflows',
    name: 'ai-studio-workflows',
    component: () => import('./views/workflow-list-view.vue'),
  },
  {
    path: '/view/ai-studio/workflows/:id',
    name: 'ai-studio-workflow-editor',
    component: () => import('./views/workflows-view.vue'),
  },
  {
    path: '/view/ai-studio/runs',
    name: 'ai-studio-runs',
    component: () => import('./views/runs-view.vue'),
  },
  {
    path: '/view/ai-studio/rag',
    name: 'ai-studio-rag',
    component: () => import('./views/rag-view.vue'),
  },
  {
    path: '/view/ai-studio/analytics',
    name: 'ai-studio-analytics',
    component: () => import('./views/analytics-view.vue'),
  },
  {
    path: '/view/ai-studio/triggers',
    name: 'ai-studio-triggers',
    component: () => import('./views/triggers-view.vue'),
  },
  {
    path: '/view/ai-studio/access',
    name: 'ai-studio-access',
    component: () => import('./views/access-view.vue'),
  },
  {
    path: '/view/ai-studio/:pathMatch(.*)*',
    redirect: '/view/ai-studio/playground',
  },
];

boot(AiStudio, { routes });
