export const palette = {
  start: ['开始', '#45d9b4', 'M7 4l12 8-12 8z'],
  agent: ['Agent', '#9288ff', 'M4 7h16v13H4zM12 7V3m-2 0h4M8 12v2m8-2v2M1 11v5m22-5v5'],
  model: ['模型', '#72acff', 'M10 3Q10 12 2 13Q10 14 10 22Q11 14 19 13Q11 12 10 3ZM19 2v6m-3-3h6'],
  tool: ['工具', '#57c4ff', 'M14 4a6 6 0 0 0-6 8L2 18l4 4 6-6a6 6 0 0 0 8-7l-4 4-5-5z'],
  knowledge: ['知识库', '#66d2dc', 'M12 7Q6 3 2 5v14q5-2 10 1 5-3 10-1V5q-4-2-10 2v13'],
  approval: ['人工审批', '#f7b55e', 'M6 5H3v16h18V5h-3M8 3h8v5H8zM8 14l3 3 5-6'],
  map: ['变量映射', '#a5adff', 'M8 3H6v6l-3 3 3 3v6h2M16 3h2v6l3 3-3 3v6h-2M10 12h4'],
  condition: ['条件分支', '#c699ff', 'M12 3v5M5 18v-5q0-3 3-3h8q3 0 3 3v5M2 16l3 4 3-4m8 0 3 4 3-4'],
  loop: ['循环', '#e998dc', 'M3 10a9 9 0 0 1 16-4l2 3m0-6v6h-6M21 14A9 9 0 0 1 5 18l-2-3m0 6v-6h6'],
  parallel: ['并行', '#818eff', 'M12 2v4H5v12h7v4m0-16h7v12h-7M12 6v12'],
  end: ['结束', '#45d9b4', 'M12 2a10 10 0 1 0 .1 0M8 12l3 3 5-6'],
};

export const ports = { true: '是', false: '否', body: '循环体', done: '完成' };
export const operators = { gte: '≥', gt: '>', lte: '≤', lt: '<', eq: '等于', neq: '不等于', contains: '包含', truthy: '为真' };
export const format = value => JSON.stringify(value, null, 2);
export const template = name => '{{' + name + '}}';

export function example(blank = false) {
  const pos = (type, id, label, x, y, options) => ({ type, id, label, position: { x, y }, ...options });
  const link = (source, target, port) => ({ source, target, ...(port && { port }) });
  const start = pos('start', 'start', '开始', 135, 0);
  if (blank) return {
    name: '未命名工作流',
    nodes: [start, pos('end', 'end', '结束', 135, 260)],
    edges: [link('start', 'end')],
  };
  return {
    name: '订单金额审批',
    nodes: [
      start,
      pos('tool', 'amount', '计算订单金额', 135, 116, {
        resource: 'calculator',
        input: { expression: 'price * qty', variables: { price: template('input.price'), qty: template('input.qty') } },
      }),
      pos('condition', 'review', '金额达到 500 元？', 135, 232, {
        input: template('vars.amount.result'), operator: 'gte', compare: 500,
      }),
      pos('approval', 'manual', '大额订单审批', 0, 378, { input: template('vars.amount.result') }),
      pos('map', 'auto', '小额自动通过', 270, 378, { input: template('vars.amount.result') }),
      pos('end', 'end', '返回审批结果', 135, 508, {
        input: { amount: template('vars.amount.result'), manual: template('vars.review'), status: '已通过' },
      }),
    ],
    edges: [link('start', 'amount'), link('amount', 'review'), link('review', 'manual', 'true'),
      link('review', 'auto', 'false'), link('manual', 'end'), link('auto', 'end')],
  };
}

export function initialWorkflowInput(graph) {
  const amount = graph.nodes.find(n => n.type === 'tool' && n.id === 'amount' && n.resource === 'calculator');
  const variables = amount?.input?.variables;
  return variables?.price === template('input.price') && variables?.qty === template('input.qty')
    ? { price: 128, qty: 3 } : {};
}

export function toNode({ id, position, ...data }) {
  if (!Object.hasOwn(palette, data.type) || !position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    throw new Error('无效节点 ' + id);
  }
  const { input, compare, ...settings } = data;
  return { id, type: 'workflow', position, data: {
    ...settings, mapping: input === undefined ? '' : format(input),
    comparison: compare === undefined ? '' : format(compare),
  } };
}

export function toEdge({ source, target, port }) {
  const color = ['true', 'body'].includes(port) ? '#4dd5b7' : port ? '#f2b565' : '#667690';
  return {
    id: [source, port || '', target].join(':'), source, target,
    sourceHandle: port || null, type: 'default', style: { stroke: color, strokeWidth: 1.8 },
    markerEnd: { type: 'arrowclosed', width: 16, height: 16, color },
  };
}

export function definitionOf(name, nodes, edges) {
  return {
    name,
    nodes: nodes.map(({ id, position, data }) => {
      const { mapping, comparison, ...settings } = data;
      try {
        const node = { id, position, ...settings };
        if (mapping.trim()) node.input = JSON.parse(mapping);
        if (comparison.trim()) node.compare = JSON.parse(comparison);
        if (!node.output) delete node.output;
        return node;
      } catch (_) {
        throw new Error((settings.label || id) + ' 的映射或比较值需要有效的 JSON，字符串请加双引号');
      }
    }),
    edges: edges.map(({ source, target, sourceHandle }) =>
      ({ source, target, ...(sourceHandle && { port: sourceHandle }) })),
  };
}

export function newNode(type, nodes, position) {
  let id = type;
  let number = 1;
  while (nodes.some(n => n.id === id)) id = type + (++number);
  const props = {
    condition: { operator: 'truthy', compare: true },
    loop: { iterations: 3 },
    knowledge: { topK: 5 },
    tool: { resource: 'calculator', input: { expression: '1 + 2' } },
  };
  return toNode({ type, id, position, label: palette[type][0], ...props[type] });
}

export function workflowEditor(id, query = {}) {
  return { name: 'ai-studio-workflow-editor', params: { id }, query };
}

export function workflowList(items, filters, pageSize = 10) {
  const term = filters.query.trim().toLowerCase();
  const matches = items.filter(item => item.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term));
  const published = matches.filter(item => item.published);
  const drafts = matches.filter(item => !item.published);
  const changed = published.filter(item => item.hasChanges);
  const groups = { all: matches, draft: drafts, published, changed };
  const results = groups[filters.status];
  const page = Math.min(filters.page, Math.max(1, Math.ceil(results.length / pageSize)));
  return {
    counts: { all: matches.length, draft: drafts.length, published: published.length, changed: changed.length },
    page, total: results.length, rows: results.slice((page - 1) * pageSize, page * pageSize),
  };
}

export function downloadWorkflow(graph) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([format(graph)], { type: 'application/json' }));
  link.download = graph.name + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
