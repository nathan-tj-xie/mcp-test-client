import type { ChatContentPart } from '../llm/types.js';
import type { ObservabilityBus } from '../observability/bus.js';
import type { InboundContentItem, InboundFileRef } from './inbound.js';

/** 图片下载并内联为 data URL 的大小上限 */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
/** 文本类文件内联正文的大小上限 */
export const MAX_INLINE_TEXT_BYTES = 256 * 1024;

const DOWNLOAD_URL_PATH = '/team/file/message/download/url';
/** 文件级错误码：参数非法、不存在、无权限、禁止下载，均不重试也不切换令牌 */
const FILE_LEVEL_ERROR_CODES = new Set([7030001, 7030021, 7030022, 7030023]);
const RETRYABLE_ERROR_CODE = 7030024;
/**
 * 应用级权限错误：同一 appid 换哪种令牌结果都一样，不回退 /v1/token。
 * 服务端会把内部码 7030016 映射成对外码 50401（unauthorized）返回，两种都要识别。
 */
const APP_PERMISSION_ERROR_CODES = new Set([7030016, 50401]);

const ERROR_CODE_HINTS: Record<number, string> = {
  7030001: '参数非法',
  7030016: '应用未开通「获取消息文件下载地址」接口权限',
  50401: '应用未开通「获取消息文件下载地址」接口权限（服务端 7030016 映射为 50401）',
  7030021: '文件不存在或已删除',
  7030022: '无该文件访问权限',
  7030023: '发送方设置了不允许下载',
  7030024: '文件服务暂时不可用',
};

const TEXT_LIKE_CONTENT_TYPES = [
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/javascript',
  'application/x-sh',
  'application/sql',
  'application/csv',
];
const TEXT_LIKE_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml', 'log', 'ini',
  'conf', 'toml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'go',
  'rs', 'c', 'h', 'cpp', 'sh', 'sql', 'properties',
]);

export interface MessageFileContext {
  openApiBaseUrl: string;
  appid: string;
  appsecret: string;
  socketAccessToken: string | null;
  correlationId?: string;
}

export interface DownloadUrlInfo {
  downloadUrl: string;
  expireTime: number | null;
  fileId: string;
  name: string | null;
  size: number | null;
  contentType: string | null;
}

export interface ResolvedFileOutcome {
  fileId: string;
  kind: InboundFileRef['kind'];
  name: string | null;
  contentType: string | null;
  size: number | null;
  /** inlined_image / inlined_text / metadata_only / failed */
  status: 'inlined_image' | 'inlined_text' | 'metadata_only' | 'failed';
  tokenSource: 'socket' | 'openapi_fallback' | null;
  error: string | null;
  errorCode: number | null;
  durationMs: number;
}

export interface ResolvedUserContent {
  /** 无文件时为纯文本，有文件时为多模态内容块数组 */
  content: string | ChatContentPart[];
  outcomes: ResolvedFileOutcome[];
}

/** 下载链接接口返回的业务错误 */
export class MessageFileApiError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'MessageFileApiError';
  }
}

/**
 * 轻推机器人消息文件解析器
 * - 凭 file_id 调用 GET /team/file/message/download/url 换取短期下载链接，再直接 GET 下载
 * - 优先使用长连接下发的 access_token，非文件级错误时回退 /v1/token（client_credential）
 * - 7030024 退避重试一次，7030001/21/22/23 视为确定性失败
 * - 图片内联为 image_url data URL；文本类文件内联正文；其他文件仅向模型提供元信息
 */
export class MessageFileResolver {
  private readonly observability: ObservabilityBus;
  private readonly retryDelayMs: number;

