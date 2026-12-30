import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { AccessControlService } from '../../ai/access/access-control.service';
import { NonceStore, resolveNonceStore } from '../../ai/access/nonce-store';
import { agentRequestSignature } from '../../ai/access/request-signature';
import type { AgentRunAccess } from '../../ai/contracts';
import { loadMcpServerConfig } from '../../ai/mcp/internal/load-mcp-config';
import type { AgentAccessOptions } from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
import { DatabaseProvider } from '../../extend/database.provider';

const agentRoute = /^\/api\/ai\/(?:agent\/(?:run(?:\/stream)?|runs(?:\/[^/]+(?:\/(?:events|cancel|approval|feedback|evaluate))?)?|list|graph|model-stats)|cache\/(?:stats|invalidate)|tool\/list|trace\/[^/]+(?:\/usage)?|chat(?:\/stream)?|skill\/[^/]+\/invoke|threads(?:\/[^/]+(?:\/clear)?)?|quota|observability\/(?:metrics|prometheus|spans|flush)|memory\/(?:profile(?:\/facts(?:\/[^/]+)?)?|profiles))\/?$/i;
const publicAgentConfigRoute = /^\/api\/ai\/agent\/config\/?$/i;
const ragRoute = /^\/api\/ai\/rag\/(?:documents(?:\/tags)?|rebuild(?:\/(?:async|jobs(?:\/[^/]+)?))?|preview|chunk|chunks(?:\/tags)?|tags(?:\/auto)?|tagging\/rules|wiki\/(?:pages|page))\/?$/i;
const accessRoute = /^\/api\/ai\/access(?:\/.*)?$/i;
const mcpServerRoute = /^\/api\/ai\/mcp\/?$/i;
const mcpManageRoute = /^\/api\/ai\/mcp\/(?:servers(?:\/[^/]+\/(?:ping|reconnect|refresh))?|resources(?:\/read)?|prompts(?:\/get)?)\/?$/i;
const triggerWebhookInvokeRoute = /^\/api\/ai\/triggers\/webhooks\/[^/]+\/?$/i;
const workflowRoute = /^\/api\/ai\/workflows(?:\/.*)?$/i;
const triggerManageRoute = /^\/api\/ai\/triggers(?:\/(?:executions|cron(?:\/[^/]+(?:\/fire)?)?|webhooks(?:\/[^/]+)?))?\/?$/i;
const signingWindowMs = 5 * 60 * 1000;
const REQUEST_VERIFIED = Symbol('ApiSignGuardVerified');

