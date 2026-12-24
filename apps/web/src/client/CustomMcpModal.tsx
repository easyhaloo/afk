import { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, CircleAlert, Globe, KeyRound, Link2, Loader2, Server, X } from 'lucide-react';
import type { ConnectorAccessLevel, ConnectorWritePayload } from '../model.js';
import { createConnector, loginConnectorSso, testConnector, updateConnector } from './api.js';

export type CustomMcpMode = 'api' | 'mcp' | 'json' | 'url';

interface ParsedMcpImportItem {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  headerNames?: string[];
}

function stripJsonComments(raw: string): string {
  return raw
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n')
    .trim();
}

export function parseMcpImportJson(raw: string): { items: ParsedMcpImportItem[]; error?: string } {
  const cleaned = stripJsonComments(raw);
  if (!cleaned) return { items: [], error: '请粘贴 MCP 配置 JSON。' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { items: [], error: 'JSON 格式无效，请检查括号、引号或逗号。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { items: [], error: '顶层必须是 JSON 对象。' };
  }
  const obj = parsed as Record<string, unknown>;
  const serversObj = (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers))
    ? obj.mcpServers as Record<string, unknown>
    : obj;
  const entries = Object.entries(serversObj).filter(([, val]) => val && typeof val === 'object' && !Array.isArray(val));
  if (!entries.length) {
    return { items: [], error: '未找到有效的 mcpServers 配置项。' };
  }
  const items: ParsedMcpImportItem[] = [];
  for (const [name, value] of entries) {
    const cfg = value as Record<string, unknown>;
    const headerNames = cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)
      ? Object.keys(cfg.headers as Record<string, unknown>).filter(k => /^[A-Za-z0-9-]+$/.test(k))
      : undefined;
    if (typeof cfg.url === 'string' && cfg.url.trim()) {
      items.push({
        name: name.trim(),
        transport: 'http',
        url: cfg.url.trim(),
        ...(headerNames?.length ? { headerNames } : {}),
      });
    } else if (typeof cfg.command === 'string' && cfg.command.trim()) {
      const args = Array.isArray(cfg.args)
        ? cfg.args.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : undefined;
      items.push({
        name: name.trim(),
        transport: 'stdio',
        command: cfg.command.trim(),
        ...(args?.length ? { args } : {}),
      });
    } else {
      return { items: [], error: `配置项「${name}」缺少 url 或 command 字段。` };
    }
  }
  return { items };
}

const JSON_PLACEHOLDER = `// STDIO 示例:
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}

// HTTP / SSE 示例:
{
  "mcpServers": {
    "remote-mcp": {
      "url": "https://mcp.yourserver.com/mcp"
    }
  }
}`;

