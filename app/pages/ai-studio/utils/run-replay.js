import { computed, onScopeDispose, ref, watch } from 'vue';

export function useRunReplay(steps) {
  const index = ref(0);
  const playing = ref(false);
  const speed = ref(1);
  const stops = ref(new Set());
  const current = computed(() => steps[index.value]);
  const last = steps.length - 1;
  const errors = steps.flatMap((step, i) => step.error || step.outcomeUnknown ? [i] : []);
  let timer;

  function pause() {
    clearTimeout(timer);
    playing.value = false;
  }
  function seek(next) {
    pause();
    index.value = Math.max(0, Math.min(last, next));
  }
  function tick() {
    if (!playing.value) return;
    index.value++;
    if (index.value >= last || stops.value.has(index.value) || errors.includes(index.value)) pause();
    else schedule();
  }
  function schedule() {
    clearTimeout(timer);
    if (playing.value) timer = setTimeout(tick, 1200 / speed.value);
  }
  function play() {
    if (last < 1) return;
    if (index.value === last) index.value = 0;
    playing.value = true;
    schedule();
  }
  function toggleStop(i) {
    if (stops.value.has(i)) stops.value.delete(i);
    else stops.value.add(i);
  }
  function nextError() {
    if (errors.length) seek(errors.find(i => i > index.value) ?? errors[0]);
  }
  watch(speed, schedule);
  onScopeDispose(pause);
  return { index, playing, speed, stops, current, errors, seek, play, pause, toggleStop, nextError, tick };
}
