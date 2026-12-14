use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSchemaIssue {
    pub path: String,
    pub severity: String, // "fixed" | "error"
    pub message: String,
}

pub struct ToolSchemaValidationResult {
    pub valid: bool,
    pub schema: Value,
    pub issues: Vec<McpToolSchemaIssue>,
}

const MAX_SCHEMA_DEPTH: usize = 16;

fn is_valid_json_schema_type(s: &str) -> bool {
    matches!(
        s,
        "string" | "number" | "integer" | "boolean" | "object" | "array" | "null"
    )
}

/// Validate exposed MCP tool name for strict clients (Antigravity / Gemini / Claude / Cursor).
/// Must be 1..44 chars, start with an ASCII letter or underscore, and contain only `[A-Za-z0-9_-]`.
pub fn is_valid_exposed_mcp_tool_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 44 {
        return false;
    }
    let bytes = name.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_null_schema_branch(branch: &Value) -> bool {
    let Some(obj) = branch.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) == Some("null") {
        return true;
    }
    if let Some(arr) = obj.get("enum").and_then(|v| v.as_array()) {
        if arr.len() == 1 && arr[0].is_null() {
            return true;
        }
    }
    false
}

fn resolve_local_ref<'a>(
    ref_str: &str,
    defs: &'a HashMap<String, Value>,
) -> Option<(String, &'a Value)> {
    let key = ref_str
        .strip_prefix("#/$defs/")
        .or_else(|| ref_str.strip_prefix("#/definitions/"))?;
    if key.is_empty() || key.contains('/') {
        return None;
    }
    // percent_decode_str tolerates stray '%' characters. Reject those like decodeURIComponent.
    if key.split('%').skip(1).any(|part| {
        part.len() < 2 || !part.as_bytes()[..2].iter().all(u8::is_ascii_hexdigit)
    }) {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(key).decode_utf8().ok()?;
    if decoded.contains('/') {
        return None;
    }
    let key = decoded.replace("~1", "/").replace("~0", "~");
    let target = defs.get(&key)?;
    if !target.is_object() {
        return None;
    }
    Some((key, target))
}

fn sanitize_schema_node(
    raw: &Value,
    path_str: &str,
    defs: &HashMap<String, Value>,
    active_refs: &mut HashSet<String>,
    depth: usize,
    issues: &mut Vec<McpToolSchemaIssue>,
) -> Option<Map<String, Value>> {
    if depth > MAX_SCHEMA_DEPTH {
        issues.push(McpToolSchemaIssue {
            path: path_str.to_string(),
            severity: "error".into(),
            message: format!("Schema 嵌套深度超过 {} 层（可能存在循环引用）", MAX_SCHEMA_DEPTH),
        });
        return None;
    }

    let Some(obj) = raw.as_object() else {
        issues.push(McpToolSchemaIssue {
            path: path_str.to_string(),
            severity: "error".into(),
            message: "Schema 节点必须是 JSON 对象".into(),
        });
        return None;
    };

    if obj.contains_key("allOf") && ["$ref", "anyOf", "oneOf"].iter().any(|k| obj.contains_key(*k)) {
        issues.push(McpToolSchemaIssue {
            path: path_str.to_string(),
            severity: "error".into(),
            message: "无法安全合并 allOf 与其他组合约束".into(),
        });
        return None;
    }

    // 1. Resolve internal $ref
    if let Some(ref_val) = obj.get("$ref") {
        let Some(ref_str) = ref_val.as_str().map(str::trim) else {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.$ref", path_str),
                severity: "error".into(),
                message: "$ref 必须是字符串".into(),
            });
            return None;
        };
        let Some((key, target)) = resolve_local_ref(ref_str, defs) else {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.$ref", path_str),
                severity: "error".into(),
                message: format!("包含无法解析或外部的 $ref 引用: \"{}\"", ref_str),
            });
            return None;
        };
        if active_refs.contains(&key) {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.$ref", path_str),
                severity: "error".into(),
                message: format!("检测到循环 $ref 引用: \"{}\"", ref_str),
            });
            return None;
        }
        active_refs.insert(key.clone());
        let inlined = sanitize_schema_node(target, path_str, defs, active_refs, depth + 1, issues);
        active_refs.remove(&key);
        let mut merged = inlined?;
        if let Some(desc) = obj.get("description").and_then(|v| v.as_str()) {
            merged
                .entry("description".to_string())
                .or_insert_with(|| Value::String(desc.to_string()));
        }
        if let Some(def) = obj.get("default") {
            merged
                .entry("default".to_string())
                .or_insert_with(|| def.clone());
        }
        issues.push(McpToolSchemaIssue {
            path: path_str.to_string(),
            severity: "fixed".into(),
            message: format!("已内联解析本地 $ref 引用 ({})", ref_str),
        });
        return Some(merged);
    }

    // 2. Handle anyOf / oneOf
    for combiner in ["anyOf", "oneOf"] {
        if let Some(comb_val) = obj.get(combiner) {
            let Some(branches) = comb_val.as_array() else {
                issues.push(McpToolSchemaIssue {
                    path: format!("{}.{}", path_str, combiner),
                    severity: "error".into(),
                    message: format!("{} 必须是非空数组", combiner),
                });
                return None;
            };
            if branches.is_empty() {
                issues.push(McpToolSchemaIssue {
                    path: format!("{}.{}", path_str, combiner),
                    severity: "error".into(),
                    message: format!("{} 必须是非空数组", combiner),
                });
                return None;
            }
            let has_null = branches.iter().any(is_null_schema_branch);
            let non_null: Vec<&Value> = branches
                .iter()
                .filter(|b| !is_null_schema_branch(b))
                .collect();

            if non_null.len() == 1 && (has_null || branches.len() == 1) {
                let mut collapsed = sanitize_schema_node(
                    non_null[0],
                    &format!("{}.{}[0]", path_str, combiner),
                    defs,
                    active_refs,
                    depth + 1,
                    issues,
                )?;
                if has_null {
                    collapsed.insert("nullable".into(), Value::Bool(true));
                }
                if let Some(desc) = obj.get("description").and_then(|v| v.as_str()) {
                    collapsed
                        .entry("description".to_string())
                        .or_insert_with(|| Value::String(desc.to_string()));
                }
                if let Some(def) = obj.get("default") {
                    collapsed
                        .entry("default".to_string())
                        .or_insert_with(|| def.clone());
                }
                issues.push(McpToolSchemaIssue {
                    path: path_str.to_string(),
                    severity: "fixed".into(),
                    message: if has_null {
                        format!("已将可空 {} 规范化为标准单类型结构", combiner)
                    } else {
                        format!("已展平单分支 {} 结构", combiner)
                    },
                });
                return Some(collapsed);
            }

            let mut sanitized_branches = Vec::new();
            let mut all_valid = true;
            for (i, br) in branches.iter().enumerate() {
                match sanitize_schema_node(
                    br,
                    &format!("{}.{}[{}]", path_str, combiner, i),
                    defs,
                    active_refs,
                    depth + 1,
                    issues,
                ) {
                    Some(m) => sanitized_branches.push(Value::Object(m)),
                    None => all_valid = false,
                }
            }
            if !all_valid {
                return None;
            }
            let mut out = Map::new();
            for (k, v) in obj {
                if matches!(k.as_str(), "$schema" | "$id" | "$defs" | "definitions") {
                    continue;
                }
                if k == combiner {
                    out.insert(k.clone(), Value::Array(sanitized_branches.clone()));
                } else {
                    out.insert(k.clone(), v.clone());
                }
            }
            return Some(out);
        }
    }

    // 4. Copy safe fields
    let mut out = Map::new();
    for (k, v) in obj {
        if matches!(k.as_str(), "$schema" | "$id" | "$defs" | "definitions") {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }

    // 5. Validate / normalize `type`
    let mut effective_type: Option<String> = None;
    if let Some(type_val) = out.get("type").cloned() {
        match type_val {
            Value::String(s) => {
                if !is_valid_json_schema_type(&s) {
                    issues.push(McpToolSchemaIssue {
                        path: path_str.to_string(),
                        severity: "error".into(),
                        message: format!("参数类型定义不合法: \"{}\"", s),
                    });
                    return None;
                }
                effective_type = Some(s);
            }
            Value::Array(arr) => {
                let mut str_types: Vec<String> = Vec::new();
                for item in &arr {
                    let Some(s) = item.as_str() else {
                        issues.push(McpToolSchemaIssue {
                            path: path_str.to_string(),
                            severity: "error".into(),
                            message: format!(
                                "参数联合类型包含非法类型定义: {}",
                                Value::Array(arr.clone())
                            ),
                        });
                        return None;
                    };
                    if !is_valid_json_schema_type(s) {
                        issues.push(McpToolSchemaIssue {
                            path: path_str.to_string(),
                            severity: "error".into(),
                            message: format!(
                                "参数联合类型包含非法类型定义: {}",
                                Value::Array(arr.clone())
                            ),
                        });
                        return None;
                    }
                    str_types.push(s.to_string());
                }
                if str_types.is_empty() {
                    issues.push(McpToolSchemaIssue {
                        path: path_str.to_string(),
                        severity: "error".into(),
                        message: "参数联合类型不能为空数组".into(),
                    });
                    return None;
                }
                let has_null = str_types.iter().any(|t| t == "null");
                let non_null: Vec<String> = str_types
                    .iter()
                    .filter(|t| t.as_str() != "null")
                    .cloned()
                    .collect();
                if non_null.len() == 1 {
                    let single = non_null[0].clone();
                    out.insert("type".into(), Value::String(single.clone()));
                    if has_null {
                        out.insert("nullable".into(), Value::Bool(true));
                    }
                    issues.push(McpToolSchemaIssue {
                        path: path_str.to_string(),
                        severity: "fixed".into(),
                        message: format!(
                            "已将联合类型 [{}] 规范化为标准单类型 \"{}\"",
                            str_types.join(", "),
                            single
                        ),
                    });
                    effective_type = Some(single);
                } else {
                    issues.push(McpToolSchemaIssue {
                        path: path_str.to_string(),
                        severity: "error".into(),
                        message: format!(
                            "多类型联合数组 [{}] 无法无损转为单类型，存在客户端解析风险",
                            str_types.join(", ")
                        ),
                    });
                    return None;
                }
            }
            _ => {
                issues.push(McpToolSchemaIssue {
                    path: path_str.to_string(),
                    severity: "error".into(),
                    message: "参数 type 字段必须是字符串或类型数组".into(),
                });
                return None;
            }
        }
    }

    // 6. Validate `enum`
    if let Some(enum_val) = out.get("enum") {
        let valid_enum = enum_val.as_array().map(|a| !a.is_empty()).unwrap_or(false);
        if !valid_enum {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.enum", path_str),
                severity: "error".into(),
                message: "enum 必须是非空数组".into(),
            });
            return None;
        }
    }

    // 7. Validate `array` items
    if effective_type.as_deref() == Some("array") {
        let Some(items_val) = out.get("items").cloned() else {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.items", path_str),
                severity: "error".into(),
                message: "array 类型缺少必需的 items 定义".into(),
            });
            return None;
        };
        if !items_val.is_object() {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.items", path_str),
                severity: "error".into(),
                message: "array 的 items 必须是单个 JSON Schema 对象".into(),
            });
            return None;
        }
        let items_sanitized = sanitize_schema_node(
            &items_val,
            &format!("{}.items", path_str),
            defs,
            active_refs,
            depth + 1,
            issues,
        )?;
        out.insert("items".into(), Value::Object(items_sanitized));
    }

    // 8. Validate nested `properties` & `required`
    if let Some(props_val) = out.get("properties").cloned() {
        let Some(props_obj) = props_val.as_object() else {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.properties", path_str),
                severity: "error".into(),
                message: "properties 必须是键值对象".into(),
            });
            return None;
        };
        let mut sanitized_props = Map::new();
        let mut props_ok = true;
        for (prop_key, prop_schema) in props_obj {
            match sanitize_schema_node(
                prop_schema,
                &format!("{}.properties.{}", path_str, prop_key),
                defs,
                active_refs,
                depth + 1,
                issues,
            ) {
                Some(child) => {
                    sanitized_props.insert(prop_key.clone(), Value::Object(child));
                }
                None => props_ok = false,
            }
        }
        if !props_ok {
            return None;
        }
        out.insert("properties".into(), Value::Object(sanitized_props));
    }

    // Merge into the sanitized parent before validating required across branches.
    if let Some(all_of) = out.remove("allOf") {
        let fail = |issues: &mut Vec<McpToolSchemaIssue>, message: String| {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.allOf", path_str),
                severity: "error".into(),
                message,
            });
            None
        };
        let Some(branches) = all_of.as_array().filter(|v| !v.is_empty()) else {
            return fail(issues, "allOf 必须是非空数组".into());
        };
        if out.get("type").is_some_and(|t| t.as_str() != Some("object")) {
            return fail(issues, "allOf 只支持对象合并".into());
        }
        let mut required = match out.remove("required") {
            Some(Value::Array(values)) => values,
            None => Vec::new(),
            _ => return fail(issues, "required 必须是数组".into()),
        };
        let mut props = match out.remove("properties") {
            Some(Value::Object(props)) => props,
            _ => Map::new(),
        };
        let closed = out.get("additionalProperties").is_some_and(|v| v.as_bool() != Some(true));
        for (i, branch) in branches.iter().enumerate() {
            let mut sub = sanitize_schema_node(
                branch, &format!("{}.allOf[{}]", path_str, i), defs, active_refs, depth + 1, issues,
            )?;
            if sub.get("type").is_some_and(|t| t.as_str() != Some("object"))
                || sub.keys().any(|k| !matches!(k.as_str(), "type" | "properties" | "required" | "description" | "title"))
            {
                return fail(issues, "allOf 分支包含无法安全合并的约束".into());
            }
            if let Some(Value::Object(fields)) = sub.remove("properties") {
                for (key, value) in fields {
                    if let Some(old) = props.get(&key) {
                        if old != &value {
                            return fail(issues, format!("allOf 属性定义冲突: {}", key));
                        }
                    } else {
                        if closed {
                            return fail(issues, format!("allOf 属性与根节点 additionalProperties 冲突: {}", key));
                        }
                        props.insert(key, value);
                    }
                }
            }
            if let Some(Value::Array(keys)) = sub.remove("required") {
                for key in keys {
                    if !required.contains(&key) {
                        required.push(key);
                    }
                }
            }
        }
        out.insert("type".into(), json!("object"));
        out.insert("properties".into(), Value::Object(props));
        if !required.is_empty() {
            out.insert("required".into(), Value::Array(required));
        }
        issues.push(McpToolSchemaIssue {
            path: path_str.to_string(),
            severity: "fixed".into(),
            message: "已合并 allOf 对象分支并保留根节点约束".into(),
        });
    }

    if let Some(req_val) = out.get("required") {
        let Some(req_arr) = req_val.as_array() else {
            issues.push(McpToolSchemaIssue {
                path: format!("{}.required", path_str),
                severity: "error".into(),
                message: "required 必须是非空字符串数组".into(),
            });
            return None;
        };
        let mut req_keys: Vec<&str> = Vec::new();
        for item in req_arr {
            match item.as_str() {
                Some(s) if !s.is_empty() => req_keys.push(s),
                _ => {
                    issues.push(McpToolSchemaIssue {
                        path: format!("{}.required", path_str),
                        severity: "error".into(),
                        message: "required 必须是非空字符串数组".into(),
                    });
                    return None;
                }
            }
        }
        if let Some(props) = out.get("properties").and_then(|v| v.as_object()) {
            for rk in req_keys {
                if !props.contains_key(rk) {
                    issues.push(McpToolSchemaIssue {
                        path: format!("{}.required", path_str),
                        severity: "error".into(),
                        message: format!("required 引用了 properties 中不存在的参数: \"{}\"", rk),
                    });
                    return None;
                }
            }
        }
    }

    Some(out)
}

