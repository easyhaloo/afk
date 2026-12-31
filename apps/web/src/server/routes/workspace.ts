import { listArtifacts, readArtifact } from '../artifacts.js';
import type { RouteContext } from './types.js';

export async function handleWorkspaceRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, queries, reply } = ctx;

  const artifactRoute = /^\/api\/artifacts(?:\/([^/]+))?$/.exec(url.pathname);
  if (artifactRoute) {
    if (req.method !== 'GET') { reply(405); return true; }
    const rawName = artifactRoute[1];
    if (!rawName) { reply(200, { artifacts: listArtifacts() }); return true; }
    let filename = '';
    try { filename = decodeURIComponent(rawName); } catch { reply(400); return true; }
    let file;
    try { file = readArtifact(filename); } catch { reply(400, { message: '不支持的产物文件名或类型。' }); return true; }
    if (!file) { reply(404, { message: '未找到产物文件。' }); return true; }
    const download = url.searchParams.get('download') === '1';
    res.statusCode = 200;
    res.setHeader('Content-Type', file.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(file.name)}"`);
    if (file.sandbox) {
      res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'");
    }
    res.end(file.bytes);
    return true;
  }

  if (url.pathname === '/api/snapshot') {
    reply(200, await queries.snapshot());
    return true;
  }
  if (url.pathname === '/api/repository') {
    const id = url.searchParams.get('id');
    if (!id || id.length > 1024 || url.searchParams.size !== 1) { reply(400); return true; }
    const data = await queries.repositoryDetails?.(id);
    if (data) reply(200, data);
    else reply(404);
    return true;
  }
  if (url.pathname === '/api/repository/asset') {
    const id = url.searchParams.get('id');
    const assetPath = url.searchParams.get('path');
    if (!id || id.length > 1024 || !assetPath || assetPath.length > 512 || url.searchParams.size !== 2) { reply(400); return true; }
    const asset = await queries.repositoryAsset?.(id, assetPath);
    if (!asset) { reply(404); return true; }
    res.writeHead(200, { 'Content-Type': asset.contentType, 'Cache-Control': 'private, max-age=300' });
    res.end(asset.content);
    return true;
  }
  if (url.pathname === '/api/task') {
    const task = url.searchParams.get('taskId');
    if (!task || task.length > 1024 || url.searchParams.size !== 1) { reply(400); return true; }
    const data = await queries.taskDetails(task);
    if (data) reply(200, data);
    else reply(404);
    return true;
  }
  if (url.pathname === '/api/workspace/artifact') {
    const task = url.searchParams.get('taskId');
    const run = url.searchParams.get('runId');
    const name = url.searchParams.get('name');
    if (!task || task.length > 1024 || !run || run.length > 256 || !name || name.length > 128
      || [...url.searchParams.keys()].some(key => !['taskId', 'runId', 'name'].includes(key) || url.searchParams.getAll(key).length !== 1)) {
      reply(400);
      return true;
    }
    const artifact = await queries.workspaceArtifact?.(task, run, name);
    if (!artifact) { reply(404); return true; }
    const safeName = artifact.name.replace(/[^A-Za-z0-9._-]/g, '_');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    });
    res.end(artifact.content);
    return true;
  }

  const tab = url.pathname.slice(5);
  if (tab !== 'workspace' && tab !== 'logs' && tab !== 'diff' && tab !== 'review') return false;
  const task = url.searchParams.get('taskId');
  const run = url.searchParams.get('runId');
  const after = Number(url.searchParams.get('after') ?? 0);
  if (!task || task.length > 1024 || !run || run.length > 256 || !Number.isSafeInteger(after) || after < 0
    || [...url.searchParams.keys()].some(key => !['taskId', 'runId', 'after'].includes(key) || url.searchParams.getAll(key).length !== 1)) {
    reply(400);
    return true;
  }
  const data = tab === 'workspace' ? await queries.workspace(task, run) : await queries.content(task, run, tab, after);
  if (data) reply(200, data);
  else reply(404, { message: '无法核实所选运行，请确认该运行记录仍存在或重新选择运行。' });
  return true;
}
