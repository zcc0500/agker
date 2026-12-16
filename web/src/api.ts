export const protocol = 2;
export type RpcError = { code: string; message: string; hint?: string; details?: unknown };
export type Envelope<T> = { id: string; ok: boolean; result?: T; error?: RpcError };
export type ChatItem = { id: string; seq: number; kind: string; state: string; body: { text?: string; name?: string; state?: string; detail?: string; code?: string; message?: string; hint?: string } };
export type Conversation = { id: string; agent: string; templateId: string | null; title: string; items?: ChatItem[]; queue?: Array<{ id: string; text: string; state: string }> };
export type AgkerEvent = { type: 'event'; seq: number; name: string; aggregate: { kind: string; id: string }; payload: unknown };

export class Api {
  csrf: string | null = null;

  async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, write = false): Promise<T> {
    if (write && method !== 'auth.login' && method !== 'auth.password.set') await this.refreshCsrf();
    const id = crypto.randomUUID();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (write && this.csrf) headers['x-agker-csrf'] = this.csrf;
    const response = await fetch('/api/rpc', {
      method: 'POST', credentials: 'same-origin', headers,
      body: JSON.stringify({ id, protocol, method, params, ...(write ? { idempotencyKey: crypto.randomUUID() } : {}) }),
    });
    let body: Envelope<T>;
    try { body = await response.json() as Envelope<T>; }
    catch { throw new Error(`服务端响应无效 (${response.status})`); }
    if (!response.ok || !body.ok) {
      const error = body.error;
      throw Object.assign(new Error(error?.message ?? `请求失败 (${response.status})`), { code: error?.code, hint: error?.hint, details: error?.details });
    }
    return body.result as T;
  }

  async waitJob(method: 'providers.job' | 'agents.job', jobId: string): Promise<{ state: string; error?: { message: string } }> {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const job = await this.rpc<{ state: string; error?: { message: string } }>(method, { jobId });
      if (job.state === 'succeeded' || job.state === 'failed') return job;
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error(`任务仍未结束：${jobId}。请重新读取列表查看状态，不要重复提交。`);
  }

  async refreshCsrf(): Promise<void> {
    const status = await this.rpc<{ csrfToken: string | null }>('auth.status');
    this.csrf = status.csrfToken;
  }

  async login(password: string): Promise<void> {
    const result = await this.rpc<{ csrfToken: string }>('auth.login', { password, deviceLabel: 'Agker 浏览器' }, true);
    this.csrf = result.csrfToken;
  }
}
