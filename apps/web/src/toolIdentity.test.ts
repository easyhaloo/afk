import { describe, expect, it } from 'vitest';
import { normalizeToolCall } from './toolIdentity.js';

describe('normalizeToolCall', () => {
  it('parses MCP connector names with hash suffixes into clean labels', () => {
    expect(normalizeToolCall({
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'mcp__connector-gmail-ca196fb9__gmail_list_messages',
    })).toEqual({
      connectorId: 'connector-gmail-ca196fb9',
      connectorName: 'Gmail',
      action: 'gmail_list_messages',
      label: '检索 Gmail 邮件',
    });

    expect(normalizeToolCall({
      action: 'mcp__connector-notion-d6495a38__notion-search',
    })).toEqual({
      connectorId: 'connector-notion-d6495a38',
      connectorName: 'Notion',
      action: 'notion-search',
      label: '检索 Notion 内容',
    });
  });

  it('maps builtin tool names cleanly without redundant prefixes', () => {
    expect(normalizeToolCall({ connectorId: 'builtin', displayName: '内置工具', action: 'Bash' })).toEqual({
      connectorId: 'builtin',
      connectorName: '内置工具',
      action: 'Bash',
      label: '执行命令',
    });
    expect(normalizeToolCall({ connectorId: 'builtin', displayName: '内置工具', action: 'Read' }).label).toBe('读取文件');
    expect(normalizeToolCall({ connectorId: 'builtin', displayName: '内置工具', action: 'Write' }).label).toBe('写入文件');
  });
});
