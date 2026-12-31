export type SchemaFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'secret'
  | 'textarea'
  | 'json';

export interface SchemaFieldOption {
  value: string;
  label: string;
  description?: string;
}

export type SchemaFieldValue = string | number | boolean;

export type SchemaFieldValues = Record<string, SchemaFieldValue>;

export interface SchemaFieldDescriptor {
  key: string;
  label: string;
  type: SchemaFieldType;
  required?: boolean;
  placeholder?: string;
  description?: string;
  options?: readonly SchemaFieldOption[];
  defaultValue?: SchemaFieldValue;
  envVar?: string;
  min?: number;
  max?: number;
}

export interface SchemaFormDescriptor {
  schemaVersion: 1;
  id: string;
  title: string;
  description?: string;
  fields: readonly SchemaFieldDescriptor[];
  submitLabel?: string;
}

export type UiActionVariant = 'primary' | 'secondary' | 'danger';

export type UiActionMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface UiActionDescriptor {
  id: string;
  label: string;
  variant?: UiActionVariant;
  endpoint?: string;
  method?: UiActionMethod;
  confirmMessage?: string;
}

export type WorkItemStatusSeverity =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger';

export interface WorkItemStatusBadge {
  label: string;
  severity: WorkItemStatusSeverity;
}

export type UiCardState = 'interactive' | 'submitted' | 'readonly' | 'expired';

export interface UiCardBase<TType extends string, TPayload> {
  id: string;
  type: TType;
  version: 1;
  state: UiCardState;
  title?: string;
  payload: TPayload;
}

export interface UiPlanItem {
  ref: string;
  project: string;
  title: string;
  description: string;
  dependsOn: string[];
  parentId?: string;
}

export interface UiReceiptEntry {
  ref: string;
  id?: string;
  status: string;
}

export interface UiReceipt {
  status: 'preview' | 'created' | 'uncertain' | 'failed';
  text: string;
  entries: UiReceiptEntry[];
}

export interface UiClarifyOption {
  id: string;
  label: string;
  description?: string;
}

export interface UiClarifyQuestion {
  id: string;
  prompt: string;
  mode: 'single' | 'multiple';
  options: UiClarifyOption[];
  allowOther?: boolean;
}

export type ClarifyCardDescriptor = UiCardBase<'clarify', {
  questions: UiClarifyQuestion[];
  submitLabel?: string;
}>;

export type PlanCardDescriptor = UiCardBase<'plan', {
  revision: number;
  items: UiPlanItem[];
  editable: boolean;
}>;

export type ConfirmCardDescriptor = UiCardBase<'confirm', {
  revision: number;
  digest: string;
  items: UiPlanItem[];
  projects: string[];
  receipt?: UiReceipt;
}>;

export type ReceiptCardDescriptor = UiCardBase<'receipt', {
  receipt: UiReceipt;
  digest?: string;
}>;

export type SchemaFormCardDescriptor = UiCardBase<'schema_form', {
  form: SchemaFormDescriptor;
  initialValues?: SchemaFieldValues;
  actions?: readonly UiActionDescriptor[];
}>;

export interface KvSummaryEntry {
  key: string;
  label: string;
  value: string;
  badge?: WorkItemStatusBadge;
  monospace?: boolean;
}

export type KvSummaryCardDescriptor = UiCardBase<'kv_summary', {
  description?: string;
  entries: readonly KvSummaryEntry[];
  actions?: readonly UiActionDescriptor[];
}>;

export type UnknownCardDescriptor = UiCardBase<string, object>;

export type UiCardDescriptor =
  | ClarifyCardDescriptor
  | PlanCardDescriptor
  | ConfirmCardDescriptor
  | ReceiptCardDescriptor
  | SchemaFormCardDescriptor
  | KvSummaryCardDescriptor;

const SCHEMA_FIELD_TYPES = new Set<string>([
  'string',
  'number',
  'boolean',
  'select',
  'secret',
  'textarea',
  'json',
]);

