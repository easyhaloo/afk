import { describe, expect, it } from 'vitest';
import {
  getInitialSchemaFormValues,
  isKnownUiCardType,
  isSchemaFieldType,
  isSchemaFormDescriptor,
  isUiCardDescriptor,
  validateSchemaFormValues,
  type SchemaFormDescriptor,
  type UiCardDescriptor,
} from './ui-protocol.js';

const sampleForm: SchemaFormDescriptor = {
  schemaVersion: 1,
  id: 'connector_github',
  title: 'GitHub 连接器配置',
  description: '填写连接 GitHub 所需参数',
  submitLabel: '保存配置',
  fields: [
    { key: 'name', label: '连接器名称', type: 'string', required: true, placeholder: '例如：主仓库' },
    { key: 'timeout', label: '超时（秒）', type: 'number', defaultValue: 30, min: 5, max: 300 },
    { key: 'enabled', label: '启用同步', type: 'boolean', defaultValue: true },
    {
      key: 'mode',
      label: '同步模式',
      type: 'select',
      required: true,
      options: [
        { value: 'poll', label: '定时轮询' },
        { value: 'webhook', label: 'Webhook 推送' },
      ],
    },
    { key: 'token', label: 'API Token', type: 'secret', required: true, envVar: 'GITHUB_TOKEN' },
    { key: 'notes', label: '备注', type: 'textarea', placeholder: '可选说明' },
  ],
};

describe('ui-protocol', () => {
  it('recognizes valid schema field types and known card types', () => {
    for (const type of ['string', 'number', 'boolean', 'select', 'secret', 'textarea']) {
      expect(isSchemaFieldType(type)).toBe(true);
    }
    expect(isSchemaFieldType('date')).toBe(false);
    expect(isSchemaFieldType(123)).toBe(false);

    for (const cardType of ['clarify', 'plan', 'confirm', 'receipt', 'schema_form', 'kv_summary']) {
      expect(isKnownUiCardType(cardType)).toBe(true);
    }
    expect(isKnownUiCardType('future_widget')).toBe(false);
  });

  it('validates SchemaFormDescriptor shapes', () => {
    expect(isSchemaFormDescriptor(sampleForm)).toBe(true);
    expect(isSchemaFormDescriptor({ ...sampleForm, schemaVersion: 2 })).toBe(false);
    expect(isSchemaFormDescriptor({ ...sampleForm, id: '' })).toBe(false);
    expect(isSchemaFormDescriptor({
      ...sampleForm,
      fields: [{ key: 'x', label: 'X', type: 'unknown' }],
    })).toBe(false);
  });

  it('validates UiCardDescriptor for legacy and declarative cards', () => {
    const legacyCards: UiCardDescriptor[] = [
      { id: 'c1', type: 'clarify', version: 1, state: 'interactive', payload: { questions: [] } },
      { id: 'c2', type: 'plan', version: 1, state: 'readonly', payload: { revision: 1, items: [], editable: false } },
      { id: 'c3', type: 'confirm', version: 1, state: 'interactive', payload: { revision: 1, digest: 'abc', items: [], projects: [] } },
      { id: 'c4', type: 'receipt', version: 1, state: 'submitted', payload: { receipt: { status: 'created', text: 'ok', entries: [] } } },
    ];
    for (const card of legacyCards) {
      expect(isUiCardDescriptor(card)).toBe(true);
    }

    const schemaFormCard: UiCardDescriptor = {
      id: 'c5',
      type: 'schema_form',
      version: 1,
      state: 'interactive',
      title: sampleForm.title,
      payload: { form: sampleForm },
    };
    const kvCard: UiCardDescriptor = {
      id: 'c6',
      type: 'kv_summary',
      version: 1,
      state: 'readonly',
      title: '运行摘要',
      payload: {
        description: '当前任务状态快照',
        entries: [
          { key: 'state', label: '状态', value: '执行中', badge: { label: '运行中', severity: 'info' } },
          { key: 'runId', label: 'Run ID', value: 'run_123', monospace: true },
        ],
      },
    };
    expect(isUiCardDescriptor(schemaFormCard)).toBe(true);
    expect(isUiCardDescriptor(kvCard)).toBe(true);

    expect(isUiCardDescriptor({ id: 'bad', type: 'future_widget', version: 1, state: 'readonly', payload: {} })).toBe(false);
    expect(isUiCardDescriptor({ id: 'bad2', type: 'kv_summary', version: 2, state: 'readonly', payload: { entries: [] } })).toBe(false);
    expect(isUiCardDescriptor({
      id: 'bad3',
      type: 'kv_summary',
      version: 1,
      state: 'readonly',
      payload: { entries: [{ key: 'k', label: 'L', value: 'V', badge: { label: 'B', severity: 'purple' } }] },
    })).toBe(false);
  });

  it('computes initial schema form values with defaults and overrides', () => {
    const initial = getInitialSchemaFormValues(sampleForm, { name: '自定义名称' });
    expect(initial).toEqual({
      name: '自定义名称',
      timeout: 30,
      enabled: true,
      mode: 'poll',
      token: '',
      notes: '',
    });
  });

  it('validates required fields, numeric bounds, and select options', () => {
    const invalid = validateSchemaFormValues(sampleForm, {
      name: '   ',
      timeout: 500,
      enabled: true,
      mode: 'invalid_mode',
      token: '',
      notes: '',
    });
    expect(invalid.name).toBe('请填写连接器名称。');
    expect(invalid.timeout).toBe('超时（秒）不能大于 300。');
    expect(invalid.mode).toBe('同步模式的选项无效。');
    expect(invalid.token).toBe('请填写API Token。');
    expect(invalid.enabled).toBeUndefined();
    expect(invalid.notes).toBeUndefined();

    const valid = validateSchemaFormValues(sampleForm, {
      name: '主仓库',
      timeout: 60,
      enabled: false,
      mode: 'webhook',
      token: 'ghp_example',
      notes: '',
    });
    expect(valid).toEqual({});
  });

  it('validates json fields for required presence and syntax', () => {
    const form: SchemaFormDescriptor = {
      schemaVersion: 1,
      id: 'json_form',
      title: 'JSON 配置',
      fields: [
        { key: 'payload', label: '参数 JSON', type: 'json', required: true },
        { key: 'extra', label: '附加 JSON', type: 'json' },
      ],
    };

    expect(validateSchemaFormValues(form, { payload: '   ', extra: '' })).toEqual({
      payload: '请填写参数 JSON。',
    });
    expect(validateSchemaFormValues(form, { payload: '{invalid', extra: '[]' })).toEqual({
      payload: '参数 JSON须为合法的 JSON。',
    });
    expect(validateSchemaFormValues(form, { payload: '{"ok":true}', extra: '' })).toEqual({});
  });
});