  constructor(options: { observability: ObservabilityBus; retryDelayMs?: number }) {
    this.observability = options.observability;
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  /** 将入站内容块转换为发给大模型的 user content */
  async buildUserContent(
    items: InboundContentItem[],
    ctx: MessageFileContext,
  ): Promise<ResolvedUserContent> {
    const hasFiles = items.some((item) => item.type === 'file');
    if (!hasFiles) {
      return {
        content: items.map((item) => (item.type === 'text' ? item.text : '')).join('\n'),
        outcomes: [],
      };
    }

    const parts: ChatContentPart[] = [];
    const outcomes: ResolvedFileOutcome[] = [];
    for (const item of items) {
      if (item.type === 'text') {
        parts.push({ type: 'text', text: item.text });
        continue;
      }
      const { part, outcome } = await this.resolveFile(item.file, ctx);
      parts.push(part);
      outcomes.push(outcome);
      this.recordOutcome(outcome, ctx.correlationId);
    }
    return { content: parts, outcomes };
  }

  /** 换取单个文件的下载链接（含令牌回退与 7030024 退避重试） */
  async getDownloadUrl(
    fileId: string,
    ctx: MessageFileContext,
  ): Promise<{ info: DownloadUrlInfo; tokenSource: 'socket' | 'openapi_fallback' }> {
    const baseUrl = ctx.openApiBaseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      throw new MessageFileApiError('OpenAPI base URL is not configured', null);
    }

    const socketToken = ctx.socketAccessToken?.trim() || null;
    let socketError: unknown = null;
    if (socketToken) {
      try {
        const info = await this.requestWithRetry(baseUrl, socketToken, fileId);
        return { info, tokenSource: 'socket' };
      } catch (error) {
        if (
          error instanceof MessageFileApiError &&
          error.code !== null &&
          (FILE_LEVEL_ERROR_CODES.has(error.code) || APP_PERMISSION_ERROR_CODES.has(error.code))
        ) {
          throw error;
        }
        socketError = error;
      }
    }

    try {
      const token = await this.getFallbackToken(baseUrl, ctx.appid, ctx.appsecret);
      const info = await this.requestWithRetry(baseUrl, token, fileId);
      return { info, tokenSource: 'openapi_fallback' };
    } catch (error) {
      if (socketError && !(error instanceof MessageFileApiError && error.code !== null)) {
        const socketMsg = socketError instanceof Error ? socketError.message : String(socketError);
        const fallbackMsg = error instanceof Error ? error.message : String(error);
        throw new MessageFileApiError(
          `socket token failed (${socketMsg}); /v1/token fallback failed (${fallbackMsg})`,
          socketError instanceof MessageFileApiError ? socketError.code : null,
        );
      }
      throw error;
    }
  }