const UI_CARD_STATES = new Set<string>([
  'interactive',
  'submitted',
  'readonly',
  'expired',
]);

const KNOWN_UI_CARD_TYPES = new Set<string>([
  'clarify',
  'plan',
  'confirm',
  'receipt',
  'schema_form',
  'kv_summary',
]);

const BADGE_SEVERITIES = new Set<string>([
  'neutral',
  'info',
  'success',
  'warning',
  'danger',
]);

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getProp(target: object, key: string): unknown {
  return Reflect.get(target, key);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isSchemaFieldValue(value: unknown): value is SchemaFieldValue {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value))
    || typeof value === 'boolean';
}

export function isSchemaFieldType(value: unknown): value is SchemaFieldType {
  return typeof value === 'string' && SCHEMA_FIELD_TYPES.has(value);
}

export function isKnownUiCardType(type: string): boolean {
  return KNOWN_UI_CARD_TYPES.has(type);
}

function isSchemaFieldOption(value: unknown): value is SchemaFieldOption {
  if (!isPlainObject(value)) return false;
  return typeof getProp(value, 'value') === 'string'
    && isNonEmptyString(getProp(value, 'label'))
    && isOptionalString(getProp(value, 'description'));
}

export function isSchemaFieldDescriptor(value: unknown): value is SchemaFieldDescriptor {
  if (!isPlainObject(value)) return false;
  const key = getProp(value, 'key');
  const label = getProp(value, 'label');
  const type = getProp(value, 'type');
  const options = getProp(value, 'options');
  const defaultValue = getProp(value, 'defaultValue');

  if (!isNonEmptyString(key) || !isNonEmptyString(label) || !isSchemaFieldType(type)) return false;
  if (!isOptionalBoolean(getProp(value, 'required'))) return false;
  if (!isOptionalString(getProp(value, 'placeholder'))) return false;
  if (!isOptionalString(getProp(value, 'description'))) return false;
  if (!isOptionalString(getProp(value, 'envVar'))) return false;
  if (!isOptionalNumber(getProp(value, 'min')) || !isOptionalNumber(getProp(value, 'max'))) return false;
  if (defaultValue !== undefined && !isSchemaFieldValue(defaultValue)) return false;
  if (options !== undefined && (!Array.isArray(options) || !options.every(isSchemaFieldOption))) return false;
  return true;
}

export function isSchemaFormDescriptor(value: unknown): value is SchemaFormDescriptor {
  if (!isPlainObject(value)) return false;
  const fields = getProp(value, 'fields');
  return getProp(value, 'schemaVersion') === 1
    && isNonEmptyString(getProp(value, 'id'))
    && isNonEmptyString(getProp(value, 'title'))
    && isOptionalString(getProp(value, 'description'))
    && isOptionalString(getProp(value, 'submitLabel'))
    && Array.isArray(fields)
    && fields.every(isSchemaFieldDescriptor);
}

function isWorkItemStatusBadge(value: unknown): value is WorkItemStatusBadge {
  if (!isPlainObject(value)) return false;
  const severity = getProp(value, 'severity');
  return isNonEmptyString(getProp(value, 'label'))
    && typeof severity === 'string'
    && BADGE_SEVERITIES.has(severity);
}

function isKvSummaryEntry(value: unknown): value is KvSummaryEntry {
  if (!isPlainObject(value)) return false;
  const badge = getProp(value, 'badge');
  return isNonEmptyString(getProp(value, 'key'))
    && isNonEmptyString(getProp(value, 'label'))
    && typeof getProp(value, 'value') === 'string'
    && isOptionalBoolean(getProp(value, 'monospace'))
    && (badge === undefined || isWorkItemStatusBadge(badge));
}

