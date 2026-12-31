import { randomUUID } from 'node:crypto';
import { parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { executeWorkItem } from '@afk/runtime/execution';
import * as pluginSdk from '@afk/runtime/plugin-sdk';
import { checkCsrf, readJsonBody } from '../httpBody.js';
import { redact } from '../redact.js';
import { deleteWorkflow, getWorkflow, listWorkflows, saveWorkflow } from '../workflows.js';
import type { RouteContext } from './types.js';

function serializePluginEntry(entry: Record<string, unknown>) {
  const diagnostics = Array.isArray(entry.diagnostics)
    ? entry.diagnostics
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map(item => ({
          pluginId: redact(typeof item.pluginId === 'string' ? item.pluginId : String(entry.id ?? '')),
          severity: typeof item.severity === 'string' ? item.severity : 'error',
          code: redact(typeof item.code === 'string' ? item.code : 'unknown'),
          message: redact(typeof item.message === 'string' ? item.message : ''),
        }))
    : [];
  const capabilities = Array.isArray(entry.capabilities)
    ? entry.capabilities.filter((cap): cap is string => typeof cap === 'string').map(redact)
    : [];
  const slots = Array.isArray(entry.slots)
    ? entry.slots.filter((slot): slot is string => typeof slot === 'string')
    : undefined;
  const formSchema = entry.formSchema && typeof entry.formSchema === 'object' && !Array.isArray(entry.formSchema)
    ? entry.formSchema
    : undefined;

  return {
    id: redact(typeof entry.id === 'string' ? entry.id : String(entry.id ?? '')),
    ...(typeof entry.title === 'string' && entry.title ? { title: redact(entry.title) } : {}),
    ...(typeof entry.description === 'string' && entry.description ? { description: redact(entry.description) } : {}),
    builtin: entry.builtin === true,
    enabled: entry.enabled !== false,
    configuration: typeof entry.configuration === 'string' ? entry.configuration : 'default',
    capabilities,
    ...(slots ? { slots } : {}),
    ...(formSchema ? { formSchema } : {}),
    diagnostics,
  };
}

export async function handleWorkflowRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, csrf, skipAuth, queries, reply } = ctx;

  if (url.pathname === '/api/plugins') {
    if (req.method !== 'GET') { reply(405); return true; }
    const listPlugins = (pluginSdk as unknown as {
      listPluginCatalog?: () => Promise<readonly object[]>;
    }).listPluginCatalog ?? (() => pluginSdk.listPluginInventory());
    const entries = await listPlugins();
    reply(200, { plugins: entries.map(entry => serializePluginEntry(entry as Record<string, unknown>)) });
    return true;
  }

  if (url.pathname.startsWith('/api/plugins/')) {
    if (req.method !== 'PUT' && req.method !== 'PATCH') { reply(405); return true; }
    const pluginId = decodeURIComponent(url.pathname.slice('/api/plugins/'.length));
    if (!/^[a-z][a-z0-9._-]{0,127}$/i.test(pluginId)) { reply(400, { error: 'invalid plugin id' }); return true; }
    const parsed = await readJsonBody<{ enabled?: unknown; config?: unknown }>(req, 256 * 1024, {
      requireObject: true,
      invalidJsonMessage: 'invalid json',
    });
    if (!parsed.ok) {
      reply(parsed.status, parsed.status === 400 ? { error: parsed.error ?? 'invalid payload' } : undefined);
      return true;
    }
    const payload = parsed.data;
    if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
      reply(400, { error: 'enabled must be a boolean' });
      return true;
    }
    if (payload.config !== undefined && (!payload.config || typeof payload.config !== 'object' || Array.isArray(payload.config))) {
      reply(400, { error: 'config must be an object' });
      return true;
    }
    try {
      const current = pluginSdk.readPluginConfiguration();
      const idx = current.plugins.findIndex(entry => entry.id === pluginId);
      const existing = idx >= 0 ? current.plugins[idx] : undefined;
      const nextEntry = {
        ...(existing ?? { id: pluginId, builtin: true }),
        id: pluginId,
        ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
        ...(payload.config !== undefined
          ? { config: payload.config as Record<string, pluginSdk.PluginConfigValue> }
          : {}),
      };
      const nextPlugins = idx >= 0
        ? current.plugins.map((entry, i) => (i === idx ? nextEntry : entry))
        : [...current.plugins, nextEntry];
      pluginSdk.writePluginConfiguration({ ...current, plugins: nextPlugins });
      const listPlugins = (pluginSdk as unknown as {
        listPluginCatalog?: () => Promise<readonly object[]>;
      }).listPluginCatalog ?? (() => pluginSdk.listPluginInventory());
      const entries = await listPlugins();
      const matched = entries.find(entry => (entry as { id?: string }).id === pluginId);
      reply(200, {
        ok: true,
        id: pluginId,
        ...(matched ? { plugin: serializePluginEntry(matched as Record<string, unknown>) } : {}),
      });
    } catch (err) {
      reply(400, { error: redact(err instanceof Error ? err.message : 'Failed to save plugin configuration') });
    }
    return true;
  }

  if (url.pathname === '/api/hitl-inbox') {
    if (req.method !== 'GET') { reply(405); return true; }
    const snap = await queries.snapshot();
    const items = snap.tasks
      .filter(task => task.kind !== 'prd' && (task.state === 'merge_ready' || task.state === 'blocked'))
      .map(task => ({
        id: redact(task.id),
        title: redact(task.title),
        projectId: redact(task.projectId),
        issueNumber: task.issueNumber,
        state: task.state,
        ...(task.webUrl && /^https?:\/\//i.test(task.webUrl) ? { webUrl: redact(task.webUrl) } : {}),
        ...(task.connectorId ? { connectorId: redact(task.connectorId) } : {}),
        ...(task.parentId ? { parentId: redact(task.parentId) } : {}),
        dependsOn: task.dependsOn.map(dep => redact(dep)),
      }));
    reply(200, { items, updatedAt: snap.updatedAt });
    return true;
  }

  const executeRoute = /^\/api\/work-items\/([^/]+)\/execute$/.exec(url.pathname);
  if (executeRoute) {
    if (req.method !== 'POST') { reply(405); return true; }
    if (!checkCsrf(req, res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<Record<string, unknown>>(req, 16 * 1024, {
      allowMissingContentType: true,
      allowEmpty: true,
      emptyValue: {},
      requireObject: true,
      invalidJsonMessage: '请求体须为合法 JSON。',
    });
    if (!parsed.ok) {
      reply(parsed.status, parsed.status === 400 ? { message: parsed.error ?? '请求体须为 JSON 对象。' } : undefined);
      return true;
    }
    let selectedTemplate: string | undefined;
    const rawTemplate = parsed.data.template;
    if (rawTemplate !== undefined && rawTemplate !== null && rawTemplate !== '') {
      if (typeof rawTemplate !== 'string' || !/^[a-z0-9-]+$/.test(rawTemplate) || rawTemplate.length > 80) {
        reply(400, { message: '工作流标识须为 kebab-case，最长 80 个字符。' });
        return true;
      }
      const found = await getWorkflow(rawTemplate);
      if (!found) { reply(400, { message: `未找到工作流「${rawTemplate}」。` }); return true; }
      selectedTemplate = found.name;
    }
    let workItemId = '';
    try { workItemId = decodeURIComponent(executeRoute[1]); } catch { reply(400, { message: '无效的工作项 ID。' }); return true; }
    let canonicalId = '';
    try {
      const parsedId = parseWorkItemId(workItemId);
      if (parsedId.id !== workItemId) { reply(400, { message: '工作项 ID 须为规范格式。' }); return true; }
      canonicalId = parsedId.id;
    } catch {
      reply(400, { message: '无效的 canonical 工作项 ID。' });
      return true;
    }
    const snap = await queries.snapshot();
    const task = snap.tasks.find(item => item.id === canonicalId);
    const details = await queries.taskDetails(canonicalId);
    if (!task && !details) { reply(404, { message: '未找到该工作项。' }); return true; }
    if (task?.kind === 'prd') { reply(400, { message: 'PRD 锚点任务不支持直接执行。' }); return true; }
    if (task && ['done', 'completed', 'closed'].includes(task.state)) {
      reply(409, { message: '该工作项已完成，无需重复执行。' });
      return true;
    }
    if (details && !details.eligible) {
      reply(400, { message: '当前工作项不满足可执行条件。' });
      return true;
    }
    const executionId = `web-${randomUUID()}`;
    const runner = queries.executeWorkItem ?? executeWorkItem;
    void Promise.resolve().then(() => runner({
      workItemId: canonicalId,
      executionId,
      ...(selectedTemplate ? { template: selectedTemplate } : {}),
    })).catch(() => {
      // Background execution failures are recorded by the runtime run store.
    });
    reply(202, {
      executionId,
      workItemId: canonicalId,
      status: 'started',
      ...(selectedTemplate ? { template: selectedTemplate } : {}),
    });
    return true;
  }

  const workflowRoute = /^\/api\/workflows(?:\/([^/]+))?$/.exec(url.pathname);
  if (workflowRoute) {
    const rawName = workflowRoute[1];
    if (!rawName) {
      if (req.method !== 'GET') { reply(405); return true; }
      reply(200, await listWorkflows(undefined, queries.workflowPlugins));
      return true;
    }
    let name = '';
    try { name = decodeURIComponent(rawName); } catch { reply(400); return true; }
    if (req.method === 'GET') {
      const workflow = await getWorkflow(name);
      if (workflow) reply(200, { workflow });
      else reply(404, { message: '未找到工作流。' });
      return true;
    }
    if (!checkCsrf(req, res, csrf, skipAuth, reply)) return true;
    if (req.method === 'DELETE') {
      const deleted = await deleteWorkflow(name);
      if (deleted) reply(200, { deleted: true });
      else reply(404, { message: '内置工作流不可删除，或未找到自定义工作流。' });
      return true;
    }
    if (req.method === 'PUT') {
      const parsed = await readJsonBody<unknown>(req, 64 * 1024);
      if (!parsed.ok) { reply(parsed.status); return true; }
      const workflow = await saveWorkflow(name, parsed.data, undefined, queries.workflowPlugins);
      reply(200, { workflow });
      return true;
    }
    reply(405);
    return true;
  }

  return false;
}
