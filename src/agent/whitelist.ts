import type { ObservabilityBus } from '../observability/bus.js';
import type { ParsedChatInboundEvent } from './inbound.js';

export const DEFAULT_WHITELIST_REFRESH_MS = 5 * 60 * 1000;

export type WhitelistTokenSource = 'socket' | 'openapi_fallback' | null;

export interface WhitelistSnapshot {
  enabled: boolean;
  synced: boolean;
  followerCount: number;
  channelCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  tokenSource: WhitelistTokenSource;
}

export interface WhitelistSyncContext {
  openApiBaseUrl: string;
  appid: string;
  appsecret: string;
  socketAccessToken: string | null;
  correlationId?: string;
}

interface ParsedWhitelistPayload {
  followers: Set<string>;
  channels: Set<string>;
}

/**
 * 助理可见范围白名单同步与准入管理器
 * - 优先使用长连接下发 token 请求 GET /v1/app/followersandchannels
 * - 缺失或失效时自动回退 GET /v1/token（grant_type=client_credential）
 * - 首次同步成功前严格默认拒绝（fail-closed）
 * - 支持每 5 分钟定时刷新与基于注入时钟的过期检测
 */
export class VisibilityWhitelistManager {
  private readonly observability: ObservabilityBus;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;

  private followers = new Set<string>();
  private channels = new Set<string>();
  private synced = false;
  private lastSyncedAtMs: number | null = null;
  private lastError: string | null = null;
  private tokenSource: WhitelistTokenSource = null;

  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightSync: Promise<void> | null = null;

  constructor(options: {
    observability: ObservabilityBus;
    now?: () => number;
    refreshIntervalMs?: number;
  }) {
    this.observability = options.observability;
    this.now = options.now ?? (() => Date.now());
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_WHITELIST_REFRESH_MS;
  }

  getSnapshot(enabled: boolean): WhitelistSnapshot {
    return {
      enabled,
      synced: this.synced,
      followerCount: this.followers.size,
      channelCount: this.channels.size,
      lastSyncedAt: this.lastSyncedAtMs !== null ? new Date(this.lastSyncedAtMs).toISOString() : null,
      lastError: this.lastError,
      tokenSource: this.tokenSource,
    };
  }

  isSynced(): boolean {
    return this.synced;
  }

  isStale(): boolean {
    if (this.lastSyncedAtMs === null) {
      return false;
    }
    return this.now() - this.lastSyncedAtMs >= this.refreshIntervalMs;
  }

  isAllowed(event: ParsedChatInboundEvent): boolean {
    // 首次同步成功前默认拒绝（fail-closed）
    if (!this.synced) {
      return false;
    }
    if (event.chatType === 'group') {
      return Boolean(event.channelId && this.channels.has(event.channelId));
    }
    if (this.followers.has(event.senderId)) {
      return true;
    }
    if (event.openId && this.followers.has(event.openId)) {
      return true;
    }
    if (event.accountId && this.followers.has(event.accountId)) {
      return true;
    }
    return false;
  }

  startAutoRefresh(triggerSync: () => Promise<void>): void {
    this.stopAutoRefresh();
    this.refreshTimer = setInterval(() => {
      void triggerSync();
    }, this.refreshIntervalMs);
    this.refreshTimer.unref?.();
  }

  stopAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  reset(): void {
    this.stopAutoRefresh();
    this.followers.clear();
    this.channels.clear();
    this.synced = false;
    this.lastSyncedAtMs = null;
    this.lastError = null;
    this.tokenSource = null;
  }

  async sync(ctx: WhitelistSyncContext): Promise<void> {
    if (this.inFlightSync) {
      return this.inFlightSync;
    }
    const task = this.performSync(ctx).finally(() => {
      if (this.inFlightSync === task) {
        this.inFlightSync = null;
      }
    });
    this.inFlightSync = task;
    return task;
  }

  private async performSync(ctx: WhitelistSyncContext): Promise<void> {
    const baseUrl = ctx.openApiBaseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      this.lastError = 'OpenAPI base URL is not configured';
      this.observability.record({
        type: 'system',
        summary: `可见范围白名单同步失败：${this.lastError}`,
        correlationId: ctx.correlationId,
        payload: { ok: false, error: this.lastError },
      });
      return;
    }

    const socketToken = ctx.socketAccessToken?.trim() || null;
    let firstError: string | null = null;

    if (socketToken) {
      try {
        const result = await this.fetchFollowersAndChannels(baseUrl, socketToken);
        this.applySuccess(result, 'socket', ctx.correlationId);
        return;
      } catch (error) {
        firstError = error instanceof Error ? error.message : String(error);
      }
    }

