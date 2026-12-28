import { useState, type FormEvent } from 'react';
import { Check, Eye, EyeOff } from 'lucide-react';

/**
 * Structurally mirrors `@afk/core` ui-protocol contracts.
 * Kept local until `@afk/core` is added to `apps/web/package.json`.
 */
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

export interface SchemaFormProps {
  form: SchemaFormDescriptor;
  initialValues?: SchemaFieldValues;
  disabled?: boolean;
  onChange?: (values: SchemaFieldValues) => void;
  onSubmit?: (values: SchemaFieldValues) => void;
}

export function SchemaForm({ form, initialValues, disabled = false, onChange, onSubmit }: SchemaFormProps) {
  const [values, setValues] = useState<SchemaFieldValues>(() => getInitialSchemaFormValues(form, initialValues));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});

  function updateValue(key: string, value: SchemaFieldValue) {
    setValues(previous => {
      const next = { ...previous, [key]: value };
      onChange?.(next);
      return next;
    });
    setErrors(previous => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const nextErrors = validateSchemaFormValues(form, values);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    onSubmit?.(values);
  }

  return <form className="afk-schema-form" aria-label={form.title} onSubmit={handleSubmit} noValidate>
    {form.description && <p className="afk-schema-form-desc">{form.description}</p>}
    <div className="afk-schema-form-fields">
      {form.fields.map(field => {
        const inputId = `afk-sf-${form.id}-${field.key}`;
        const value = values[field.key];
        const error = errors[field.key];
        const revealed = revealedSecrets[field.key] === true;

        if (field.type === 'boolean') {
          return <div key={field.key} className="afk-schema-field afk-schema-field-bool">
            <label className="afk-schema-toggle" htmlFor={inputId}>
              <input
                id={inputId}
                type="checkbox"
                checked={value === true}
                disabled={disabled}
                onChange={event => updateValue(field.key, event.target.checked)}
              />
              <span>
                <strong>{field.label}</strong>
                {field.description && <small>{field.description}</small>}
              </span>
            </label>
            {error && <p className="afk-schema-error" role="alert">{error}</p>}
          </div>;
        }

        return <div key={field.key} className="afk-schema-field">
          <label className="afk-schema-label" htmlFor={inputId}>
            <span>
              {field.label}
              {field.required && <span className="afk-schema-required" aria-hidden="true"> *</span>}
            </span>
            {field.envVar && <code className="afk-schema-env">{field.envVar}</code>}
          </label>
          {field.description && <p className="afk-schema-help">{field.description}</p>}
          {field.type === 'select' ? (
            <select
              id={inputId}
              className="afk-schema-control"
              value={typeof value === 'string' ? value : ''}
              required={field.required}
              disabled={disabled}
              aria-invalid={error ? true : undefined}
              onChange={event => updateValue(field.key, event.target.value)}
            >
              {(field.options ?? []).map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          ) : field.type === 'textarea' || field.type === 'json' ? (
            <textarea
              id={inputId}
              className={field.type === 'json' ? 'afk-schema-control afk-schema-textarea afk-env-input' : 'afk-schema-control afk-schema-textarea'}
              value={typeof value === 'string' ? value : ''}
              placeholder={field.placeholder ?? (field.type === 'json' ? '例如 [] 或 {}' : undefined)}
              required={field.required}
              disabled={disabled}
              rows={field.type === 'json' ? 4 : 3}
              spellCheck={field.type === 'json' ? false : undefined}
              aria-invalid={error ? true : undefined}
              onChange={event => updateValue(field.key, event.target.value)}
            />
          ) : field.type === 'secret' ? (
            <div className="afk-schema-secret-wrap">
              <input
                id={inputId}
                type={revealed ? 'text' : 'password'}
                className="afk-schema-control"
                value={typeof value === 'string' ? value : ''}
                placeholder={field.placeholder}
                required={field.required}
                disabled={disabled}
                autoComplete="off"
                aria-invalid={error ? true : undefined}
                onChange={event => updateValue(field.key, event.target.value)}
              />
              <button
                type="button"
                className="afk-schema-secret-toggle"
                aria-label={revealed ? `隐藏${field.label}` : `显示${field.label}`}
                disabled={disabled}
                onClick={() => setRevealedSecrets(previous => ({ ...previous, [field.key]: !revealed }))}
              >
                {revealed ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              </button>
            </div>
          ) : (
            <input
              id={inputId}
              type={field.type === 'number' ? 'number' : 'text'}
              className="afk-schema-control"
              value={value === undefined ? '' : String(value)}
              placeholder={field.placeholder}
              required={field.required}
              disabled={disabled}
              min={field.type === 'number' ? field.min : undefined}
              max={field.type === 'number' ? field.max : undefined}
              aria-invalid={error ? true : undefined}
              onChange={event => {
                if (field.type === 'number') {
                  updateValue(field.key, event.target.value === '' ? '' : Number(event.target.value));
                } else {
                  updateValue(field.key, event.target.value);
                }
              }}
            />
          )}
          {error && <p className="afk-schema-error" role="alert">{error}</p>}
        </div>;
      })}
    </div>
    {!disabled && onSubmit && <footer className="afk-card-ui-foot">
      <button type="submit" className="afk-button afk-chat-primary">
        <Check size={15} aria-hidden="true" /> {form.submitLabel ?? '提交'}
      </button>
    </footer>}
  </form>;
}