  private async resolveFile(
    file: InboundFileRef,
    ctx: MessageFileContext,
  ): Promise<{ part: ChatContentPart; outcome: ResolvedFileOutcome }> {
    const startedAt = Date.now();
    const base = {
      fileId: file.fileId,
      kind: file.kind,
      name: file.name,
      contentType: file.contentType,
      size: file.size,
    };
    let tokenSource: ResolvedFileOutcome['tokenSource'] = null;

    try {
      const resolved = await this.getDownloadUrl(file.fileId, ctx);
      tokenSource = resolved.tokenSource;
      const info = resolved.info;
      const name = info.name ?? file.name;
      const contentType = (info.contentType ?? file.contentType ?? '').toLowerCase() || null;
      const size = info.size ?? file.size;
      const meta = { ...base, name, contentType, size };
      const label = describeFile(name, contentType, size);
      const isImage = file.kind === 'image' || Boolean(contentType?.startsWith('image/'));

      if (isImage) {
        if (size !== null && size > MAX_INLINE_IMAGE_BYTES) {
          return this.metadataOnly(meta, tokenSource, startedAt, `[图片 ${label}，超过 ${formatBytes(MAX_INLINE_IMAGE_BYTES)} 未内联]`);
        }
        const bytes = await downloadBytes(info.downloadUrl, MAX_INLINE_IMAGE_BYTES);
        const mime = contentType?.startsWith('image/') ? contentType : guessImageMime(name);
        return {
          part: {
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` },
          },
          outcome: { ...meta, size: size ?? bytes.byteLength, status: 'inlined_image', tokenSource, error: null, errorCode: null, durationMs: Date.now() - startedAt },
        };
      }

      if (isTextLike(name, contentType)) {
        if (size !== null && size > MAX_INLINE_TEXT_BYTES) {
          return this.metadataOnly(meta, tokenSource, startedAt, `[附件 ${label}，超过 ${formatBytes(MAX_INLINE_TEXT_BYTES)} 未内联正文]`);
        }
        const bytes = await downloadBytes(info.downloadUrl, MAX_INLINE_TEXT_BYTES);
        const text = new TextDecoder('utf-8').decode(bytes);
        return {
          part: { type: 'text', text: `[附件 ${label}] 文件内容：\n${text}\n[附件 ${name ?? file.fileId} 结束]` },
          outcome: { ...meta, size: size ?? bytes.byteLength, status: 'inlined_text', tokenSource, error: null, errorCode: null, durationMs: Date.now() - startedAt },
        };
      }

      return this.metadataOnly(meta, tokenSource, startedAt, `[附件 ${label}，当前测试客户端不解析该类型文件内容]`);
    } catch (error) {
      const errorCode = error instanceof MessageFileApiError ? error.code : null;
      const message = error instanceof Error ? error.message : String(error);
      const hint = errorCode !== null ? ERROR_CODE_HINTS[errorCode] : undefined;
      const label = describeFile(file.name, file.contentType, file.size);
      const kindLabel = file.kind === 'image' ? '图片' : '附件';
      return {
        part: { type: 'text', text: `[${kindLabel} ${label} 获取失败：${hint ?? message}]` },
        outcome: { ...base, status: 'failed', tokenSource, error: message, errorCode, durationMs: Date.now() - startedAt },
      };
    }
  }

  private metadataOnly(
    meta: Omit<ResolvedFileOutcome, 'status' | 'tokenSource' | 'error' | 'errorCode' | 'durationMs'>,
    tokenSource: ResolvedFileOutcome['tokenSource'],
    startedAt: number,
    text: string,
  ): { part: ChatContentPart; outcome: ResolvedFileOutcome } {
    return {
      part: { type: 'text', text },
      outcome: { ...meta, status: 'metadata_only', tokenSource, error: null, errorCode: null, durationMs: Date.now() - startedAt },
    };
  }

  private async requestWithRetry(baseUrl: string, token: string, fileId: string): Promise<DownloadUrlInfo> {
    try {
      return await requestDownloadUrl(baseUrl, token, fileId);
    } catch (error) {
      if (error instanceof MessageFileApiError && error.code === RETRYABLE_ERROR_CODE) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
        return requestDownloadUrl(baseUrl, token, fileId);
      }
      throw error;
    }
  }

  private async getFallbackToken(baseUrl: string, appid: string, appsecret: string): Promise<string> {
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
    const nested = asRecord(body.data);
    const token = asNonEmptyString(body.access_token) ?? asNonEmptyString(nested?.access_token);
    if (!token) {
      throw new Error('/v1/token response missing access_token');
    }
    return token;
  }

  private recordOutcome(outcome: ResolvedFileOutcome, correlationId?: string): void {
    const label = outcome.name ?? outcome.fileId;
    const statusText: Record<ResolvedFileOutcome['status'], string> = {
      inlined_image: '已下载并作为图片输入模型',
      inlined_text: '已下载并内联文本内容',
      metadata_only: '仅提供元信息给模型',
      failed: `获取失败（${outcome.errorCode ?? ''} ${outcome.error ?? ''}）`.replace('（ ', '（'),
    };
    this.observability.record({
      type: 'inbound',
      summary: `消息${outcome.kind === 'image' ? '图片' : '文件'} ${label}：${statusText[outcome.status]}`,
      correlationId,
      payload: outcome,
    });
  }
}

async function requestDownloadUrl(baseUrl: string, token: string, fileId: string): Promise<DownloadUrlInfo> {
  const url = new URL(`${baseUrl}${DOWNLOAD_URL_PATH}`);
  url.searchParams.set('access_token', token);
  url.searchParams.set('file_id', fileId);
  const response = await fetch(url);
  const text = await response.text();
  // 服务端业务错误可能以 HTTP 500 返回，先尝试从响应体解析错误码
  const errorBody = response.ok ? null : tryParseJsonObject(text);
  const errorBodyCode = errorBody ? readBusinessCode(errorBody) : 0;
  if (!response.ok && errorBodyCode === 0) {
    throw new MessageFileApiError(`${DOWNLOAD_URL_PATH} HTTP ${response.status}: ${text.slice(0, 200)}`, null);
  }
  const body = errorBody ?? parseJsonObject(text, DOWNLOAD_URL_PATH);
  const code = readBusinessCode(body);
  if (code !== 0) {
    const hint = ERROR_CODE_HINTS[code];
    const message = asNonEmptyString(body.message) ?? asNonEmptyString(body.errmsg) ?? hint ?? 'unknown error';
    const status = response.ok ? '' : ` HTTP ${response.status}`;
    const suffix = hint && hint !== message ? `（${hint}）` : '';
    throw new MessageFileApiError(`${DOWNLOAD_URL_PATH}${status} code=${code}: ${message}${suffix}`, code);
  }
  const data = asRecord(body.data);
  const downloadUrl = asNonEmptyString(data?.download_url);
  if (!data || !downloadUrl) {
    throw new MessageFileApiError(`${DOWNLOAD_URL_PATH} response missing data.download_url`, null);
  }
  return {
    downloadUrl,
    expireTime: typeof data.expire_time === 'number' ? data.expire_time : null,
    fileId: asNonEmptyString(data.file_id) ?? fileId,
    name: asNonEmptyString(data.name),
    size: typeof data.size === 'number' ? data.size : null,
    contentType: asNonEmptyString(data.content_type),
  };
}

/** download_url 为对象存储签名地址，直接 GET，不附加任何请求头 */
async function downloadBytes(downloadUrl: string, maxBytes: number): Promise<Uint8Array> {
  const response = await fetch(downloadUrl);
  if (!response.ok) {
    throw new Error(`download HTTP ${response.status}`);
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error(`downloaded file exceeds ${maxBytes} bytes`);
  }
  return buffer;
}

function isTextLike(name: string | null, contentType: string | null): boolean {
  if (contentType) {
    if (contentType.startsWith('text/')) return true;
    if (TEXT_LIKE_CONTENT_TYPES.some((type) => contentType.startsWith(type))) return true;
    if (contentType.endsWith('+json') || contentType.endsWith('+xml')) return true;
  }
  const ext = name?.split('.').pop()?.toLowerCase();
  return Boolean(ext && name?.includes('.') && TEXT_LIKE_EXTENSIONS.has(ext));
}

function guessImageMime(name: string | null): string {
  const ext = name?.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return 'image/png';
  }
}

function describeFile(name: string | null, contentType: string | null, size: number | null): string {
  const extras = [contentType, size !== null ? formatBytes(size) : null].filter(Boolean);
  return extras.length > 0 ? `${name ?? '未命名'}（${extras.join('，')}）` : name ?? '未命名';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function parseJsonObject(rawText: string, endpointLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new MessageFileApiError(`${endpointLabel} returned invalid JSON`, null);
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new MessageFileApiError(`${endpointLabel} response is not a JSON object`, null);
  }
  return record;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBusinessCode(body: Record<string, unknown>): number {
  if (typeof body.code === 'number') return body.code;
  if (typeof body.errcode === 'number') return body.errcode;
  return 0;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}