    // 长连接 token 缺失或请求失败时，回退开放平台 GET /v1/token
    try {
      const fallbackToken = await this.fetchFallbackToken(baseUrl, ctx.appid, ctx.appsecret);
      const result = await this.fetchFollowersAndChannels(baseUrl, fallbackToken);
      this.applySuccess(result, 'openapi_fallback', ctx.correlationId, firstError);
    } catch (error) {
      const fallbackErr = error instanceof Error ? error.message : String(error);
      this.lastError = firstError
        ? `socket token failed (${firstError}); /v1/token fallback failed (${fallbackErr})`
        : fallbackErr;
      this.observability.record({
        type: 'system',
        summary: `可见范围白名单同步失败：${this.lastError}`,
        correlationId: ctx.correlationId,
        payload: {
          ok: false,
          synced: this.synced,
          error: this.lastError,
        },
      });
    }
  }

  private applySuccess(
    parsed: ParsedWhitelistPayload,
    source: Exclude<WhitelistTokenSource, null>,
    correlationId?: string,
    socketFallbackReason?: string | null,
  ): void {
    this.followers = parsed.followers;
    this.channels = parsed.channels;
    this.synced = true;
    this.lastSyncedAtMs = this.now();
    this.lastError = null;
    this.tokenSource = source;

    this.observability.record({
      type: 'system',
      summary: `可见范围白名单同步成功（单聊成员 ${this.followers.size}，群聊 ${this.channels.size}，令牌来源 ${source === 'socket' ? '长连接' : '/v1/token 回退'}）`,
      correlationId,
      payload: {
        ok: true,
        followerCount: this.followers.size,
        channelCount: this.channels.size,
        tokenSource: source,
        socketFallbackReason: socketFallbackReason ?? null,
        lastSyncedAt: new Date(this.lastSyncedAtMs).toISOString(),
      },
    });
  }

  private async fetchFallbackToken(
    baseUrl: string,
    appid: string,
    appsecret: string,
  ): Promise<string> {
    if (!appid.trim() || !appsecret.trim()) {
      throw new Error('Missing assistant appid or appsecret for /v1/token fallback');
    }
    const url = new URL(`${baseUrl}/v1/token`);
    url.searchParams.set('grant_type', 'client_credential');
    url.searchParams.set('appid', appid.trim());
    url.searchParams.set('secret', appsecret.trim());

    const response = await fetch(url);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`/v1/token HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const body = parseJsonObject(text, '/v1/token');
    assertNoBusinessError(body, '/v1/token');

    const nested = asRecord(body.data);
    const token =
      asNonEmptyString(body.access_token) ??
      asNonEmptyString(nested?.access_token);
    if (!token) {
      throw new Error('/v1/token response missing access_token');
    }
    return token;
  }

  private async fetchFollowersAndChannels(
    baseUrl: string,
    accessToken: string,
  ): Promise<ParsedWhitelistPayload> {
    const url = new URL(`${baseUrl}/v1/app/followersandchannels`);
    url.searchParams.set('access_token', accessToken);

    const response = await fetch(url);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`/v1/app/followersandchannels HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const body = parseJsonObject(text, '/v1/app/followersandchannels');
    assertNoBusinessError(body, '/v1/app/followersandchannels');

    const root = asRecord(body.data) ?? body;
    const followers = extractIdSet(
      [
        root.followers,
        root.open_ids,
        root.openIds,
        root.users,
        root.accounts,
        body.followers,
        body.open_ids,
      ],
      ['open_id', 'openid', 'account_id', 'accountId', 'user_id', 'id'],
    );
    const channels = extractIdSet(
      [root.channels, root.channel_ids, root.channelIds, body.channels, body.channel_ids],
      ['channel_id', 'channelId', 'id'],
    );

    return { followers, channels };
  }
}

function parseJsonObject(rawText: string, endpointLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`${endpointLabel} returned invalid JSON`);
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new Error(`${endpointLabel} response is not a JSON object`);
  }
  return record;
}

function assertNoBusinessError(body: Record<string, unknown>, endpointLabel: string): void {
  const errcode = body.errcode;
  if (typeof errcode === 'number' && errcode !== 0) {
    const errmsg = asNonEmptyString(body.errmsg) ?? 'unknown error';
    throw new Error(`${endpointLabel} errcode=${errcode}: ${errmsg}`);
  }
  const code = body.code;
  if (typeof code === 'number' && code !== 0 && code !== 200) {
    const message = asNonEmptyString(body.message) ?? asNonEmptyString(body.msg) ?? 'unknown error';
    throw new Error(`${endpointLabel} code=${code}: ${message}`);
  }
}

function extractIdSet(candidates: unknown[], objectFields: string[]): Set<string> {
  const ids = new Set<string>();
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const item of candidate) {
      if (typeof item === 'string' && item.trim()) {
        ids.add(item.trim());
        continue;
      }
      const record = asRecord(item);
      if (!record) continue;
      for (const field of objectFields) {
        const val = asNonEmptyString(record[field]);
        if (val) {
          ids.add(val);
        }
      }
    }
  }
  return ids;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
