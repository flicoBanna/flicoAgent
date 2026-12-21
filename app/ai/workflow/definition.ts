import { BadRequestException } from '@nestjs/common';
import { nodeTypes, operators, WorkflowDefinition, WorkflowNode } from './workflow.types';

const unsafe = new Set(['constructor', 'prototype', '__proto__']);
const variable = /^[a-zA-Z][\w-]{0,63}$/;
const expression = /{{\s*((?:input|vars)(?:\.[\w-]+)*)\s*}}/g;

export function check(value: unknown, message: string): asserts value {
  if (!value) throw new BadRequestException(message);
}

export function identifier(value: unknown): string {
  check(typeof value === 'string' && variable.test(value) && !unsafe.has(value) && !Object.hasOwn(Object.prototype, value), '标识符需以字母开头，最多 64 个字母、数字、下划线或短横线');
  return value;
}

function fields(item: unknown, keys: string[]): void {
  check(item && typeof item === 'object' && !Array.isArray(item), '需要 JSON 对象');
  for (const key of Object.keys(item)) check(keys.includes(key), '不支持的字段 ' + key);
}

export function checkJson(value: unknown, max = 128 * 1024, template = false): void {
  function visit(item: unknown, depth: number): void {
    check(depth <= 24, 'JSON 嵌套过深');
    if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        check(!unsafe.has(key), '不允许的属性 ' + key);
        visit(child, depth + 1);
      }
    } else {
      check(item === null || ['string', 'boolean'].includes(typeof item) || Number.isFinite(item), '需要有效的 JSON 值');
      if (template && typeof item === 'string') {
        const rest = item.replace(expression, (_, path: string) => {
          check(!path.split('.').some(key => unsafe.has(key)), '不允许的变量路径');
          return '';
        });
        check(!rest.includes('{{'), '变量格式应为 {{input}} 或 {{vars.变量名}}');
      }
    }
  }
  visit(value, 0);
  check(Buffer.byteLength(JSON.stringify(value)) <= max, 'JSON 超出大小限制');
}

/** Exact references preserve JSON types. Embedded references only render text, never code. */
export function resolveInput(template: unknown, context: { input: unknown; vars: Record<string, unknown> }): unknown {
  let budget = 128 * 1024;
  function lookup(path: string): unknown {
    let current: unknown = { input: context.input, vars: context.vars };
    for (const key of path.split('.')) {
      check(!unsafe.has(key) && current != null && Object.hasOwn(current, key), '变量不存在 ' + path);
      current = (current as Record<string, unknown>)[key];
    }
    budget -= Buffer.byteLength(JSON.stringify(current));
    check(budget >= 0, '映射结果过大');
    return current;
  }
  function map(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(map);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, map(value)]));
    }
    if (typeof item !== 'string') return item;
    const exact = item.match(/^{{\s*([\w.-]+)\s*}}$/);
    if (exact) return structuredClone(lookup(exact[1]));
    return item.replace(expression, (_, path: string) => {
      const value = lookup(path);
      return typeof value === 'string' ? value : JSON.stringify(value);
    });
  }
  const result = map(template);
  checkJson(result);
  return result;
}