/** 优先解析 Authorization Bearer，再兼容 x-mcp-token 请求头。 */
function extractMcpBearerToken(request: Request): string | undefined {
  const auth = request.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  const headerToken = request.headers['x-mcp-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  return undefined;
}

/** 对令牌摘要做恒定时间比较，并构造对应的调用方权限上下文。 */
function matchMcpToken(
  token: string,
  tokens: Record<string, AgentRunAccess>,
): AgentRunAccess | null {
  const actualHash = createHash('sha256').update(token).digest();
  for (const [configuredToken, access] of Object.entries(tokens)) {
    if (!configuredToken || !access || typeof access !== 'object') continue;
    const expectedHash = createHash('sha256').update(configuredToken).digest();
    if (timingSafeEqual(actualHash, expectedHash)) {
      return {
        ...access,
        scope: access.scope || 'mcp',
      };
    }
  }
  return null;
}

/** 按接口类型选择 Agent HMAC、业务会话或 MCP 令牌鉴权，并向请求注入有效权限。 */
@Injectable()
export class ApiSignGuard implements CanActivate {
  private nonceStorePromise?: Promise<NonceStore>;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly database?: DatabaseProvider,
    @Optional() private readonly accessControl?: AccessControlService,
  ) {}

  /** 优先匹配专用鉴权路径；同一请求已校验时直接复用结果。 */
  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const request = context.switchToHttp().getRequest<RawBodyRequest<Request> & { [REQUEST_VERIFIED]?: boolean }>();
    if (request[REQUEST_VERIFIED]) {
      return true;
    }

    const ragManagement = ragRoute.test(request.path);
    const accessManagement = accessRoute.test(request.path);
    const isMcpServer = mcpServerRoute.test(request.path);
    const isMcpManage = mcpManageRoute.test(request.path);
    const isWebhookInvoke = (request.method ?? '').toUpperCase() === 'POST' && triggerWebhookInvokeRoute.test(request.path);
    const isTriggerManage = !isWebhookInvoke && triggerManageRoute.test(request.path);

    if (isWebhookInvoke) {
      const access = this.config.get<AgentAccessOptions>('ai.access');
      if (request.headers['x-agent-key-id'] !== undefined || request.headers['x-agent-nonce'] !== undefined) {
        return this.verifyAgentSignature(request, access?.keys).then(() => {
          request[REQUEST_VERIFIED] = true;
          return true;
        });
      }
      if ((access?.authorize || access?.resolveIdentity) && request.headers.s_sign !== undefined) {
        this.verifyLegacySignature(request);
        return this.authorizeSession(request, access).then((ok) => {
          if (ok) request[REQUEST_VERIFIED] = true;
          return ok;
        });
      }
      // 外部 Webhook 回调交由 TriggerService 按各 Webhook 独立 HMAC Secret 或显式 allowUnauthenticated 校验
      request[REQUEST_VERIFIED] = true;
      return true;
    }

    if (isMcpServer) {
      const mcpServerConfig = loadMcpServerConfig(this.config);
      const bearerToken = extractMcpBearerToken(request);
      const hasMcpTokens = Object.keys(mcpServerConfig.tokens).length > 0;
      if (bearerToken !== undefined) {
        const matched = matchMcpToken(bearerToken, mcpServerConfig.tokens);
        if (!matched) {
          throw new UnauthorizedException('Invalid MCP token');
        }
        request.agentRunAccess = matched;
        request[REQUEST_VERIFIED] = true;
        return true;
      }

      const access = this.config.get<AgentAccessOptions>('ai.access');
      if (request.headers['x-agent-key-id'] !== undefined || request.headers['x-agent-nonce'] !== undefined) {
        return this.verifyAgentSignature(request, access?.keys).then(() => {
          request[REQUEST_VERIFIED] = true;
          return true;
        });
      }
      if (access?.authorize || access?.resolveIdentity) {
        this.verifyLegacySignature(request);
        return this.authorizeSession(request, access).then((ok) => {
          if (ok) request[REQUEST_VERIFIED] = true;
          return ok;
        });
      }
      if (mcpServerConfig.allowUnauthenticated && !hasMcpTokens) {
        request[REQUEST_VERIFIED] = true;
        return true;
      }
      const hasStaticKeys = Boolean(access?.keys && Object.keys(access.keys).length > 0);
      if (hasMcpTokens || hasStaticKeys) {
        throw new UnauthorizedException('MCP authentication credentials required');
      }
      if (this.accessControl) {
        return this.accessControl.hasActiveDynamicKeys().then((hasDynamic) => {
          if (hasDynamic) {
            throw new UnauthorizedException('MCP authentication credentials required');
          }
          return this.verifyStandardApi(request);
        });
      }
      return this.verifyStandardApi(request);
    }

    if (publicAgentConfigRoute.test(request.path)) {
      const access = this.config.get<AgentAccessOptions>('ai.access');
      if (request.headers['x-agent-key-id'] !== undefined || request.headers['x-agent-nonce'] !== undefined) {
        return this.verifyAgentSignature(request, access?.keys).then(() => {
          request[REQUEST_VERIFIED] = true;
          return true;
        });
      }
      return this.verifyStandardApi(request);
    }

    if (ragManagement || accessManagement || isMcpManage || isTriggerManage || workflowRoute.test(request.path) || agentRoute.test(request.path)) {
      const access = this.config.get<AgentAccessOptions>('ai.access');
      if (request.headers['x-agent-key-id'] !== undefined || request.headers['x-agent-nonce'] !== undefined) {
        return this.verifyAgentSignature(request, access?.keys).then(() => {
          request[REQUEST_VERIFIED] = true;
          return true;
        });
      }
      if (access?.authorize || access?.resolveIdentity) {
        try {
          this.verifyLegacySignature(request);
        } catch (error) {
          if (ragManagement) throw new UnauthorizedException('RAG signing credentials required');
          if (accessManagement) throw new UnauthorizedException('Access signing credentials required');
          throw error;
        }
        return this.authorizeSession(request, access).then((ok) => {
          if (ok) request[REQUEST_VERIFIED] = true;
          return ok;
        });
      }
      const hasStaticKeys = Boolean(access?.keys && Object.keys(access.keys).length > 0);
      if (ragManagement || hasStaticKeys) {
        throw new UnauthorizedException('Agent signing credentials required');
      }
      if (this.accessControl) {
        return this.accessControl.hasActiveDynamicKeys().then((hasDynamic) => {
          if (hasDynamic) {
            throw new UnauthorizedException('Agent signing credentials required');
          }
          if (accessManagement) {
            this.verifyLegacySignature(request);
            request[REQUEST_VERIFIED] = true;
            return true;
          }
          return this.verifyStandardApi(request);
        });
      }
      if (accessManagement) {
        this.verifyLegacySignature(request);
        request[REQUEST_VERIFIED] = true;
        return true;
      }
    }

    return this.verifyStandardApi(request);
  }

  /** 处理普通 API 的白名单与旧版签名校验，不授予 Agent 管理权限。 */
  private verifyStandardApi(request: RawBodyRequest<Request> & { [REQUEST_VERIFIED]?: boolean }): boolean {
    if (!request.path.startsWith('/api/')) {
      return true;
    }
    const whiteList = this.config.get<string[]>('apiSignVerify.whiteList') ?? [];
    if (whiteList.includes(request.path)) {
      request[REQUEST_VERIFIED] = true;
      return true;
    }

    this.verifyLegacySignature(request);
    request[REQUEST_VERIFIED] = true;
    return true;
  }

  /** 延迟初始化并复用 nonce 存储，供 HMAC 请求防重放校验使用。 */
  private getNonceStore(): Promise<NonceStore> {
    if (!this.nonceStorePromise) {
      this.nonceStorePromise = resolveNonceStore(this.config, this.database?.knex);
    }
    return this.nonceStorePromise;
  }

  /** 校验兼容接口的旧版签名和时间窗口；该签名本身不代表业务身份。 */
  private verifyLegacySignature(request: Request): void {
    const { s_sign: sign, s_t: st } = request.headers;
    const signKey = 'klx05hb3n1c9ujp8uhxbs2ikkiowp212';
    const signature = createHash('md5').update(`${signKey}_${st}`).digest('hex').toLowerCase();
    const numericSt = typeof st === 'string' && /^\d+$/.test(st) ? Number(st) : Number.NaN;
    if (
      typeof sign !== 'string' || typeof st !== 'string' || !sign || !st ||
      !Number.isFinite(numericSt) ||
      signature !== sign.toLowerCase() || Math.abs(Date.now() - numericSt) > 600000
    ) {
      throw new HttpException({
        success: false,
        message: 'signature not correct or api timeout!!',
        code: 445,
      }, HttpStatus.OK);
    }
  }

  /** 解析业务会话权限，并叠加动态租户状态及用户、角色、部门绑定。 */
  private async authorizeSession(request: Request, config: AgentAccessOptions): Promise<boolean> {
    // 1. 优先支持既有 authorize 回调，并在携带 userId/roles/department 或动态租户策略时自动叠加动态绑定
    if (config.authorize) {
      const baseAccess = await config.authorize(request);
      if (!baseAccess?.scope) {
        throw new UnauthorizedException('Agent session is unauthorized');
      }
      if (this.accessControl) {
        const identity = config.resolveIdentity ? await config.resolveIdentity(request) : null;
        const shouldResolve = Boolean(
          identity
          || baseAccess.userId
          || baseAccess.department
          || (baseAccess.roles && baseAccess.roles.length > 0),
        );
        if (shouldResolve) {
          const resolved = await this.accessControl.resolveBusinessIdentityAccess(
            identity ?? {
              userId: baseAccess.userId,
              roles: baseAccess.roles,
              department: baseAccess.department,
              scope: baseAccess.scope,
              admin: baseAccess.admin,
            },
            baseAccess,
          );
          if (!resolved.allowed) {
            throw new ForbiddenException(`Agent session access denied (${resolved.reason})`);
          }
          request.agentRunAccess = resolved.access;
          return true;
        }
        // 即便未提供用户身份，也检查对应动态租户（scope）是否被禁用或配置了强制 ragFilter
        const snapshot = await this.accessControl.loadSnapshot();
        const scopePolicy = snapshot.scopes[baseAccess.scope];
        if (scopePolicy) {
          if (scopePolicy.enabled === false) {
            throw new ForbiddenException(`Tenant scope "${baseAccess.scope}" is disabled`);
          }
          const mergedRagFilter = scopePolicy.ragFilter
            ? { ...(baseAccess.ragFilter ?? {}), ...scopePolicy.ragFilter }
            : baseAccess.ragFilter;
          request.agentRunAccess = {
            ...baseAccess,
            ...(baseAccess.agents === undefined && scopePolicy.defaultAgents ? { agents: [...scopePolicy.defaultAgents] } : {}),
            ...(baseAccess.skills === undefined && scopePolicy.defaultSkills ? { skills: [...scopePolicy.defaultSkills] } : {}),
            ...(mergedRagFilter ? { ragFilter: mergedRagFilter } : {}),
          };
          return true;
        }
      }
      request.agentRunAccess = baseAccess;
      return true;
    }

    // 2. 纯模式 B：由 ai.access.resolveIdentity 提取业务用户身份，交由动态绑定表计算权限与配额
    if (config.resolveIdentity) {
      const identity = await config.resolveIdentity(request);
      if (!identity) {
        throw new UnauthorizedException('Agent session is unauthorized');
      }
      if (!this.accessControl) {
        if (!identity.scope) {
          throw new UnauthorizedException('Agent session is unauthorized');
        }
        request.agentRunAccess = {
          scope: identity.scope,
          ...(identity.userId ? { userId: identity.userId } : {}),
          ...(identity.roles ? { roles: identity.roles } : {}),
          ...(identity.department ? { department: identity.department } : {}),
          ...(identity.admin === true ? { admin: true } : {}),
        };
        return true;
      }
      const resolved = await this.accessControl.resolveBusinessIdentityAccess(identity);
      if (!resolved.allowed) {
        if (resolved.reason === 'unmapped') {
          throw new UnauthorizedException('Business user is not mapped to any tenant scope');
        }
        throw new ForbiddenException(`Business user access denied (${resolved.reason})`);
      }
      request.agentRunAccess = resolved.access;
      return true;
    }

    throw new UnauthorizedException('Agent session is unauthorized');
  }

  /** 解析启用的密钥，验证请求 HMAC 与时间窗口，并原子消费 nonce 防止重放。 */
  private async verifyAgentSignature(request: RawBodyRequest<Request>, keys?: AgentAccessOptions['keys']): Promise<void> {
    const { 'x-agent-key-id': keyId, 'x-agent-nonce': nonce, s_t: timestamp, s_sign: signature } = request.headers;
    const now = Date.now();
    if (typeof keyId !== 'string' || !keyId.trim()
      || typeof nonce !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(nonce)
      || typeof timestamp !== 'string' || !/^\d{13}$/.test(timestamp)
      || Math.abs(now - Number(timestamp)) > signingWindowMs
      || typeof signature !== 'string' || !/^[\da-f]{64}$/i.test(signature)
      || (!request.rawBody && (request.headers['transfer-encoding'] !== undefined
        || Number(request.headers['content-length'] ?? 0) > 0))) {
      throw new UnauthorizedException('Invalid Agent signature');
    }

    let secret: string;
    let resolvedAccess: AgentRunAccess;
    let isDynamic = false;

    if (this.accessControl) {
      const resolved = await this.accessControl.resolveApiKeyForAuth(keyId);
      if (!resolved.allowed) {
        if (resolved.reason === 'disabled' || resolved.reason === 'expired' || resolved.reason === 'scope_disabled') {
          throw new ForbiddenException(`API key "${keyId}" is unavailable (${resolved.reason})`);
        }
        throw new UnauthorizedException('Invalid Agent signature');
      }
      secret = resolved.secret;
      resolvedAccess = resolved.access;
      isDynamic = resolved.source === 'dynamic';
    } else {
      if (!keys || !Object.hasOwn(keys, keyId)) {
        throw new UnauthorizedException('Invalid Agent signature');
      }
      const key = keys[keyId];
      if (typeof key?.secret !== 'string' || !key.secret.trim()) {
        throw new UnauthorizedException('Invalid Agent signature');
      }
      secret = key.secret;
      resolvedAccess = {
        scope: key.scope || keyId,
        keyId,
        ...(key.userId ? { userId: key.userId } : {}),
        agents: key.agents,
        ...(key.skills ? { skills: key.skills } : {}),
        ...(key.ragRead === true ? { ragRead: true } : {}),
        ...(key.ingest === true ? { ingest: true } : {}),
        ...(key.approve === true ? { approve: true } : {}),
        ...(key.admin === true ? { admin: true } : {}),
        ...(key.ragFilter ? { ragFilter: key.ragFilter } : {}),
        ...(key.quota ? { quota: key.quota } : {}),
      };
    }

    const expected = agentRequestSignature(
      secret, keyId, request.method, request.originalUrl, timestamp, nonce, request.rawBody ?? '',
    );
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      throw new UnauthorizedException('Invalid Agent signature');
    }

    const nonceStore = await this.getNonceStore();
    const nonceKey = JSON.stringify([keyId, nonce]);
    const accepted = await nonceStore.consume(nonceKey, signingWindowMs * 2);
    if (!accepted) {
      throw new UnauthorizedException('Agent signature nonce was already used');
    }

    if (isDynamic) {
      this.accessControl?.touchDynamicKeyUsage(keyId);
    }

    request.agentRunAccess = resolvedAccess;
  }
}
