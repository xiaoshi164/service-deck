import { isDeepStrictEqual } from 'node:util';
import type { McpToolSchemaIssue } from '../shared/types.js';

export interface ToolSchemaValidationResult {
  valid: boolean;
  schema: Record<string, unknown>;
  issues: McpToolSchemaIssue[];
}

const VALID_JSON_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

const MAX_SCHEMA_DEPTH = 16;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Validate exposed MCP tool name for strict clients (Antigravity / Gemini / Claude / Cursor).
 * Must be 1..44 chars (leaving >=20 chars for client prefixes like `mcp_servicedeck_`),
 * start with an ASCII letter or underscore, and contain only `[A-Za-z0-9_-]`.
 */
export function isValidExposedMcpToolName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_-]{0,43}$/.test(name);
}

function isNullSchemaBranch(branch: unknown): boolean {
  if (!isPlainObject(branch)) return false;
  if (branch.type === 'null') return true;
  if (Array.isArray(branch.enum) && branch.enum.length === 1 && branch.enum[0] === null) {
    return true;
  }
  return false;
}

function resolveLocalRef(
  ref: string,
  defs: Record<string, Record<string, unknown>>
): { key: string; target: Record<string, unknown> } | null {
  let key: string | null = null;
  if (ref.startsWith('#/$defs/')) {
    key = ref.slice('#/$defs/'.length);
  } else if (ref.startsWith('#/definitions/')) {
    key = ref.slice('#/definitions/'.length);
  }
  if (!key || key.includes('/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    // A malformed fragment belongs to this tool, not the whole upstream.
    return null;
  }
  if (decoded.includes('/')) return null;
  decoded = decoded.replaceAll('~1', '/').replaceAll('~0', '~');
  const target = defs[decoded];
  if (!target || !isPlainObject(target)) return null;
  return { key: decoded, target };
}

function sanitizeSchemaNode(
  raw: unknown,
  pathStr: string,
  defs: Record<string, Record<string, unknown>>,
  activeRefs: Set<string>,
  depth: number,
  issues: McpToolSchemaIssue[]
): { ok: boolean; node: Record<string, unknown> } {
  if (depth > MAX_SCHEMA_DEPTH) {
    issues.push({
      path: pathStr,
      severity: 'error',
      message: `Schema 嵌套深度超过 ${MAX_SCHEMA_DEPTH} 层（可能存在循环引用）`,
    });
    return { ok: false, node: {} };
  }

  if (!isPlainObject(raw)) {
    issues.push({
      path: pathStr,
      severity: 'error',
      message: 'Schema 节点必须是 JSON 对象',
    });
    return { ok: false, node: {} };
  }

  if (raw.allOf !== undefined && (raw.$ref !== undefined || raw.anyOf !== undefined || raw.oneOf !== undefined)) {
    issues.push({ path: pathStr, severity: 'error', message: '无法安全合并 allOf 与其他组合约束' });
    return { ok: false, node: {} };
  }

  // 1. Resolve internal $ref
  if (typeof raw.$ref === 'string') {
    const refStr = raw.$ref.trim();
    const resolved = resolveLocalRef(refStr, defs);
    if (!resolved) {
      issues.push({
        path: `${pathStr}.$ref`,
        severity: 'error',
        message: `包含无法解析或外部的 $ref 引用: "${refStr}"`,
      });
      return { ok: false, node: {} };
    }
    if (activeRefs.has(resolved.key)) {
      issues.push({
        path: `${pathStr}.$ref`,
        severity: 'error',
        message: `检测到循环 $ref 引用: "${refStr}"`,
      });
      return { ok: false, node: {} };
    }
    activeRefs.add(resolved.key);
    const inlined = sanitizeSchemaNode(resolved.target, pathStr, defs, activeRefs, depth + 1, issues);
    activeRefs.delete(resolved.key);
    if (!inlined.ok) return { ok: false, node: {} };

    const merged: Record<string, unknown> = { ...inlined.node };
    if (typeof raw.description === 'string' && !merged.description) {
      merged.description = raw.description;
    }
    if (raw.default !== undefined && merged.default === undefined) {
      merged.default = raw.default;
    }
    issues.push({
      path: pathStr,
      severity: 'fixed',
      message: `已内联解析本地 $ref 引用 (${refStr})`,
    });
    return { ok: true, node: merged };
  } else if (raw.$ref !== undefined) {
    issues.push({
      path: `${pathStr}.$ref`,
      severity: 'error',
      message: '$ref 必须是字符串',
    });
    return { ok: false, node: {} };
  }

  // 2. Handle anyOf / oneOf (including semantically equivalent nullable collapse)
  for (const combiner of ['anyOf', 'oneOf'] as const) {
    if (raw[combiner] !== undefined) {
      if (!Array.isArray(raw[combiner]) || (raw[combiner] as unknown[]).length === 0) {
        issues.push({
          path: `${pathStr}.${combiner}`,
          severity: 'error',
          message: `${combiner} 必须是非空数组`,
        });
        return { ok: false, node: {} };
      }
      const branches = raw[combiner] as unknown[];
      const hasNull = branches.some((b) => isNullSchemaBranch(b));
      const nonNullBranches = branches.filter((b) => !isNullSchemaBranch(b));

      // Semantically equivalent collapse for Optional<T> (e.g. anyOf: [T, {type: "null"}]) or single-branch wrapper
      if (nonNullBranches.length === 1 && (hasNull || branches.length === 1)) {
        const inner = sanitizeSchemaNode(
          nonNullBranches[0],
          `${pathStr}.${combiner}[0]`,
          defs,
          activeRefs,
          depth + 1,
          issues
        );
        if (!inner.ok) return { ok: false, node: {} };
        const collapsed: Record<string, unknown> = { ...inner.node };
        if (hasNull) collapsed.nullable = true;
        if (typeof raw.description === 'string' && !collapsed.description) {
          collapsed.description = raw.description;
        }
        if (raw.default !== undefined && collapsed.default === undefined) {
          collapsed.default = raw.default;
        }
        issues.push({
          path: pathStr,
          severity: 'fixed',
          message: hasNull
            ? `已将可空 ${combiner} 规范化为标准单类型结构`
            : `已展平单分支 ${combiner} 结构`,
        });
        return { ok: true, node: collapsed };
      }

      // Multiple non-null branches: validate each branch cleanly
      const sanitizedBranches: Record<string, unknown>[] = [];
      let allValid = true;
      for (let i = 0; i < branches.length; i++) {
        const br = sanitizeSchemaNode(
          branches[i],
          `${pathStr}.${combiner}[${i}]`,
          defs,
          activeRefs,
          depth + 1,
          issues
        );
        if (!br.ok) allValid = false;
        else sanitizedBranches.push(br.node);
      }
      if (!allValid) return { ok: false, node: {} };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === '$schema' || k === '$id' || k === '$defs' || k === 'definitions') continue;
        if (k === combiner) out[k] = sanitizedBranches;
        else out[k] = v;
      }
      return { ok: true, node: out };
    }
  }

  // 4. Copy safe base fields (stripping meta keywords that strict clients reject)
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '$schema' || k === '$id' || k === '$defs' || k === 'definitions') continue;
    out[k] = v;
  }

  // 5. Validate / normalize `type`
  let effectiveType: string | undefined;
  if (out.type !== undefined) {
    if (typeof out.type === 'string') {
      if (!VALID_JSON_SCHEMA_TYPES.has(out.type)) {
        issues.push({
          path: pathStr,
          severity: 'error',
          message: `参数类型定义不合法: "${out.type}"`,
        });
        return { ok: false, node: {} };
      }
      effectiveType = out.type;
    } else if (Array.isArray(out.type)) {
      const rawTypes = out.type as unknown[];
      if (rawTypes.length === 0 || !rawTypes.every((t) => typeof t === 'string' && VALID_JSON_SCHEMA_TYPES.has(t))) {
        issues.push({
          path: pathStr,
          severity: 'error',
          message: `参数联合类型包含非法类型定义: ${JSON.stringify(out.type)}`,
        });
        return { ok: false, node: {} };
      }
      const strTypes = rawTypes as string[];
      const hasNull = strTypes.includes('null');
      const nonNull = strTypes.filter((t) => t !== 'null');
      if (nonNull.length === 1) {
        effectiveType = nonNull[0];
        out.type = effectiveType;
        if (hasNull) out.nullable = true;
        issues.push({
          path: pathStr,
          severity: 'fixed',
          message: `已将联合类型 [${strTypes.join(', ')}] 规范化为标准单类型 "${effectiveType}"`,
        });
      } else {
        issues.push({
          path: pathStr,
          severity: 'error',
          message: `多类型联合数组 [${strTypes.join(', ')}] 无法无损转为单类型，存在客户端解析风险`,
        });
        return { ok: false, node: {} };
      }
    } else {
      issues.push({
        path: pathStr,
        severity: 'error',
        message: '参数 type 字段必须是字符串或类型数组',
      });
      return { ok: false, node: {} };
    }
  }

  // 6. Validate `enum`
  if (out.enum !== undefined) {
    if (!Array.isArray(out.enum) || out.enum.length === 0) {
      issues.push({
        path: `${pathStr}.enum`,
        severity: 'error',
        message: 'enum 必须是非空数组',
      });
      return { ok: false, node: {} };
    }
  }

  // 7. Validate `array` items
  if (effectiveType === 'array') {
    if (out.items === undefined || out.items === null) {
      issues.push({
        path: `${pathStr}.items`,
        severity: 'error',
        message: 'array 类型缺少必需的 items 定义',
      });
      return { ok: false, node: {} };
    }
    if (!isPlainObject(out.items)) {
      issues.push({
        path: `${pathStr}.items`,
        severity: 'error',
        message: 'array 的 items 必须是单个 JSON Schema 对象',
      });
      return { ok: false, node: {} };
    }
    const itemsRes = sanitizeSchemaNode(
      out.items,
      `${pathStr}.items`,
      defs,
      activeRefs,
      depth + 1,
      issues
    );
    if (!itemsRes.ok) return { ok: false, node: {} };
    out.items = itemsRes.node;
  }

  // 8. Validate nested `object` properties & required
  if (out.properties !== undefined) {
    if (!isPlainObject(out.properties)) {
      issues.push({
        path: `${pathStr}.properties`,
        severity: 'error',
        message: 'properties 必须是键值对象',
      });
      return { ok: false, node: {} };
    }
    const sanitizedProps: Record<string, unknown> = Object.create(null);
    let propsOk = true;
    for (const [propKey, propSchema] of Object.entries(out.properties)) {
      const childRes = sanitizeSchemaNode(
        propSchema,
        `${pathStr}.properties.${propKey}`,
        defs,
        activeRefs,
        depth + 1,
        issues
      );
      if (!childRes.ok) propsOk = false;
      else sanitizedProps[propKey] = childRes.node;
    }
    if (!propsOk) return { ok: false, node: {} };
    out.properties = sanitizedProps;
  }

  // Merge before checking required, since it may refer to a property from another branch.
  if (out.allOf !== undefined) {
    const fail = (message: string) => {
      issues.push({ path: pathStr + '.allOf', severity: 'error', message });
      return { ok: false, node: {} };
    };
    if (!Array.isArray(out.allOf) || !out.allOf.length) return fail('allOf 必须是非空数组');
    if (out.type !== undefined && out.type !== 'object') return fail('allOf 只支持对象合并');
    if (out.required !== undefined && !Array.isArray(out.required)) return fail('required 必须是数组');
    const props = (out.properties ?? Object.create(null)) as Record<string, unknown>;
    const required = new Set<unknown>(out.required as unknown[] | undefined);
    const closed = out.additionalProperties !== undefined && out.additionalProperties !== true;
    for (const [i, branch] of out.allOf.entries()) {
      const sub = sanitizeSchemaNode(branch, pathStr + '.allOf[' + i + ']', defs, activeRefs, depth + 1, issues);
      if (!sub.ok) return sub;
      if ((sub.node.type !== undefined && sub.node.type !== 'object') ||
          Object.keys(sub.node).some(k => !['type', 'properties', 'required', 'description', 'title'].includes(k))) {
        return fail('allOf 分支包含无法安全合并的约束');
      }
      if (isPlainObject(sub.node.properties)) {
        for (const [key, value] of Object.entries(sub.node.properties)) {
          if (Object.hasOwn(props, key)) {
            if (!isDeepStrictEqual(props[key], value)) return fail('allOf 属性定义冲突: ' + key);
          } else {
            if (closed) return fail('allOf 属性与根节点 additionalProperties 冲突: ' + key);
            props[key] = value;
          }
        }
      }
      if (Array.isArray(sub.node.required)) sub.node.required.forEach(key => required.add(key));
    }
    delete out.allOf;
    out.type = 'object';
    out.properties = props;
    if (required.size) out.required = [...required];
    issues.push({ path: pathStr, severity: 'fixed', message: '已合并 allOf 对象分支并保留根节点约束' });
  }

  if (out.required !== undefined) {
    if (!Array.isArray(out.required) || !out.required.every((r) => typeof r === 'string' && r.length > 0)) {
      issues.push({
        path: `${pathStr}.required`,
        severity: 'error',
        message: 'required 必须是非空字符串数组',
      });
      return { ok: false, node: {} };
    }
    if (isPlainObject(out.properties)) {
      const propKeys = new Set(Object.keys(out.properties));
      for (const reqKey of out.required as string[]) {
        if (!propKeys.has(reqKey)) {
          issues.push({
            path: `${pathStr}.required`,
            severity: 'error',
            message: `required 引用了 properties 中不存在的参数: "${reqKey}"`,
          });
          return { ok: false, node: {} };
        }
      }
    }
  }

  return { ok: true, node: out };
}

