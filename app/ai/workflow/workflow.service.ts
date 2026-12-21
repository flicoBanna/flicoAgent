import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigService } from '../../config/config.service';
import type { AgentRunAccess } from '../contracts';
import { withFileLock } from '../store/internal/file-lock';
import { WorkflowCapabilities } from './capabilities.service';
import { check, checkJson, identifier, validateDefinition } from './definition';
import { runGraph } from './workflow.graph';
import type { WorkflowDefinition, WorkflowDocument, WorkflowState } from './workflow.types';

export interface RunRequest {
  input?: unknown;
  definition?: WorkflowDefinition;
  single?: string;
  vars?: Record<string, unknown>;
}

export interface ResumeRequest {
  pauseId: string;
  approved?: boolean;
}

type StoredRun = WorkflowState & { owner: string };

async function read<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function write(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

async function list<T, R>(dir: string, summarize: (item: T) => R | undefined): Promise<R[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  // Keep only the summaries, even for workflows with many published snapshots.
  const items: R[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const item = await read<T>(join(dir, name));
    if (!item) continue;
    const entry = summarize(item);
    if (entry !== undefined) items.push(entry);
  }
  return items;
}

function owner(access: AgentRunAccess): string {
  return JSON.stringify([access.userId ?? null, access.keyId ?? null]);
}

function summary(doc: WorkflowDocument) {
  const active = doc.versions.find(v => v.version === doc.published);
  return {
    id: doc.id, name: doc.draft.name, revision: doc.revision, published: doc.published,
    updatedAt: doc.updatedAt, nodeCount: doc.draft.nodes.length,
    hasChanges: !!active && !isDeepStrictEqual(active.definition, doc.draft),
  };
}

@Injectable()
export class WorkflowService {
  constructor(private readonly config: ConfigService, private readonly capabilities: WorkflowCapabilities) {}

  private dir(access: AgentRunAccess, kind: 'definitions' | 'paused' | 'runs'): string {
    const tenant = createHash('sha256').update(JSON.stringify(access.scope ?? null)).digest('hex');
    return resolve(this.config.get<string>('ai.workflows.path') || 'data/workflows', tenant, kind);
  }

  async list(access: AgentRunAccess) {
    const documents = await list(this.dir(access, 'definitions'), summary);
    return documents.sort((a, b) =>
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
  }

  async get(id: string, access: AgentRunAccess) {
    const doc = await read<WorkflowDocument>(join(this.dir(access, 'definitions'), identifier(id) + '.json'));
    if (!doc) throw new NotFoundException('工作流不存在');
    return doc;
  }

  validate(definition: WorkflowDefinition, access: AgentRunAccess, single?: string) {
    validateDefinition(definition, single === undefined ? 'full' : 'single', single);
    for (const node of definition.nodes) {
      if (!single || node.id === single) this.capabilities.validate(node, access);
    }
  }

  async update(
    id: string, action: 'save' | 'publish' | 'rollback',
    body: { revision: number; definition?: WorkflowDefinition; version?: number }, access: AgentRunAccess,
  ): Promise<WorkflowDocument> {
    check(identifier(id).toLowerCase() !== 'paused', '该工作流 ID 已保留');
    const path = join(this.dir(access, 'definitions'), id + '.json');
    return withFileLock(path + '.lock', async () => {
      const current = await read<WorkflowDocument>(path);
      if (body?.revision !== (current?.revision ?? 0)) throw new ConflictException('版本已变化，请重新加载再编辑');
      if (!current && action !== 'save') throw new NotFoundException('请先保存草稿');
      const doc = current ?? { id, revision: 0, versions: [], draft: body.definition! } as WorkflowDocument;
      if (action === 'save') {
        validateDefinition(body.definition!, 'draft');
        doc.draft = body.definition!;
      } else if (action === 'publish') {
        this.validate(doc.draft, access);
        doc.published = doc.versions.length + 1;
        doc.versions.push({ version: doc.published, createdAt: new Date().toISOString(), definition: doc.draft });
      } else {
        const version = doc.versions.find(v => v.version === body.version);
        check(version, '发布版本不存在');
        this.validate(version.definition, access);
        doc.published = version.version;
      }
      doc.updatedAt = new Date().toISOString();
      doc.revision += 1;
      await write(path, doc);
      return doc;
    });
  }

  async start(id: string, debug: boolean, body: RunRequest, access: AgentRunAccess) {
    identifier(id);
    const doc = debug ? undefined : await this.get(id, access);
    const version = doc?.published;
    const definition = debug ? body?.definition : doc?.versions.find(v => v.version === version)?.definition;
    check(definition, debug ? '需要调试定义' : '工作流尚未发布');
    const single = debug ? body?.single : undefined;
    this.validate(definition, access, single);
    const input = body?.input ?? null;
    const vars = single ? body?.vars ?? {} : {};
    check(vars && typeof vars === 'object' && !Array.isArray(vars), '模拟变量应为 JSON 对象');
    checkJson(input);
    checkJson(vars);
    const run: StoredRun = {
      id: 'r' + randomUUID(), workflowId: id, owner: owner(access), version, definition, debug, single,
      createdAt: new Date().toISOString(), input, vars, steps: [], loops: {}, children: {}, decisions: [],
      status: 'running', ready: [single ?? definition.nodes.find(n => n.type === 'start')!.id], passed: [],
    };
    return this.execute(run, access);
  }

  private async execute(run: StoredRun, access: AgentRunAccess) {
    const result = await runGraph(run, this.capabilities, access);
    const stored = { ...result, owner: run.owner };
    const path = join(this.dir(access, result.pause ? 'paused' : 'runs'), run.id + '.json');
    await write(path, stored);
    return this.publicRun(stored);
  }

  private publicRun(run: StoredRun) {
    const { owner: _owner, passed: _passed, ready: _ready, loops: _loops, children: _children, fork: _fork, ...data } = run;
    return data;
  }

  async getRun(id: string, access: AgentRunAccess) {
    const file = identifier(id) + '.json';
    const run = await read<StoredRun>(join(this.dir(access, 'paused'), file))
      ?? await read<StoredRun>(join(this.dir(access, 'runs'), file));
    if (!run || run.owner !== owner(access)) throw new NotFoundException('找不到运行记录');
    return this.publicRun(run);
  }

  async pending(access: AgentRunAccess) {
    const mine = (run: StoredRun) => access.admin === true && run.owner === owner(access);
    return list(this.dir(access, 'paused'), (run: StoredRun) => {
      const pause = run.pause;
      if (!pause || (!mine(run) && !(pause.kind === 'approval' && access.approve))) return undefined;
      const node = run.definition.nodes.find(n => n.id === pause.nodeId)!;
      return {
        id: run.id, name: run.definition.name, workflowId: run.workflowId, createdAt: run.createdAt,
        mine: mine(run), pause,
        node: { id: node.id, type: node.type, label: node.label, resource: node.resource },
      };
    });
  }

  async resume(id: string, body: ResumeRequest, access: AgentRunAccess) {
    const file = identifier(id) + '.json';
    const path = join(this.dir(access, 'paused'), file);
    const claim = await withFileLock(path + '.lock', async () => {
      const run = await read<StoredRun>(path);
      const pause = run?.pause;
      if (!run || !pause || pause.id !== body?.pauseId) throw new ConflictException('暂停已处理或不存在');
      const claimed = join(this.dir(access, 'runs'), file);
      await mkdir(dirname(claimed), { recursive: true });
      const mine = access.admin === true && run.owner === owner(access);
      if (pause.kind === 'approval') {
        if (!access.approve) throw new ForbiddenException('需要 approve 审批权限');
        check(typeof body.approved === 'boolean', '请明确通过或拒绝');
        run.decisions.push({
          nodeId: pause.nodeId, approved: body.approved, by: access.userId || access.keyId || 'local',
          at: new Date().toISOString(),
        });
        if (!body.approved) {
          run.status = 'rejected';
          delete run.pause;
          await write(path, run);
          await rename(path, claimed);
          return mine ? this.publicRun(run) : { status: 'rejected' };
        }
      } else if (!mine) throw new ForbiddenException('仅发起人可继续运行');
      run.passed.push(pause.kind + ':' + pause.nodeId);
      if (!mine) {
        // Approval grants only this step. Continue later with the initiator's fresh permissions.
        run.pause = { ...pause, id: randomUUID(), kind: 'approved' };
        await write(path, run);
        return { status: 'approved' };
      }
      this.validate(run.definition, access, run.single);
      delete run.pause;
      run.status = 'running';
      // Claim before invocation so a duplicate request cannot replay a side effect.
      await rename(path, claimed);
      await write(claimed, run);
      return { resume: run };
    });
    return 'resume' in claim && claim.resume ? this.execute(claim.resume, access) : claim;
  }
}
