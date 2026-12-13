use crate::models::{now_ms, EnvGroup, ServiceGroup};
use crate::process_manager::StartGroupOptions;
use crate::server::{err_json, rand_suffix, AppState, CommitError, PresetReq};
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

pub async fn create_env_group(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let name = body
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(name) = name else {
        return err_json(StatusCode::BAD_REQUEST, "环境变量组名称不能为空");
    };
    let group = EnvGroup {
        id: body
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("env-grp-{}-{}", now_ms(), rand_suffix())),
        name: name.to_string(),
        description: body
            .get("description")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        color: body
            .get("color")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .or_else(|| Some("#3574F0".into())),
        vars: body
            .get("vars")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
    };
    match state
        .commit_config(|cfg| {
            cfg.env_groups.push(group.clone());
            Ok(group)
        })
        .await
    {
        Ok((_, g)) => Json(g).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn update_env_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(g) = cfg.env_groups.iter_mut().find(|g| g.id == id) else {
                return Err(CommitError::NotFound("未找到环境变量组".into()));
            };
            let mut base = serde_json::to_value(&*g)
                .map_err(|_| CommitError::BadRequest("环境变量组格式无效".into()))?;
            if let (Some(bo), Some(po)) = (base.as_object_mut(), patch.as_object()) {
                for (k, v) in po {
                    if k != "id" {
                        bo.insert(k.clone(), v.clone());
                    }
                }
            }
            let merged = serde_json::from_value::<EnvGroup>(base)
                .map_err(|_| CommitError::BadRequest("环境变量组格式无效".into()))?;
            *g = merged.clone();
            Ok(merged)
        })
        .await
    {
        Ok((_, g)) => Json(g).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn delete_env_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state
        .commit_config(|cfg| {
            cfg.env_groups.retain(|g| g.id != id);
            for s in &mut cfg.services {
                s.env_group_ids.retain(|gid| gid != &id);
                for p in &mut s.presets {
                    if let Some(ref mut gids) = p.env_group_ids {
                        gids.retain(|gid| gid != &id);
                    }
                }
            }
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn create_group(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let Some(name) = body
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return err_json(StatusCode::BAD_REQUEST, "编排组名称不能为空");
    };
    let grp = ServiceGroup {
        id: body
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("grp-{}-{}", now_ms(), rand_suffix())),
        name: name.to_string(),
        description: body
            .get("description")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        color: body
            .get("color")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .or_else(|| Some("#3574F0".into())),
        default_preset_name: body
            .get("defaultPresetName")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        launch_mode: body
            .get("launchMode")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| "sequential".into()),
        items: body
            .get("items")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        vars: body
            .get("vars")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        scenarios: body
            .get("scenarios")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok()),
        scenario_params: body
            .get("scenarioParams")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok()),
    };
    match state
        .commit_config(|cfg| {
            let gid = grp.id.clone();
            cfg.groups.push(grp);
            Ok(gid)
        })
        .await
    {
        Ok((cfg, gid)) => {
            if let Some(sealed) = cfg.groups.into_iter().find(|g| g.id == gid) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::INTERNAL_SERVER_ERROR, "创建编排组后未找到记录")
            }
        }
        Err(e) => e.into_response(),
    }
}

pub async fn update_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(g) = cfg.groups.iter_mut().find(|g| g.id == id) else {
                return Err(CommitError::NotFound("未找到编排组".into()));
            };
            let mut base = serde_json::to_value(&*g)
                .map_err(|_| CommitError::BadRequest("编排组格式无效".into()))?;
            if let (Some(bo), Some(po)) = (base.as_object_mut(), patch.as_object()) {
                for (k, v) in po {
                    if k != "id" {
                        bo.insert(k.clone(), v.clone());
                    }
                }
            }
            let merged = serde_json::from_value::<ServiceGroup>(base)
                .map_err(|_| CommitError::BadRequest("编排组格式无效".into()))?;
            let gid = merged.id.clone();
            *g = merged;
            Ok(gid)
        })
        .await
    {
        Ok((cfg, gid)) => {
            if let Some(sealed) = cfg.groups.into_iter().find(|g| g.id == gid) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::NOT_FOUND, "未找到编排组")
            }
        }
        Err(e) => e.into_response(),
    }
}

pub async fn delete_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state
        .commit_config(|cfg| {
            cfg.groups.retain(|g| g.id != id);
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn start_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    let body_obj = match body {
        None | Some(Json(Value::Null)) => serde_json::Map::new(),
        Some(Json(Value::Object(map))) => map,
        Some(Json(_)) => return err_json(StatusCode::BAD_REQUEST, "请求体必须是 JSON 对象"),
    };
    let pname = body_obj
        .get("presetName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let target_service_id = match body_obj.get("targetServiceId") {
        None => None,
        Some(v) => {
            let Some(raw) = v.as_str() else {
                return err_json(StatusCode::BAD_REQUEST, "targetServiceId 必须是非空字符串");
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return err_json(StatusCode::BAD_REQUEST, "targetServiceId 必须是非空字符串");
            }
            if !group.items.iter().any(|it| it.service_id == trimmed) {
                return err_json(StatusCode::BAD_REQUEST, "目标服务不属于当前编排组");
            }
            Some(trimmed.to_string())
        }
    };
    let pm = Arc::clone(&state.pm);
    tokio::spawn(async move {
        let _ = pm
            .start_group(
                group,
                cfg,
                StartGroupOptions {
                    preset_name_override: pname,
                    wait_for_all_ready: false,
                    wait_timeout_ms: None,
                    target_service_id,
                },
            )
            .await;
    });
    Json(json!({ "ok": true })).into_response()
}

pub async fn stop_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    match state.pm.stop_group(&group).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn restart_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    if let Err(e) = state.pm.stop_group(&group).await {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    let pname = body.and_then(|b| b.0.preset_name);
    let pm = Arc::clone(&state.pm);
    tokio::spawn(async move {
        pm.start_group(
            group,
            cfg,
            StartGroupOptions {
                preset_name_override: pname,
                ..Default::default()
            },
        )
        .await;
    });
    Json(json!({ "ok": true })).into_response()
}