export function validateAndSanitizeToolSchema(rawSchema: unknown): ToolSchemaValidationResult {
  const issues: McpToolSchemaIssue[] = [];

  if (rawSchema === undefined || rawSchema === null) {
    issues.push({
      path: 'inputSchema',
      severity: 'fixed',
      message: '缺失 inputSchema，已补全标准空对象结构',
    });
    return {
      valid: true,
      schema: { type: 'object', properties: {} },
      issues,
    };
  }

  if (!isPlainObject(rawSchema)) {
    issues.push({
      path: 'inputSchema',
      severity: 'error',
      message: 'inputSchema 必须是 JSON 对象',
    });
    return {
      valid: false,
      schema: { type: 'object', properties: {} },
      issues,
    };
  }

  // Collect local $defs / definitions for $ref resolution
  const defs: Record<string, Record<string, unknown>> = {};
  for (const defsKey of ['$defs', 'definitions'] as const) {
    const rawDefs = rawSchema[defsKey];
    if (isPlainObject(rawDefs)) {
      for (const [k, v] of Object.entries(rawDefs)) {
        if (isPlainObject(v)) defs[k] = v;
      }
    }
  }

  // Validate root type
  const workingRoot: Record<string, unknown> = { ...rawSchema };
  if (workingRoot.type === undefined) {
    if (workingRoot.properties === undefined || isPlainObject(workingRoot.properties)) {
      workingRoot.type = 'object';
      issues.push({
        path: 'inputSchema.type',
        severity: 'fixed',
        message: '根节点缺失 type，已补全为 "object"',
      });
    }
  } else if (workingRoot.type !== 'object') {
    issues.push({
      path: 'inputSchema.type',
      severity: 'error',
      message: `工具根 inputSchema.type 必须为 "object"（当前为 ${JSON.stringify(workingRoot.type)}）`,
    });
    return {
      valid: false,
      schema: { type: 'object', properties: {} },
      issues,
    };
  }

  if (workingRoot.properties === undefined) {
    workingRoot.properties = {};
    issues.push({
      path: 'inputSchema.properties',
      severity: 'fixed',
      message: '根节点缺失 properties，已补全空对象 {}',
    });
  } else if (!isPlainObject(workingRoot.properties)) {
    issues.push({
      path: 'inputSchema.properties',
      severity: 'error',
      message: 'inputSchema.properties 必须是键值对象',
    });
    return {
      valid: false,
      schema: { type: 'object', properties: {} },
      issues,
    };
  }

  const res = sanitizeSchemaNode(workingRoot, 'inputSchema', defs, new Set(), 0, issues);
  const hasError = !res.ok || issues.some((i) => i.severity === 'error');
  if (hasError) {
    return {
      valid: false,
      schema: { type: 'object', properties: {} },
      issues,
    };
  }

  if (res.node.type !== 'object') {
    res.node.type = 'object';
  }
  if (!isPlainObject(res.node.properties)) {
    res.node.properties = {};
  }

  return {
    valid: true,
    schema: res.node,
    issues,
  };
}
