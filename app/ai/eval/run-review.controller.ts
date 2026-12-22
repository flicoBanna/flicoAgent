import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ConfigService } from '../../config/config.service';
import { LangGraphOrchestratorService, toPublicRunDetail } from '../runtime/langgraph/langgraph-orchestrator.service';
import { withFileLock } from '../store/internal/file-lock';
import { runAssertions } from './assertions';

interface Criteria {
  contains?: string;
  capability?: string;
  maxModelMs?: number;
  maxTokens?: number;
}

interface Review {
  feedback?: { rating: number; comment: string; updatedAt: string };
  evaluation?: {
    criteria: Criteria; score: number; passed: boolean; updatedAt: string;
    checks: { label: string; pass: boolean }[];
  };
}

function validateBody(body: unknown, fields: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) {
    throw new BadRequestException('无效的评测或反馈字段');
  }
}

async function read(path: string): Promise<Review> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

@Controller('api/ai/agent/runs/:runId')
export class RunReviewController {
  constructor(private readonly runtime: LangGraphOrchestratorService, private readonly config: ConfigService) {}

  private async context(id: string, req: Request) {
    const access = req.agentRunAccess;
    const run = await this.runtime.find(id, access);
    if (!run) throw new NotFoundException('运行不存在');
    if (run.status && ['queued', 'running', 'waiting_approval'].includes(run.status)) {
      throw new ConflictException('运行尚未结束');
    }
    const key = createHash('sha256').update(JSON.stringify([run.scope, access?.userId, access?.keyId, run.runId])).digest('hex');
    const path = resolve(this.config.get<string>('ai.reviewPath') || 'data/run-reviews', key + '.json');
    return { path, run: toPublicRunDetail(run) };
  }

  private async save(path: string, patch: Review) {
    await mkdir(dirname(path), { recursive: true });
    return withFileLock(path + '.lock', async () => {
      const review = { ...await read(path), ...patch };
      const temp = path + '.' + randomUUID() + '.tmp';
      await writeFile(temp, JSON.stringify(review), { mode: 0o600 });
      await rename(temp, path);
      return { success: true, data: review };
    });
  }

  @Get('feedback')
  async get(@Param('runId') id: string, @Req() req: Request) {
    const { path } = await this.context(id, req);
    return { success: true, data: await read(path) };
  }

  @Post('feedback')
  async feedback(@Param('runId') id: string, @Req() req: Request, @Body() body: { rating: number; comment?: string }) {
    validateBody(body, ['rating', 'comment']);
    const { rating, comment = '' } = body;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5 || typeof comment !== 'string' || comment.length > 1000) {
      throw new BadRequestException('评分须为 1 到 5 的整数，反馈最多 1000 字');
    }
    const { path } = await this.context(id, req);
    return this.save(path, { feedback: { rating, comment: comment.trim(), updatedAt: new Date().toISOString() } });
  }

  @Post('evaluate')
  async evaluate(@Param('runId') id: string, @Req() req: Request, @Body() criteria: Criteria) {
    validateBody(criteria, ['contains', 'capability', 'maxModelMs', 'maxTokens']);
    const { contains, capability, maxModelMs, maxTokens } = criteria;
    for (const value of [contains, capability]) {
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 200)) {
        throw new BadRequestException('关键字和能力名须为 1 到 200 个字符');
      }
    }
    for (const value of [maxModelMs, maxTokens]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new BadRequestException('上限须为正整数');
    }
    const { run, path } = await this.context(id, req);
    const checks = [
      { label: '运行成功', pass: run.status === 'succeeded' },
      { label: '输出非空', pass: runAssertions(run, { outputNotEmpty: true }).pass },
    ];
    if (contains) checks.push({ label: '输出包含关键字', pass: runAssertions(run, { outputContains: contains.trim() }).pass });
    if (capability) checks.push({ label: '执行指定能力', pass: run.steps.some(s =>
      (s.type === 'tool' || s.type === 'skill') && s.name === capability.trim() && !s.error) });
    if (maxModelMs) checks.push({ label: '模型耗时未超限', pass: (run.modelDurationMs ?? Infinity) <= maxModelMs });
    if (maxTokens) checks.push({ label: 'Token 用量未超限', pass: (run.usage?.totalTokens ?? Infinity) <= maxTokens });
    const count = checks.filter(c => c.pass).length;
    return this.save(path, { evaluation: {
      criteria, checks, score: Math.round(100 * count / checks.length),
      passed: count === checks.length, updatedAt: new Date().toISOString(),
    } });
  }
}
