'use strict';
// Small JSON-RPC client with retries on 429 / 5xx / network errors.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RpcError extends Error {
  constructor(message, { status, code, retryable } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = !!retryable;
  }
}

class Rpc {
  constructor(url, { maxRetries = 5, baseDelayMs = 400, timeoutMs = 20000, fetchImpl = fetch } = {}) {
    if (!url) throw new Error('RPC_URL is not set');
    this.url = url;
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.id = 0;
  }

  async call(method, params) {
    let attempt = 0;
    for (;;) {
      try {
        return await this.once(method, params);
      } catch (e) {
        attempt++;
        if (!e.retryable || attempt > this.maxRetries) throw e;
        const delay = this.baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 200);
        await sleep(delay);
      }
    }
  }

  async once(method, params) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new RpcError(`RPC network error: ${e.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new RpcError(`RPC HTTP ${res.status}`, { status: res.status, retryable: true });
    }
    if (!res.ok) throw new RpcError(`RPC HTTP ${res.status}`, { status: res.status });
    const body = await res.json();
    if (body.error) {
      const code = body.error.code;
      // -32005 node behind, -32429 rate limited (some providers), -32603 internal
      const retryable = code === -32005 || code === -32429 || code === -32603 || code === 429;
      throw new RpcError(`RPC ${method} error ${code}: ${body.error.message}`, { code, retryable });
    }
    return body.result;
  }

  // Returns { slot, accounts: [account|null] } in input order, batching 100 per call.
  async getMultipleAccounts(addresses) {
    const out = [];
    let slot = 0;
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const r = await this.call('getMultipleAccounts', [chunk, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      slot = Math.max(slot, r.context?.slot || 0);
      out.push(...r.value);
    }
    return { slot, accounts: out };
  }
}

module.exports = { Rpc, RpcError };
