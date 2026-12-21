import { Body, Controller, ForbiddenException, Get, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AccessControlService } from '../access/access-control.service';
import type { AgentRunAccess } from '../contracts';
import { validateDefinition } from './definition';
import { WorkflowService, type RunRequest, type ResumeRequest } from './workflow.service';
import type { WorkflowDefinition } from './workflow.types';

@Controller('api/ai/workflows')
export class WorkflowController {
  constructor(private readonly service: WorkflowService, private readonly accessControl: AccessControlService) {}

  private async access(request: Request): Promise<AgentRunAccess> {
    const access = request.agentRunAccess;
    if (access?.admin) return access;
    if (!access && await this.accessControl.isLocalAdminBypassAllowed(request)) {
      return { admin: true, ragRead: true, approve: true };
    }
    throw new ForbiddenException('工作流编排需要管理员权限');
  }

  private async reviewer(request: Request): Promise<AgentRunAccess> {
    const access = request.agentRunAccess;
    return access?.approve && access.scope ? access : this.access(request);
  }

  @Get()
  async list(@Req() req: Request) {
    return { success: true, data: await this.service.list(await this.access(req)) };
  }

  @Post('import')
  async importDraft(@Body() body: { definition: WorkflowDefinition }, @Req() req: Request) {
    await this.access(req);
    validateDefinition(body?.definition, 'draft');
    return { success: true };
  }

  @Get('paused')
  async pending(@Req() req: Request) {
    return { success: true, data: await this.service.pending(await this.reviewer(req)) };
  }

  @Get('runs/:id')
  async getRun(@Param('id') id: string, @Req() req: Request) {
    return { success: true, data: await this.service.getRun(id, await this.access(req)) };
  }

  @Post('runs/:id/resume')
  async resume(@Param('id') id: string, @Body() body: ResumeRequest, @Req() req: Request) {
    return { success: true, data: await this.service.resume(id, body, await this.reviewer(req)) };
  }

  @Get(':id')
  async get(@Param('id') id: string, @Req() req: Request) {
    return { success: true, data: await this.service.get(id, await this.access(req)) };
  }

  @Post(':id/draft')
  async save(@Param('id') id: string, @Body() body: { revision: number; definition: WorkflowDefinition }, @Req() req: Request) {
    return { success: true, data: await this.service.update(id, 'save', body, await this.access(req)) };
  }

  @Post(':id/publish')
  async publish(@Param('id') id: string, @Body() body: { revision: number }, @Req() req: Request) {
    return { success: true, data: await this.service.update(id, 'publish', body, await this.access(req)) };
  }

  @Post(':id/rollback')
  async rollback(@Param('id') id: string, @Body() body: { revision: number; version: number }, @Req() req: Request) {
    return { success: true, data: await this.service.update(id, 'rollback', body, await this.access(req)) };
  }

  @Post(':id/validate')
  async validate(@Param('id') id: string, @Body() body: { definition: WorkflowDefinition }, @Req() req: Request) {
    this.service.validate(body?.definition, await this.access(req));
    return { success: true, data: { id } };
  }

  @Post(':id/debug')
  async debug(@Param('id') id: string, @Body() body: RunRequest, @Req() req: Request) {
    return { success: true, data: await this.service.start(id, true, body, await this.access(req)) };
  }

  @Post(':id/run')
  async run(@Param('id') id: string, @Body() body: RunRequest, @Req() req: Request) {
    return { success: true, data: await this.service.start(id, false, body, await this.access(req)) };
  }
}