pub fn validate_and_sanitize_tool_schema(raw_schema: Option<&Value>) -> ToolSchemaValidationResult {
    let mut issues = Vec::new();
    let fallback = json!({ "type": "object", "properties": {} });

    let Some(raw) = raw_schema else {
        issues.push(McpToolSchemaIssue {
            path: "inputSchema".into(),
            severity: "fixed".into(),
            message: "缺失 inputSchema，已补全标准空对象结构".into(),
        });
        return ToolSchemaValidationResult {
            valid: true,
            schema: fallback,
            issues,
        };
    };

    if raw.is_null() {
        issues.push(McpToolSchemaIssue {
            path: "inputSchema".into(),
            severity: "fixed".into(),
            message: "缺失 inputSchema，已补全标准空对象结构".into(),
        });
        return ToolSchemaValidationResult {
            valid: true,
            schema: fallback,
            issues,
        };
    }

    let Some(raw_obj) = raw.as_object() else {
        issues.push(McpToolSchemaIssue {
            path: "inputSchema".into(),
            severity: "error".into(),
            message: "inputSchema 必须是 JSON 对象".into(),
        });
        return ToolSchemaValidationResult {
            valid: false,
            schema: fallback,
            issues,
        };
    };

    let mut defs: HashMap<String, Value> = HashMap::new();
    for defs_key in ["$defs", "definitions"] {
        if let Some(defs_obj) = raw_obj.get(defs_key).and_then(|v| v.as_object()) {
            for (k, v) in defs_obj {
                if v.is_object() {
                    defs.insert(k.clone(), v.clone());
                }
            }
        }
    }

    let mut working = raw_obj.clone();
    match working.get("type") {
        None => {
            let props_ok = working
                .get("properties")
                .map(|v| v.is_object())
                .unwrap_or(true);
            if props_ok {
                working.insert("type".into(), json!("object"));
                issues.push(McpToolSchemaIssue {
                    path: "inputSchema.type".into(),
                    severity: "fixed".into(),
                    message: "根节点缺失 type，已补全为 \"object\"".into(),
                });
            }
        }
        Some(Value::String(s)) if s == "object" => {}
        Some(other) => {
            issues.push(McpToolSchemaIssue {
                path: "inputSchema.type".into(),
                severity: "error".into(),
                message: format!("工具根 inputSchema.type 必须为 \"object\"（当前为 {}）", other),
            });
            return ToolSchemaValidationResult {
                valid: false,
                schema: fallback,
                issues,
            };
        }
    }

    match working.get("properties") {
        None => {
            working.insert("properties".into(), json!({}));
            issues.push(McpToolSchemaIssue {
                path: "inputSchema.properties".into(),
                severity: "fixed".into(),
                message: "根节点缺失 properties，已补全空对象 {}".into(),
            });
        }
        Some(v) if v.is_object() => {}
        Some(_) => {
            issues.push(McpToolSchemaIssue {
                path: "inputSchema.properties".into(),
                severity: "error".into(),
                message: "inputSchema.properties 必须是键值对象".into(),
            });
            return ToolSchemaValidationResult {
                valid: false,
                schema: fallback,
                issues,
            };
        }
    }

    let working_val = Value::Object(working);
    let mut active_refs = HashSet::new();
    let res = sanitize_schema_node(
        &working_val,
        "inputSchema",
        &defs,
        &mut active_refs,
        0,
        &mut issues,
    );
    let has_error = res.is_none() || issues.iter().any(|i| i.severity == "error");
    if has_error {
        return ToolSchemaValidationResult {
            valid: false,
            schema: fallback,
            issues,
        };
    }

    let mut clean = res.unwrap();
    clean.insert("type".into(), json!("object"));
    if !clean.get("properties").map(|v| v.is_object()).unwrap_or(false) {
        clean.insert("properties".into(), json!({}));
    }

    ToolSchemaValidationResult {
        valid: true,
        schema: Value::Object(clean),
        issues,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_parent_constraints_and_rejects_lossy_schemas() {
        let mut input = json!({
            "type": "object",
            "properties": {"id": {"type": "integer", "minimum": 1}},
            "required": ["id"], "maxProperties": 2,
            "allOf": [{"properties": {"q": {"type": "string"}}, "required": ["q"]}]
        });
        let merged = validate_and_sanitize_tool_schema(Some(&input));
        assert!(merged.valid);
        assert_eq!(merged.schema["required"], json!(["id", "q"]));
        assert_eq!(merged.schema["properties"]["id"]["minimum"], 1);
        assert_eq!(merged.schema["properties"]["q"]["type"], "string");
        assert_eq!(merged.schema["maxProperties"], 2);
        input["additionalProperties"] = json!(false);
        assert!(!validate_and_sanitize_tool_schema(Some(&input)).valid);
        input["additionalProperties"] = json!(true);
        input["allOf"] = json!([{"properties": {"id": {"type": "string"}}}]);
        assert!(!validate_and_sanitize_tool_schema(Some(&input)).valid);

        for (key, valid) in [("100%", false), ("%FF", false), ("100%25", true)] {
            let schema = json!({
                "type": "object", "$defs": {"100%": {"type": "string"}},
                "properties": {"q": {"$ref": format!("#/$defs/{}", key)}}
            });
            assert_eq!(validate_and_sanitize_tool_schema(Some(&schema)).valid, valid);
        }
    }

    #[test]
    fn normalizes_nullable_and_ref_schemas_and_isolates_invalid_ones() {
        // Missing schema -> fixed
        let r0 = validate_and_sanitize_tool_schema(None);
        assert!(r0.valid);
        assert_eq!(r0.schema["type"], "object");

        // Nullable anyOf + local $ref -> normalized cleanly
        let s1 = json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "$defs": {
                "PageSize": { "type": ["integer", "null"], "description": "page size" }
            },
            "properties": {
                "pageSize": { "$ref": "#/$defs/PageSize" },
                "query": { "anyOf": [{ "type": "string" }, { "type": "null" }], "description": "keyword" }
            },
            "required": ["query"]
        });
        let r1 = validate_and_sanitize_tool_schema(Some(&s1));
        assert!(r1.valid);
        assert!(r1.schema.get("$schema").is_none());
        assert_eq!(r1.schema["properties"]["pageSize"]["type"], "integer");
        assert_eq!(r1.schema["properties"]["pageSize"]["nullable"], true);
        assert_eq!(r1.schema["properties"]["query"]["type"], "string");
        assert_eq!(r1.schema["properties"]["query"]["nullable"], true);

        // Invalid property type -> isolated
        let s2 = json!({
            "type": "object",
            "properties": { "pageSize": { "type": "int" } }
        });
        let r2 = validate_and_sanitize_tool_schema(Some(&s2));
        assert!(!r2.valid);
        assert!(r2.issues.iter().any(|i| i.severity == "error" && i.path == "inputSchema.properties.pageSize"));

        // Missing required key in properties -> isolated
        let s3 = json!({
            "type": "object",
            "properties": { "id": { "type": "string" } },
            "required": ["id", "ghostParam"]
        });
        let r3 = validate_and_sanitize_tool_schema(Some(&s3));
        assert!(!r3.valid);
        assert!(r3.issues.iter().any(|i| i.path == "inputSchema.required"));

        // Array missing items -> isolated
        let s4 = json!({
            "type": "object",
            "properties": { "ids": { "type": "array" } }
        });
        let r4 = validate_and_sanitize_tool_schema(Some(&s4));
        assert!(!r4.valid);
        assert!(r4.issues.iter().any(|i| i.path == "inputSchema.properties.ids.items"));
    }
}