export function isUiCardDescriptor(value: unknown): value is UiCardDescriptor {
  if (!isPlainObject(value)) return false;
  const id = getProp(value, 'id');
  const type = getProp(value, 'type');
  const version = getProp(value, 'version');
  const state = getProp(value, 'state');
  const title = getProp(value, 'title');
  const payload = getProp(value, 'payload');

  if (!isNonEmptyString(id)) return false;
  if (typeof type !== 'string' || !KNOWN_UI_CARD_TYPES.has(type)) return false;
  if (version !== 1) return false;
  if (typeof state !== 'string' || !UI_CARD_STATES.has(state)) return false;
  if (!isOptionalString(title)) return false;
  if (!isPlainObject(payload)) return false;

  switch (type) {
    case 'clarify':
      return Array.isArray(getProp(payload, 'questions'))
        && isOptionalString(getProp(payload, 'submitLabel'));
    case 'plan':
      return typeof getProp(payload, 'revision') === 'number'
        && Array.isArray(getProp(payload, 'items'))
        && typeof getProp(payload, 'editable') === 'boolean';
    case 'confirm':
      return typeof getProp(payload, 'revision') === 'number'
        && typeof getProp(payload, 'digest') === 'string'
        && Array.isArray(getProp(payload, 'items'))
        && Array.isArray(getProp(payload, 'projects'));
    case 'receipt':
      return isPlainObject(getProp(payload, 'receipt'))
        && isOptionalString(getProp(payload, 'digest'));
    case 'schema_form':
      return isSchemaFormDescriptor(getProp(payload, 'form'));
    case 'kv_summary': {
      const entries = getProp(payload, 'entries');
      return isOptionalString(getProp(payload, 'description'))
        && Array.isArray(entries)
        && entries.every(isKvSummaryEntry);
    }
    default:
      return false;
  }
}

export function getInitialSchemaFormValues(
  form: SchemaFormDescriptor,
  overrides?: SchemaFieldValues,
): SchemaFieldValues {
  const result: SchemaFieldValues = {};
  for (const field of form.fields) {
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, field.key)) {
      result[field.key] = overrides[field.key];
      continue;
    }
    if (field.defaultValue !== undefined) {
      result[field.key] = field.defaultValue;
      continue;
    }
    if (field.type === 'boolean') {
      result[field.key] = false;
    } else if (field.type === 'select') {
      result[field.key] = field.options?.[0]?.value ?? '';
    } else {
      result[field.key] = '';
    }
  }
  return result;
}

export function validateSchemaFormValues(
  form: SchemaFormDescriptor,
  values: SchemaFieldValues,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    const raw = values[field.key];
    if (field.type === 'boolean') {
      if (raw !== undefined && typeof raw !== 'boolean') {
        errors[field.key] = `${field.label}须为开关值。`;
      }
      continue;
    }
    if (field.type === 'number') {
      const empty = raw === undefined || raw === '';
      if (empty) {
        if (field.required) errors[field.key] = `请填写${field.label}。`;
        continue;
      }
      const num = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(num)) {
        errors[field.key] = `${field.label}须为有效数字。`;
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors[field.key] = `${field.label}不能小于 ${field.min}。`;
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors[field.key] = `${field.label}不能大于 ${field.max}。`;
      }
      continue;
    }
    if (field.type === 'select') {
      const str = typeof raw === 'string' ? raw : '';
      if (!str && field.required) {
        errors[field.key] = `请选择${field.label}。`;
        continue;
      }
      if (str && field.options && !field.options.some(option => option.value === str)) {
        errors[field.key] = `${field.label}的选项无效。`;
      }
      continue;
    }
    if (field.type === 'json') {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) {
        if (field.required) errors[field.key] = `请填写${field.label}。`;
        continue;
      }
      try {
        JSON.parse(text);
      } catch {
        errors[field.key] = `${field.label}须为合法的 JSON。`;
      }
      continue;
    }
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text && field.required) {
      errors[field.key] = `请填写${field.label}。`;
    }
  }
  return errors;
}
