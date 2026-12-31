import { z } from 'zod';
import type { PluginConfigSchema } from '../../plugin-sdk/profile.js';

type ZodAnyDef = {
  typeName?: string;
  description?: string;
  innerType?: z.ZodTypeAny;
  defaultValue?: () => unknown;
  schema?: z.ZodTypeAny;
  shape?: () => Record<string, z.ZodTypeAny>;
  type?: z.ZodTypeAny;
  valueType?: z.ZodTypeAny;
  values?: readonly string[];
  value?: unknown;
  options?: readonly z.ZodTypeAny[];
  checks?: readonly { kind: string; value?: number; inclusive?: boolean }[];
};

function getDef(schema: z.ZodTypeAny): ZodAnyDef {
  return (schema as unknown as { _def?: ZodAnyDef })._def ?? {};
}

function unwrapSchema(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  hasDefault: boolean;
  defaultValue?: unknown;
  description?: string;
} {
  let current = schema;
  let optional = false;
  let hasDefault = false;
  let defaultValue: unknown;
  let description: string | undefined;

  for (let depth = 0; depth < 12; depth += 1) {
    const def = getDef(current);
    if (!description && typeof def.description === 'string') {
      description = def.description;
    }
    if (def.typeName === 'ZodOptional') {
      optional = true;
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === 'ZodDefault') {
      optional = true;
      hasDefault = true;
      try {
        defaultValue = def.defaultValue?.();
      } catch {
        defaultValue = undefined;
      }
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === 'ZodCatch' || def.typeName === 'ZodNullable' || def.typeName === 'ZodReadonly') {
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === 'ZodEffects') {
      if (def.schema) {
        current = def.schema;
        continue;
      }
    }
    break;
  }

  return { inner: current, optional, hasDefault, defaultValue, description };
}

function isPrimitiveJson(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean';
}

function convertNode(schema: z.ZodTypeAny, depth: number): PluginConfigSchema {
  if (depth > 8) return { type: 'object' };
  const { inner, hasDefault, defaultValue, description } = unwrapSchema(schema);
  const def = getDef(inner);
  const base: PluginConfigSchema = {
    ...(description ? { description } : {}),
    ...(hasDefault && isPrimitiveJson(defaultValue) ? { default: defaultValue } : {}),
  };

  switch (def.typeName) {
    case 'ZodString': {
      const checks = def.checks ?? [];
      const minLen = checks.find(c => c.kind === 'min')?.value;
      const maxLen = checks.find(c => c.kind === 'max')?.value;
      return {
        ...base,
        type: 'string',
        ...(typeof minLen === 'number' ? { minLength: minLen } : {}),
        ...(typeof maxLen === 'number' ? { maxLength: maxLen } : {}),
      };
    }
    case 'ZodNumber': {
      const checks = def.checks ?? [];
      const isInt = checks.some(c => c.kind === 'int');
      const min = checks.find(c => c.kind === 'min')?.value;
      const max = checks.find(c => c.kind === 'max')?.value;
      return {
        ...base,
        type: isInt ? 'integer' : 'number',
        ...(typeof min === 'number' ? { minimum: min } : {}),
        ...(typeof max === 'number' ? { maximum: max } : {}),
      };
    }
    case 'ZodBoolean':
      return { ...base, type: 'boolean' };
    case 'ZodEnum':
      return {
        ...base,
        type: 'string',
        ...(def.values ? { enum: [...def.values] } : {}),
      };
    case 'ZodLiteral': {
      const val = def.value;
      if (typeof val === 'string') return { ...base, type: 'string', enum: [val] };
      if (typeof val === 'number') return { ...base, type: 'number', enum: [val] };
      if (typeof val === 'boolean') return { ...base, type: 'boolean', enum: [val] };
      return { ...base, type: 'string' };
    }
    case 'ZodArray':
      return {
        ...base,
        type: 'array',
        ...(def.type ? { items: convertNode(def.type, depth + 1) } : {}),
      };
    case 'ZodRecord':
      return {
        ...base,
        type: 'object',
        ...(def.valueType ? { additionalProperties: convertNode(def.valueType, depth + 1) } : {}),
      };
    case 'ZodObject': {
      const shape = def.shape?.() ?? {};
      const properties: Record<string, PluginConfigSchema> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        const unwrapped = unwrapSchema(fieldSchema);
        properties[key] = convertNode(fieldSchema, depth + 1);
        if (!unwrapped.optional) required.push(key);
      }
      return {
        ...base,
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
      };
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const options = def.options ?? [];
      if (options.length === 0) return { ...base, type: 'object' };
      // If all options are string/number literals, collapse into enum.
      const literalValues = options.map(opt => {
        const innerDef = getDef(unwrapSchema(opt).inner);
        return innerDef.typeName === 'ZodLiteral' ? innerDef.value : undefined;
      });
      if (literalValues.every(v => typeof v === 'string' || typeof v === 'number')) {
        return { ...base, type: typeof literalValues[0] === 'number' ? 'number' : 'string', enum: literalValues as (string | number)[] };
      }
      // For object unions (e.g. transport: cli | http), merge properties so form renders usable fields.
      const mergedProps: Record<string, PluginConfigSchema> = {};
      let allObjects = true;
      for (const opt of options) {
        const converted = convertNode(opt, depth + 1);
        if (converted.type === 'object' && converted.properties) {
          for (const [k, v] of Object.entries(converted.properties)) {
            if (!mergedProps[k]) mergedProps[k] = v;
            else if (v.enum && mergedProps[k].enum) {
              mergedProps[k] = {
                ...mergedProps[k],
                enum: [...new Set([...mergedProps[k].enum, ...v.enum])],
              };
            }
          }
        } else {
          allObjects = false;
        }
      }
      if (allObjects && Object.keys(mergedProps).length > 0) {
        return { ...base, type: 'object', properties: mergedProps };
      }
      // Fallback to first primitive type if present (e.g. string | number).
      const first = convertNode(options[0], depth + 1);
      return { ...base, ...first };
    }
    default:
      return { ...base, type: 'string' };
  }
}

export function zodToPluginConfigSchema(schema: z.ZodTypeAny): PluginConfigSchema | undefined {
  const converted = convertNode(schema, 0);
  if (converted.type !== 'object' || !converted.properties || Object.keys(converted.properties).length === 0) {
    return undefined;
  }
  return converted;
}
