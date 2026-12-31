import { describe, expect, it, vi } from 'vitest';
import { testConnectorConnection } from './connectorTest.js';

describe('testConnectorConnection', () => {
  it('rejects unsupported providers and invalid env var names', async () => {
    expect(await testConnectorConnection({ provider: 'unknown', host: 'example.com', credentialRef: 'MY_TOKEN' }))
      .toMatchObject({ ok: false, status: 'unsupported' });
    expect(await testConnectorConnection({ provider: 'tracker.gitlab', host: 'gitlab.example.com', credentialRef: 'glpat-secret-value' }))
      .toMatchObject({ ok: false, status: 'invalid_input' });
  });

  it('rejects loopback, metadata, and path-injected hosts', async () => {
    for (const host of ['127.0.0.1', 'localhost:8080', '169.254.169.254', 'gitlab.example.com/api?x=1', 'user:pass@gitlab.example.com']) {
      expect(await testConnectorConnection({ provider: 'tracker.gitlab', host, credentialRef: 'GITLAB_TOKEN' }, { env: { GITLAB_TOKEN: 't' } }))
        .toMatchObject({ ok: false, status: 'invalid_input' });
    }
  });

  it('reports missing environment variable without making network calls', async () => {
    const fetchImpl = vi.fn();
    const result = await testConnectorConnection(
      { provider: 'tracker.gitlab', host: 'gitlab.example.com', credentialRef: 'CORP_GITLAB_TOKEN' },
      { env: {}, fetchImpl },
    );
    expect(result).toMatchObject({ ok: false, status: 'missing_env' });
    expect(result.message).toContain('CORP_GITLAB_TOKEN');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probes GitLab with PRIVATE-TOKEN header and never exposes token value', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const result = await testConnectorConnection(
      { provider: 'tracker.gitlab', host: 'gitlab.example.com', credentialRef: 'GITLAB_TOKEN' },
      { env: { GITLAB_TOKEN: 'secret-token-value' }, fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(result.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://gitlab.example.com/api/v4/user',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: expect.objectContaining({ 'PRIVATE-TOKEN': 'secret-token-value' }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain('secret-token-value');
  });

  it('accepts an inline token for ephemeral testing without leaking it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const result = await testConnectorConnection(
      { provider: 'tracker.gitlab', host: 'gitlab.example.com', token: 'inline-secret-token' },
      { env: {}, fetchImpl },
    );
    expect(result).toMatchObject({ ok: true, status: 'ok' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://gitlab.example.com/api/v4/user',
      expect.objectContaining({
        headers: expect.objectContaining({ 'PRIVATE-TOKEN': 'inline-secret-token' }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain('inline-secret-token');
  });

  it('maps 401/403 to auth_failed and always probes api.github.com without requiring host', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
    const result = await testConnectorConnection(
      { provider: 'tracker.github', host: '', credentialRef: 'GITHUB_TOKEN' },
      { env: { GITHUB_TOKEN: 'bad-token' }, fetchImpl },
    );
    expect(result).toMatchObject({ ok: false, status: 'auth_failed' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.github.com/user',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer bad-token' }),
      }),
    );
  });

  it('probes HTTP MCP with initialize, carries mcp-session-id, and parses toolCount', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }), {
        status: 200,
        headers: { 'mcp-session-id': 'sess-123' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'a' }, { name: 'b' }] } }), {
        status: 200,
      }));
    const result = await testConnectorConnection(
      { provider: 'mcp.custom', transport: 'http', url: 'http://127.0.0.1:8787/mcp' },
      { env: {}, fetchImpl },
    );
    expect(result).toMatchObject({ ok: true, status: 'ok', toolCount: 2 });
    expect(result.message).toContain('2');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({
      redirect: 'manual',
      headers: expect.objectContaining({ 'mcp-session-id': 'sess-123' }),
    });
  });

  it('rejects non-https remote and dangerous protocols for HTTP MCP', async () => {
    const fetchImpl = vi.fn();
    for (const url of ['file:///etc/passwd', 'http://example.com/mcp', 'ftp://example.com/mcp']) {
      expect(await testConnectorConnection({ provider: 'mcp.custom', transport: 'http', url }, { fetchImpl }))
        .toMatchObject({ ok: false, status: 'invalid_input' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('validates stdio MCP command format and existence without executing it', async () => {
    expect(await testConnectorConnection({ provider: 'mcp.custom', transport: 'stdio', command: 'node; whoami' }))
      .toMatchObject({ ok: false, status: 'invalid_input' });
    expect(await testConnectorConnection({ provider: 'mcp.custom', transport: 'stdio', command: 'definitely-not-a-real-cmd-xyz' }))
      .toMatchObject({ ok: false, status: 'invalid_input' });
    const existing = await testConnectorConnection({ provider: 'mcp.custom', transport: 'stdio', command: 'node', args: ['--version'] });
    expect(existing).toMatchObject({ ok: true, status: 'ok' });
    expect(existing.message).toContain('node');
  });
});