export function validateDefinition(definition: WorkflowDefinition, mode: 'draft' | 'full' | 'single' = 'full', single?: string): void {
  checkJson(definition, 256 * 1024);
  fields(definition, ['name', 'nodes', 'edges']);
  const { name, nodes, edges } = definition;
  check(typeof name === 'string' && name.trim() && name.length <= 80, '工作流名称长度应为 1 到 80');
  check(Array.isArray(nodes) && nodes.length <= 64 && Array.isArray(edges) && edges.length <= 128, '最多 64 个节点、128 条连线');
  const index = new Map<string, WorkflowNode>();
  const outputs = new Set<string>();
  for (const node of nodes) {
    fields(node, ['id', 'type', 'position', 'label', 'input', 'output', 'resource', 'breakpoint', 'topK', 'operator', 'compare', 'iterations', 'join']);
    const id = identifier(node.id);
    check(!index.has(id), '重复节点 ' + id);
    index.set(id, node);
    check(nodeTypes.includes(node.type), id + ' 未注册的节点类型');
    fields(node.position, ['x', 'y']);
    check([node.position.x, node.position.y].every(n => Number.isFinite(n) && Math.abs(n) <= 100000), id + ' 坐标无效');
    check(node.label === undefined || (typeof node.label === 'string' && node.label.length <= 80), id + ' 名称无效');
    check(node.breakpoint === undefined || typeof node.breakpoint === 'boolean', id + ' 断点无效');
    check(node.resource === undefined || (typeof node.resource === 'string' && node.resource.length <= 200), id + ' 资源名称无效');
    if (node.input !== undefined) checkJson(node.input, 65536, true);
    if (node.compare !== undefined) checkJson(node.compare, 65536, true);
    if (node.join !== undefined) identifier(node.join);
    const output = identifier(node.output ?? id);
    if (mode === 'full') check(!outputs.has(output), '输出变量重名 ' + output);
    outputs.add(output);
    if (node.type === 'knowledge') check(Number.isInteger(node.topK ?? 5) && (node.topK ?? 5) >= 1 && (node.topK ?? 5) <= 100, id + ' topK 应为 1 到 100');
    if (node.type === 'loop') check(Number.isInteger(node.iterations) && node.iterations! >= 1 && node.iterations! <= 20, id + ' 循环次数应为 1 到 20');
    if (node.type === 'condition') check(node.operator && operators.includes(node.operator) && (node.operator === 'truthy' || node.compare !== undefined), id + ' 条件不完整');
  }
  if (mode === 'single') check(index.has(identifier(single)), '找不到要调试的节点');
  for (const edge of edges) {
    fields(edge, ['source', 'target', 'port']);
    check(index.has(edge.source) && index.has(edge.target) && edge.source !== edge.target, '连线端点无效');
    check(edge.port === undefined || ['true', 'false', 'body', 'done'].includes(edge.port), '无效端口');
  }
  if (mode !== 'full') return;

  for (const node of nodes) {
    const serialized = JSON.stringify([node.input, node.compare]);
    for (const match of serialized.matchAll(expression)) {
      const [root, key] = match[1].split('.');
      if (root === 'vars' && key) check(outputs.has(key), node.id + ' 引用了未知输出变量 ' + key);
    }
  }
  const starts = nodes.filter(n => n.type === 'start');
  check(starts.length === 1, '需要且只能有一个开始节点');
  const outgoing = (id: string) => edges.filter(e => e.source === id);
  for (const node of nodes) {
    const out = outgoing(node.id);
    const ports = node.type === 'condition' ? ['true', 'false'] : node.type === 'loop' ? ['body', 'done'] : [];
    if (ports.length) {
      check(out.length === 2 && ports.every(p => out.some(e => e.port === p)), node.id + ' 需要连接两个分支');
    } else {
      const countOk = node.type === 'parallel' ? out.length >= 2 && out.length <= 8 : out.length === (node.type === 'end' ? 0 : 1);
      check(countOk && out.every(e => !e.port) && new Set(out.map(e => e.target)).size === out.length, node.id + ' 出线数量或端口无效');
    }
  }
  check(!edges.some(e => e.target === starts[0].id), '不能连回开始节点');

  function walk(id: string, stop?: string, seen = new Set<string>()): Set<string> {
    if (seen.has(id) || id === stop) return seen;
    seen.add(id);
    for (const edge of outgoing(id)) walk(edge.target, stop, seen);
    return seen;
  }
  check(walk(starts[0].id).size === nodes.length, '存在从开始节点无法到达的节点');
  // Only a bounded loop's body edge can create a cycle.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visited.has(id)) return;
    check(!visiting.has(id), '循环必须通过循环节点的循环体端口 ' + id);
    visiting.add(id);
    for (const edge of outgoing(id)) if (edge.port !== 'body') visit(edge.target);
    visiting.delete(id);
    visited.add(id);
  }
  for (const node of nodes) {
    visit(node.id);
    if (node.type === 'loop') {
      const body = outgoing(node.id).find(e => e.port === 'body')!;
      check(walk(body.target).has(node.id), node.id + ' 循环体需要连回循环节点');
    }
    if (node.type !== 'parallel') continue;
    check(node.join && node.join !== node.id && index.has(node.join), node.id + ' 请选择汇合节点');
    const taken = new Set<string>();
    for (const edge of outgoing(node.id)) {
      const branch = walk(edge.target, node.join);
      check(branch.size && [...branch].some(id => outgoing(id).some(e => e.target === node.join)), node.id + ' 各分支均需通往汇合节点');
      for (const id of branch) {
        check(!taken.has(id) && !['end', 'parallel'].includes(index.get(id)!.type), node.id + ' 并行分支需独立，不能提前结束或嵌套并行');
        taken.add(id);
      }
    }
  }
}
