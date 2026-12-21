import { BadRequestException } from '@nestjs/common';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentRunAccess } from '../contracts';
import type { WorkflowCapabilities } from './capabilities.service';
import { check, checkJson, resolveInput } from './definition';
import type { WorkflowNode, WorkflowState, WorkflowStep } from './workflow.types';

type Result = WorkflowStep & { waiting?: boolean };
const state = Annotation.Root({
  run: Annotation<WorkflowState>(),
  results: Annotation<Record<string, Result>>({
    reducer: (previous, next) => ({ ...previous, ...next }),
    default: () => ({}),
  }),
});
type GraphState = typeof state.State;

function matches(op: WorkflowNode['operator'], left: unknown, right: unknown): boolean {
  switch (op) {
    case 'truthy': return Boolean(left);
    case 'eq': return isDeepStrictEqual(left, right);
    case 'neq': return !isDeepStrictEqual(left, right);
    case 'contains': return Array.isArray(left) ? left.some(item => isDeepStrictEqual(item, right))
      : typeof left === 'string' && typeof right === 'string' && left.includes(right);
    default:
      check(typeof left === 'number' && typeof right === 'number', '大小比较需要两个数字');
      if (op === 'lt') return left < right;
      if (op === 'lte') return left <= right;
      if (op === 'gt') return left > right;
      return left >= right;
  }
}

function mappedInput(node: WorkflowNode, run: WorkflowState) {
  return node.input === undefined ? structuredClone(run.input) : resolveInput(node.input, run);
}

function failure(error: unknown): string {
  return error instanceof BadRequestException ? error.message : '执行失败，请检查资源配置、权限与配额';
}

async function execute(
  node: WorkflowNode, run: WorkflowState, capabilities: WorkflowCapabilities, access: AgentRunAccess,
): Promise<Result> {
  const start = Date.now();
  const step: Result = { nodeId: node.id, durationMs: 0, input: null };
  try {
    step.input = mappedInput(node, run);
    if (node.type === 'condition') {
      const right = node.operator === 'truthy' ? null : resolveInput(node.compare, run);
      step.output = matches(node.operator, step.input, right);
      step.port = step.output ? 'true' : 'false';
    } else if (node.type === 'loop') {
      const count = run.loops[node.id] ?? 0;
      step.port = count < node.iterations! ? 'body' : 'done';
      step.output = step.port === 'body' ? count + 1 : count;
    } else {
      Object.assign(step, await capabilities.invoke(node, structuredClone(step.input), run, access));
    }
    if (!step.waiting) checkJson(step.output);
  } catch (error) {
    delete step.output;
    step.error = failure(error);
  }
  step.durationMs = Date.now() - start;
  return step;
}

/** Compile only registered steps. LangGraph fans out each ready batch, then merges it once. */
export async function runGraph(initial: WorkflowState, capabilities: WorkflowCapabilities, access: AgentRunAccess): Promise<WorkflowState> {
  const { nodes, edges } = initial.definition;
  const index = new Map(nodes.map(n => [n.id, n]));
  const key = (id: string) => 'step_' + id;

  // Pause the whole batch before any branch can perform a side effect.
  function gate({ run }: GraphState) {
    if (run.status !== 'running') return { run };
    if (run.steps.length + run.ready.length > 200 || JSON.stringify(run.steps).length > 2_000_000) {
      return { run: { ...run, status: 'failed' as const, error: '超过工作流步数或记录大小限制' } };
    }
    for (const nodeId of run.ready) {
      const node = index.get(nodeId)!;
      const breakpoint = run.debug && !run.single && node.breakpoint && !run.passed.includes('breakpoint:' + nodeId);
      const approval = capabilities.needsApproval(node) && !run.passed.includes('approval:' + nodeId);
      if (!breakpoint && !approval) continue;
      try {
        const kind = breakpoint ? 'breakpoint' as const : 'approval' as const;
        const pause = { id: randomUUID(), nodeId, kind, input: mappedInput(node, run) };
        return { run: { ...run, status: 'paused' as const, pause } };
      } catch (error) {
        return { run: { ...run, status: 'failed' as const, error: nodeId + ' ' + failure(error) } };
      }
    }
    return { run };
  }

  function collect({ run, results }: GraphState) {
    const next: WorkflowState = {
      ...run, ready: [], passed: [], vars: { ...run.vars }, loops: { ...run.loops },
      children: { ...run.children }, steps: [...run.steps], fork: run.fork && { ...run.fork },
    };
    for (const id of run.ready) {
      const node = index.get(id)!;
      const step = results[id];
      if (step.waiting && step.childRunId) {
        next.children[id] = step.childRunId;
        next.ready.push(id);
        next.passed.push('breakpoint:' + id);
        next.pause ??= { id: randomUUID(), nodeId: id, kind: 'agent', childRunId: step.childRunId, input: step.input };
        continue;
      }
      delete next.children[id];
      next.steps.push(step);
      if (step.error) {
        next.error ??= id + ' ' + step.error;
        continue;
      }
      next.vars[node.output || id] = step.output;
      if (run.single || node.type === 'end') {
        next.output = step.output;
        continue;
      }
      if (node.type === 'loop') next.loops[id] = step.port === 'done' ? 0 : Number(step.output);
      const out = edges.filter(e => e.source === id && e.port === step.port);
      if (node.type === 'parallel') next.fork = { join: node.join!, remaining: out.length };
      for (const { target } of out) {
        if (next.fork?.join === target) {
          next.fork.remaining -= 1;
          if (next.fork.remaining) continue;
          delete next.fork;
        }
        next.ready.push(target);
      }
    }
    if (next.error) {
      next.status = 'failed';
      delete next.pause;
    } else if (next.pause) next.status = 'paused';
    else if (!next.ready.length) next.status = 'succeeded';
    return { run: next };
  }

  const graph = new StateGraph(state).addNode('gate', gate).addNode('collect', collect);
  // Dynamic node names are known only after validating the submitted definition.
  const dynamic = graph as StateGraph<typeof state, GraphState, typeof state.Update, string>;
  for (const node of nodes) {
    dynamic.addNode(key(node.id), async ({ run }: GraphState) => ({
      results: { [node.id]: await execute(node, run, capabilities, access) },
    }));
    dynamic.addEdge(key(node.id), 'collect');
  }
  dynamic.addEdge(START, 'gate');
  dynamic.addConditionalEdges('gate', ({ run }: GraphState) =>
    run.status === 'running' ? run.ready.map(key) : END, [...nodes.map(n => key(n.id)), END]);
  dynamic.addEdge('collect', 'gate');
  const result = await dynamic.compile().invoke({ run: initial }, { recursionLimit: 610, maxConcurrency: 8 });
  return result.run;
}
