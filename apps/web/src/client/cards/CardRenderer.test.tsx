import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CardRenderer, type KvSummaryCardData, type SchemaFormCardData } from './CardRenderer.js';
import { SchemaForm, getInitialSchemaFormValues, validateSchemaFormValues, type SchemaFormDescriptor } from './SchemaForm.js';

const sampleForm: SchemaFormDescriptor = {
  schemaVersion: 1,
  id: 'linear_setup',
  title: 'Linear 连接器配置',
  description: '填写 Linear API 连接参数',
  submitLabel: '保存并验证',
  fields: [
    { key: 'name', label: '连接器名称', type: 'string', required: true, placeholder: '主工作区' },
    { key: 'interval', label: '轮询间隔（秒）', type: 'number', defaultValue: 60, min: 10, max: 3600 },
    { key: 'autoSync', label: '自动同步', type: 'boolean', defaultValue: true, description: '定期拉取最新需求' },
    {
      key: 'scope',
      label: '同步范围',
      type: 'select',
      required: true,
      options: [
        { value: 'assigned', label: '仅指派给我的' },
        { value: 'team', label: '整个团队' },
      ],
    },
    { key: 'apiKey', label: 'API Key', type: 'secret', required: true, envVar: 'LINEAR_API_KEY' },
    { key: 'note', label: '备注', type: 'textarea', placeholder: '可选备注' },
  ],
};

describe('SchemaForm', () => {
  it('renders all supported field types, required marker, envVar, and submit button', () => {
    const html = renderToStaticMarkup(<SchemaForm form={sampleForm} onSubmit={() => {}} />);
    expect(html).toContain('Linear 连接器配置');
    expect(html).toContain('填写 Linear API 连接参数');
    expect(html).toContain('type="text"');
    expect(html).toContain('type="number"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('<select');
    expect(html).toContain('type="password"');
    expect(html).toContain('<textarea');
    expect(html).toContain('LINEAR_API_KEY');
    expect(html).toContain('保存并验证');
    expect(html).toContain('显示API Key');
  });

  it('hides submit button and disables inputs when disabled', () => {
    const html = renderToStaticMarkup(<SchemaForm form={sampleForm} disabled onSubmit={() => {}} />);
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('保存并验证');
  });

  it('validates required and numeric bounds correctly', () => {
    const initial = getInitialSchemaFormValues(sampleForm);
    expect(initial.interval).toBe(60);
    expect(initial.autoSync).toBe(true);
    expect(initial.scope).toBe('assigned');

    const errors = validateSchemaFormValues(sampleForm, {
      ...initial,
      name: '',
      interval: 2,
      apiKey: '  ',
    });
    expect(errors.name).toBe('请填写连接器名称。');
    expect(errors.interval).toBe('轮询间隔（秒）不能小于 10。');
    expect(errors.apiKey).toBe('请填写API Key。');
  });
});

describe('CardRenderer', () => {
  it('renders schema_form cards natively with submit button and actions', () => {
    const card: SchemaFormCardData = {
      id: 'card_sf_1',
      type: 'schema_form',
      version: 1,
      state: 'interactive',
      title: '配置 Linear',
      payload: {
        form: sampleForm,
        initialValues: { name: '研发团队' },
        actions: [{ id: 'cancel', label: '取消', variant: 'secondary' }],
      },
    };
    const html = renderToStaticMarkup(<CardRenderer
      card={card}
      handlers={{
        disabled: false,
        onClarifySubmit: () => {},
        onSchemaFormSubmit: () => {},
        onCardAction: () => {},
      }}
    />);
    expect(html).toContain('配置 Linear');
    expect(html).toContain('value="研发团队"');
    expect(html).toContain('保存并验证');
    expect(html).toContain('取消');
  });

  it('renders kv_summary cards with monospace values, badges, and actions', () => {
    const card: KvSummaryCardData = {
      id: 'card_kv_1',
      type: 'kv_summary',
      version: 1,
      state: 'interactive',
      title: '运行状态摘要',
      payload: {
        description: '最近一次执行结果',
        entries: [
          { key: 'status', label: '状态', value: '验证通过', badge: { label: '成功', severity: 'success' } },
          { key: 'commit', label: '提交', value: 'abc1234', monospace: true },
        ],
        actions: [{ id: 'retry', label: '重新运行', variant: 'danger' }],
      },
    };
    const html = renderToStaticMarkup(<CardRenderer
      card={card}
      handlers={{
        disabled: false,
        onClarifySubmit: () => {},
        onCardAction: () => {},
      }}
    />);
    expect(html).toContain('运行状态摘要');
    expect(html).toContain('最近一次执行结果');
    expect(html).toContain('验证通过');
    expect(html).toContain('afk-card-badge-success');
    expect(html).toContain('afk-card-kv-mono');
    expect(html).toContain('重新运行');
    expect(html).toContain('afk-card-action-danger');
  });

  it('keeps legacy plan/confirm/receipt fallback and unknown card degradation', () => {
    const html = renderToStaticMarkup(<CardRenderer
      card={{ id: 'u1', type: 'future_card', version: 1, state: 'readonly', title: '未知', payload: {} } as never}
      handlers={{ disabled: false, onClarifySubmit: () => {} }}
    />);
    expect(html).toContain('未知');
    expect(html).toContain('future_card');
    expect(html).toContain('暂不支持该卡片类型');
  });
});
