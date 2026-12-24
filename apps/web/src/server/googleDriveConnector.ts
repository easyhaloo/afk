import { googleDrive as drive } from '../builtinOAuthSpecs.js';
import type { ConnectorAccessLevel } from '../model.js';
import { googleAction, googleLogin, googleLogout, googleStatus, GoogleError, pageSize, pathId, requiredText, type GoogleDeps } from './googleConnector.js';

export const getGoogleDriveStatus = googleStatus.bind(null, drive);
export const loginGoogleDriveConnector = googleLogin.bind(null, drive);
export const logoutGoogleDriveConnector = googleLogout.bind(null, drive);

const fields = ['id', 'name', 'mimeType', 'size', 'modifiedTime', 'webViewLink', 'parents'];
const exportsByType = new Map([
  ['application/vnd.google-apps.document', 'text/plain'],
  ['application/vnd.google-apps.spreadsheet', 'text/csv'],
  ['application/vnd.google-apps.presentation', 'text/plain'],
]);
const textTypes = new Set(['text/plain', 'text/markdown', 'text/x-markdown', 'application/json', 'text/json', 'text/csv']);

export function invokeGoogleDriveAction(action: string, params: Record<string, unknown> = {},
  accessLevel: ConnectorAccessLevel = 'readonly', deps: GoogleDeps = {}) {
  return googleAction(drive, action === 'create_folder', accessLevel, deps, async (json, readText) => {
    switch (action) {
      case 'list_files':
      case 'search_files': {
        let q = 'trashed = false';
        if (action === 'search_files') {
          const term = requiredText(params.q ?? params.query).replace(/[\\']/g, '\\$&');
          q += ` and name contains '${term}'`;
        }
        const requested = typeof params.fields === 'string' ? params.fields.split(',').map(key => key.trim()) : [];
        const safe = fields.filter(key => requested.includes(key));
        const query = new URLSearchParams({ q, fields: `files(${safe.length ? safe : fields})`, pageSize: pageSize(params.pageSize) });
        if (params.orderBy !== undefined) query.set('orderBy', requiredText(params.orderBy));
        return json(`/files?${query}`);
      }
      case 'get_file_metadata':
      case 'read_file_content': {
        const path = `/files/${pathId(params.fileId)}`;
        const metadata = await json(`${path}?fields=${fields}`);
        if (action === 'get_file_metadata') return metadata;
        const mimeType = String(metadata.mimeType).split(';')[0].trim().toLowerCase();
        const exportType = exportsByType.get(mimeType);
        if (!exportType && !textTypes.has(mimeType)) throw new GoogleError(415, '仅支持读取文本文件和 Google 文档、表格或幻灯片。');
        return readText(path + (exportType ? `/export?mimeType=${encodeURIComponent(exportType)}` : '?alt=media'));
      }
      case 'create_folder': return json(`/files?fields=${fields}`, {
        name: requiredText(params.name), mimeType: 'application/vnd.google-apps.folder',
        ...(params.parentId !== undefined && { parents: [requiredText(params.parentId)] }),
      });
      default: throw new GoogleError(400, '不支持的 Google Drive 操作。');
    }
  });
}
