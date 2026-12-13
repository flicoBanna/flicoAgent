import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withFileLock } from '../../store/internal/file-lock';
import type { RagRebuildJob } from '../retriever.service';

export interface InternalRebuildJob {
  job: RagRebuildJob;
  ownerScope?: string;
  dir?: string;
  attempt?: string;
  docMetadata: Map<string, Record<string, unknown>>;
  docChunkCounts: Map<string, number>;
}

const memory = new WeakMap<object, Map<string, InternalRebuildJob>>();
const validId = /^[a-f0-9-]{36}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** 同步提交和查询保持原 SDK 契约。共享目录只存任务快照，原文与向量仍由各自驱动管理。 */
export class RebuildJobs {
  private readonly directory?: string;
  private readonly entries: Map<string, InternalRebuildJob>;

  constructor(store: object, root: string, directory?: string) {
    this.entries = memory.get(store) ?? new Map();
    memory.set(store, this.entries);
    if (directory) this.directory = resolve(directory, createHash('sha256').update(root).digest('hex'));
  }

  get persistent(): boolean { return Boolean(this.directory); }

  get(id: string): InternalRebuildJob | undefined {
    if (!validId.test(id)) return undefined;
    if (!this.directory) return this.entries.get(id);
    try {
      const data = JSON.parse(readFileSync(join(this.directory, id + '.json'), 'utf8'));
      if (data.job.jobId !== id) throw new Error('Invalid rebuild job identity');
      return { ...data, docMetadata: new Map(data.docMetadata), docChunkCounts: new Map(data.docChunkCounts) };
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  list(): InternalRebuildJob[] {
    if (!this.directory) return [...this.entries.values()];
    let files: string[];
    try {
      files = readdirSync(this.directory);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    return files.filter(file => file.endsWith('.json')).map(file => this.get(file.slice(0, -5)))
      .filter((entry): entry is InternalRebuildJob => Boolean(entry));
  }

  save(entry: InternalRebuildJob): void {
    const { job } = entry;
    if (!this.directory) {
      this.entries.set(job.jobId, entry);
      return;
    }
    mkdirSync(this.directory, { recursive: true });
    const target = join(this.directory, job.jobId + '.json');
    const temp = target + '.' + randomUUID() + '.tmp';
    const metadata = job.result ? [...entry.docMetadata]
      : job.currentDocId ? [[job.currentDocId, entry.docMetadata.get(job.currentDocId) ?? {}]] : [];
    writeFileSync(temp, JSON.stringify({
      ...entry, docMetadata: metadata, docChunkCounts: job.result ? [...entry.docChunkCounts] : [],
    }), { mode: 0o600 });
    renameSync(temp, target);
  }

  prune(): void {
    const finished = this.list().filter(entry => entry.job.finishedAt)
      .sort((a, b) => b.job.finishedAt!.localeCompare(a.job.finishedAt!));
    for (const { job } of finished.slice(20)) {
      if (!this.directory) this.entries.delete(job.jobId);
      else {
        try { unlinkSync(join(this.directory, job.jobId + '.json')); }
        catch (error) { if (!missing(error)) throw error; }
      }
    }
  }

  isRecoverable(job: RagRebuildJob): boolean {
    if (!this.directory || job.finishedAt || Date.now() - Date.parse(job.updatedAt) < 30_000) return false;
    try {
      return Date.now() - statSync(join(this.directory, job.jobId + '.lock')).mtimeMs > 30_000;
    } catch (error) {
      if (missing(error)) return true;
      throw error;
    }
  }

  async claim(id: string, execute: (entry: InternalRebuildJob) => Promise<void>): Promise<void> {
    const run = async () => {
      const entry = this.get(id);
      if (!entry || entry.job.finishedAt) return;
      entry.attempt = randomUUID();
      await execute(entry);
      this.prune();
    };
    if (!this.directory) return run();
    await withFileLock(join(this.directory, id + '.lock'), run, { lockTimeoutMs: 500 });
  }
}
