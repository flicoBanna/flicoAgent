<template>
  <span class="wf-icon" :style="{ color: palette[kind][1] }">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path :d="palette[kind][2]" />
    </svg>
  </span>
</template>
<script setup>
import { palette } from '../utils/workflow.js';
defineProps({ kind: { type: String, required: true } });
</script>
<style scoped>
.wf-icon { width: 26px; height: 26px; display: inline-grid; flex-shrink: 0; place-items: center; border-radius: 7px; background: color-mix(in srgb, currentColor 12%, transparent); }
svg { width: 17px; height: 17px; }
</style>