export function CustomMcpModal({
  mode,
  onClose,
  onSaved,
}: {
  mode: CustomMcpMode;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'http' | 'stdio'>('http');
  const [url, setUrl] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [description, setDescription] = useState('');
  const [authMode, setAuthMode] = useState<'env' | 'sso'>('env');
  const supportsSso = mode === 'url' || (mode === 'mcp' && transport === 'http');
  const sso = supportsSso && authMode === 'sso';
  const [savedId, setSavedId] = useState<string>();
  const loginWindow = useRef<Window | null>(null);
  useEffect(() => () => { loginWindow.current?.close(); }, []);
  const [credentialRef, setCredentialRef] = useState('');
  const [headerRows, setHeaderRows] = useState<string[]>([]);
  const [accessLevel, setAccessLevel] = useState<ConnectorAccessLevel>('readonly');
  const [advancedOpen, setAdvancedOpen] = useState(true);
  const [jsonText, setJsonText] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string }>();
  const [error, setError] = useState<string>();

  const title = mode === 'api'
    ? '自定义 API'
    : mode === 'mcp'
      ? 'MCP 配置'
      : mode === 'json'
        ? '通过 JSON 导入'
        : '通过 URL 添加 MCP';

  const HeaderIcon = mode === 'api' ? KeyRound : mode === 'url' ? Globe : Server;

  const runTest = async () => {
    setTesting(true);
    setTestResult(undefined);
    setError(undefined);
    try {
      const args = argsText.trim() ? argsText.trim().split(/\s+/).filter(Boolean) : undefined;
      const result = await testConnector({
        provider: 'mcp.custom',
        transport: mode === 'mcp' ? transport : 'http',
        ...((mode === 'mcp' && transport === 'stdio')
          ? { command: command.trim(), ...(args?.length ? { args } : {}) }
          : { url: url.trim() }),
        ...(credentialRef.trim() ? { credentialRef: credentialRef.trim() } : {}),
      });
      setTestResult({
        ok: result.ok,
        message: result.ok && typeof result.toolCount === 'number'
          ? `${result.message || '连接成功'} · 发现 ${result.toolCount} 个工具`
          : result.message,
      });
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : '测试连接失败。' });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setError(undefined);
    if (mode === 'json') {
      const parsed = parseMcpImportJson(jsonText);
      if (parsed.error) { setError(parsed.error); return; }
      setSaving(true);
      try {
        for (const item of parsed.items) {
          await createConnector({
            pluginId: 'mcp.custom',
            name: item.name,
            enabled: true,
            accessLevel: 'readonly',
            transport: item.transport,
            ...(item.url ? { url: item.url } : {}),
            ...(item.command ? { command: item.command } : {}),
            ...(item.args?.length ? { args: item.args } : {}),
            ...(item.headerNames?.length ? { headerNames: item.headerNames } : {}),
          });
        }
        await onSaved();
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : '导入连接器失败，请检查配置。');
      } finally {
        setSaving(false);
      }
      return;
    }

    const trimmedName = name.trim();
    if (!trimmedName) { setError('请填写服务器名称。'); return; }
    const effectiveTransport: 'http' | 'stdio' = mode === 'mcp' ? transport : 'http';
    if (effectiveTransport === 'http' && !url.trim()) {
      setError('请填写服务器 URL。');
      return;
    }
    if (effectiveTransport === 'stdio' && !command.trim()) {
      setError('请填写启动命令。');
      return;
    }
    const headerNames = headerRows.map(h => h.trim()).filter(Boolean);
    const args = argsText.trim() ? argsText.trim().split(/\s+/).filter(Boolean) : undefined;
    const payload: ConnectorWritePayload = {
      pluginId: 'mcp.custom',
      name: trimmedName,
      enabled: true,
      accessLevel,
      transport: effectiveTransport,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(effectiveTransport === 'http' ? { url: url.trim() } : { command: command.trim(), ...(args?.length ? { args } : {}) }),
      authMode: sso ? 'sso' : 'env',
      ...(!sso && credentialRef.trim() ? { credentialRef: credentialRef.trim() } : {}),
      ...(!sso && headerNames.length ? { headerNames } : {}),
    };
    const popup = sso ? window.open('about:blank', '_blank', 'popup,width=540,height=700') : null;
    if (sso && !popup) { setError('请允许打开 SSO 登录窗口。'); return; }
    if (popup) popup.opener = null;
    loginWindow.current = popup;
    setSaving(true);
    try {
      const saved = savedId ? await updateConnector(savedId, payload) : await createConnector(payload);
      setSavedId(saved.id);
      if (popup) await loginConnectorSso(saved.id, popup);
      await onSaved();
      onClose();
    } catch (err) {
      if (popup) await onSaved();
      setError(err instanceof Error ? err.message : '保存连接器失败，请稍后重试。');
    } finally {
      popup?.close();
      loginWindow.current = null;
      setSaving(false);
    }
  };

  return (
    <div className="afk-mcp-modal-backdrop" role="presentation" onClick={event => {
      if (event.target === event.currentTarget && !saving) onClose();
    }}>
      <div className="afk-mcp-modal" role="dialog" aria-modal="true" aria-labelledby="afk-mcp-modal-title">
        <div className="afk-mcp-modal-head">
          <div className="afk-mcp-modal-title-wrap">
            <HeaderIcon size={17} aria-hidden="true" />
            <h4 id="afk-mcp-modal-title">{title}</h4>
            {mode === 'url' && <span className="afk-mcp-beta-badge">Beta</span>}
          </div>
          <button type="button" className="afk-builtin-connector-action" aria-label="关闭弹窗" disabled={saving} onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </div>

        <div className="afk-mcp-modal-body">
          {mode === 'json' ? (
            <>
              <p className="afk-mcp-modal-hint">请粘贴您的配置 JSON（支持 <code>mcpServers</code> 格式，可包含 <code>//</code> 注释行）</p>
              <textarea
                className="afk-mcp-json-textarea"
                aria-label="MCP JSON 配置"
                placeholder={JSON_PLACEHOLDER}
                value={jsonText}
                spellCheck={false}
                onChange={event => { setJsonText(event.target.value); setError(undefined); }}
              />
            </>
          ) : (
            <>
              <div className={mode === 'mcp' ? 'afk-mcp-form-grid' : 'afk-mcp-form-stack'}>
                <label className="afk-mcp-field">
                  <span>服务器名称 <em>*</em></span>
                  <input
                    type="text"
                    placeholder={mode === 'url' ? '例如：我的自定义服务器' : 'e.g., My Custom Server'}
                    value={name}
                    maxLength={80}
                    onChange={event => { setName(event.target.value); setError(undefined); }}
                  />
                </label>
                {mode === 'mcp' && (
                  <label className="afk-mcp-field">
                    <span>传输类型</span>
                    <select value={transport} onChange={event => { setTransport(event.target.value === 'stdio' ? 'stdio' : 'http'); setTestResult(undefined); }}>
                      <option value="http">HTTP</option>
                      <option value="stdio">STDIO</option>
                    </select>
                  </label>
                )}
              </div>

              {(mode === 'mcp' && transport === 'stdio') ? (
                <div className="afk-mcp-form-grid">
                  <label className="afk-mcp-field">
                    <span>启动命令 <em>*</em></span>
                    <input type="text" placeholder="npx" value={command} onChange={event => setCommand(event.target.value)} />
                  </label>
                  <label className="afk-mcp-field">
                    <span>启动参数（空格分隔）</span>
                    <input type="text" placeholder="-y @modelcontextprotocol/server-filesystem ." value={argsText} onChange={event => setArgsText(event.target.value)} />
                  </label>
                </div>
              ) : (
                <label className="afk-mcp-field">
                  <span>服务器 URL <em>*</em></span>
                  <div className="afk-mcp-url-input">
                    {mode === 'url' && <Link2 size={14} aria-hidden="true" />}
                    <input
                      type="url"
                      placeholder="https://mcp.yourserver.com/mcp"
                      value={url}
                      onChange={event => { setUrl(event.target.value); setError(undefined); setTestResult(undefined); }}
                    />
                  </div>
                </label>
              )}

              {(mode === 'mcp' || mode === 'api') && (
                <label className="afk-mcp-field">
                  <span>备注（可选）</span>
                  <textarea
                    rows={3}
                    placeholder="提供文档或说明，告知智能体如何及何时使用此连接器"
                    value={description}
                    maxLength={500}
                    onChange={event => setDescription(event.target.value)}
                  />
                </label>
              )}

              {supportsSso && (
                <div className="afk-mcp-access-row">
                  <span>凭据方式</span>
                  <div className="afk-connector-auth-switch" role="group" aria-label="凭据方式">
                    <button type="button" aria-pressed={!sso} onClick={() => setAuthMode('env')}>环境变量</button>
                    <button type="button" aria-pressed={sso} onClick={() => { setAuthMode('sso'); setTestResult(undefined); }}>SSO 登录</button>
                  </div>
                </div>
              )}
              {sso && <p className="afk-mcp-modal-hint">登录时保存连接器配置，授权仅在本次服务运行期间有效。</p>}
              {mode === 'url' ? (
                <div className="afk-mcp-advanced">
                  <button type="button" className="afk-mcp-advanced-toggle" onClick={() => setAdvancedOpen(v => !v)}>
                    <span>高级设置（可选）</span>
                    {advancedOpen ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
                  </button>
                  {advancedOpen && (
                    <div className="afk-mcp-advanced-body">
                      {!sso && <label className="afk-mcp-field">
                        <span>凭据环境变量名</span>
                        <input
                          type="text"
                          className="afk-env-input"
                          placeholder="如 MCP_API_KEY（不保存明文密钥）"
                          value={credentialRef}
                          onChange={event => setCredentialRef(event.target.value)}
                        />
                      </label>}
                      <label className="afk-mcp-field">
                        <span>备注</span>
                        <input
                          type="text"
                          placeholder="简短描述此连接器的用途"
                          value={description}
                          maxLength={500}
                          onChange={event => setDescription(event.target.value)}
                        />
                      </label>
                    </div>
                  )}
                </div>
              ) : !sso && (
                <>
                  <label className="afk-mcp-field">
                    <span>凭据环境变量名（可选）</span>
                    <input
                      type="text"
                      className="afk-env-input"
                      placeholder="如 MCP_API_KEY（不保存明文密钥）"
                      value={credentialRef}
                      onChange={event => setCredentialRef(event.target.value)}
                    />
                  </label>
                  {transport === 'http' && (
                    <div className="afk-mcp-field">
                      <span>自定义 Header 名（可选）</span>
                      <div className="afk-mcp-headers-list">
                        {headerRows.map((headerName, idx) => (
                          <div className="afk-mcp-header-row" key={idx}>
                            <input
                              type="text"
                              placeholder="如 X-Workspace-Id"
                              value={headerName}
                              onChange={event => {
                                const next = [...headerRows];
                                next[idx] = event.target.value;
                                setHeaderRows(next);
                              }}
                            />
                            <button
                              type="button"
                              className="afk-builtin-connector-action"
                              aria-label="移除 Header"
                              onClick={() => setHeaderRows(headerRows.filter((_, i) => i !== idx))}
                            >
                              <X size={14} aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                        <button type="button" className="afk-mcp-add-header" onClick={() => setHeaderRows([...headerRows, ''])}>
                          + 添加自定义 header
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}

              <div className="afk-mcp-access-row">
                <span>访问权限</span>
                <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
                  <button type="button" aria-pressed={accessLevel === 'readonly'} onClick={() => setAccessLevel('readonly')}>只读</button>
                  <button type="button" aria-pressed={accessLevel === 'readwrite'} onClick={() => setAccessLevel('readwrite')}>读写</button>
                </div>
              </div>

              {mode === 'url' && (
                <p className="afk-mcp-warning">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>仅使用您信任的开发者提供的连接器。本控制台不保存明文密钥，凭据仅通过环境变量或服务端内存管理。</span>
                </p>
              )}
            </>
          )}

          {testResult && (
            <div className="afk-connector-test-result" data-ok={testResult.ok ? 'true' : 'false'} role="status">
              {testResult.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
              <span>{testResult.message}</span>
            </div>
          )}
          {error && <p className="afk-mcp-error" role="alert">{error}</p>}
        </div>

        <div className="afk-mcp-modal-foot">
          {mode !== 'json' && !sso && (
            <button type="button" className="afk-button afk-connector-test-btn" disabled={testing || saving} onClick={() => void runTest()}>
              {testing ? <Loader2 size={14} className="afk-spin" aria-hidden="true" /> : <Activity size={14} aria-hidden="true" />}
              <span>{testing ? '测试中…' : '测试连接'}</span>
            </button>
          )}
          <div className="afk-mcp-modal-foot-right">
            <button type="button" className="afk-connector-manage-btn" disabled={saving} onClick={onClose}>取消</button>
            <button type="button" className="afk-gmail-try-btn" disabled={saving} onClick={() => void handleSave()}>
              {saving ? '处理中…' : mode === 'json' ? '导入' : sso ? '使用 SSO 登录' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
