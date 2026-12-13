use crate::models::{
    AppConfig, ServiceConfig, ServiceGroup, ServiceGroupItem, ServiceReadinessStatus,
    ServiceRuntime, ServiceRuntimeStatus, WsServerMessage,
};
use crate::process_manager::{LaunchPolicy, ProcessManager};
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::watch;

/// Remove self-dependencies, unknown IDs, and any cycle edges so DAG orchestration can never deadlock.
pub(crate) fn sanitize_group_dependencies(
    items: &[ServiceGroupItem],
) -> HashMap<String, Vec<String>> {
    let member_ids: HashSet<&str> = items.iter().map(|it| it.service_id.as_str()).collect();
    let mut deps_map: HashMap<String, Vec<String>> = HashMap::new();

    for it in items {
        let mut clean = Vec::new();
        for dep in &it.depends_on {
            if dep != &it.service_id && member_ids.contains(dep.as_str()) && !clean.contains(dep) {
                clean.push(dep.clone());
            }
        }
        deps_map.insert(it.service_id.clone(), clean);
    }

    // 3-color DFS (0=unvisited, 1=visiting, 2=done) to drop any back-edges
    let mut state: HashMap<String, u8> = HashMap::new();
    fn dfs(
        node: &str,
        deps_map: &mut HashMap<String, Vec<String>>,
        state: &mut HashMap<String, u8>,
    ) {
        state.insert(node.to_string(), 1);
        let neighbors = deps_map.get(node).cloned().unwrap_or_default();
        let mut kept = Vec::new();
        for nb in neighbors {
            let st = state.get(&nb).copied().unwrap_or(0);
            if st == 1 {
                continue;
            }
            kept.push(nb.clone());
            if st == 0 {
                dfs(&nb, deps_map, state);
            }
        }
        deps_map.insert(node.to_string(), kept);
        state.insert(node.to_string(), 2);
    }

    for it in items {
        if state.get(&it.service_id).copied().unwrap_or(0) == 0 {
            dfs(&it.service_id, &mut deps_map, &mut state);
        }
    }
    deps_map
}

pub(crate) fn collect_upstream_dependency_ids(
    deps_map: &HashMap<String, Vec<String>>,
    items: &[ServiceGroupItem],
    target_service_id: &str,
) -> HashSet<String> {
    let mut result = HashSet::new();
    if !items.iter().any(|it| it.service_id == target_service_id) {
        return result;
    }
    fn visit(
        id: &str,
        deps_map: &HashMap<String, Vec<String>>,
        result: &mut HashSet<String>,
    ) {
        if !result.insert(id.to_string()) {
            return;
        }
        if let Some(deps) = deps_map.get(id) {
            for dep in deps {
                visit(dep, deps_map, result);
            }
        }
    }
    visit(target_service_id, deps_map, &mut result);
    result
}

#[derive(Default, Clone)]
pub struct StartGroupOptions {
    pub preset_name_override: Option<String>,
    pub wait_for_all_ready: bool,
    pub wait_timeout_ms: Option<u64>,
    pub target_service_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupMemberWaitStatus {
    Ready,
    AlreadyRunning,
    Started,
    Timeout,
    Failed,
    Blocked,
    Missing,
}

#[derive(Debug, Clone)]
pub struct GroupMemberStartOutcome {
    pub service_id: String,
    pub ok: bool,
    pub wait_outcome: GroupMemberWaitStatus,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct StartGroupResult {
    pub members: HashMap<String, GroupMemberStartOutcome>,
}

fn check_portable_ready_pattern_syntax(pattern: &str) -> Result<(), String> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut in_char_class = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' {
            if i + 1 >= chars.len() {
                break;
            }
            let next = chars[i + 1];
            if !in_char_class {
                if next.is_ascii_digit() {
                    return Err(
                        "就绪日志正则 (readyPattern) 不支持反向引用 (\\1-\\9)，请使用双端兼容的线性正则语法"
                            .into(),
                    );
                }
                if next == 'k' {
                    return Err(
                        "就绪日志正则 (readyPattern) 不支持命名反向引用 (\\k<...>)，请使用双端兼容的线性正则语法"
                            .into(),
                    );
                }
                if next.is_ascii_alphabetic()
                    && !matches!(
                        next,
                        'd' | 'D'
                            | 'w'
                            | 'W'
                            | 's'
                            | 'S'
                            | 'b'
                            | 'B'
                            | 'n'
                            | 'r'
                            | 't'
                            | 'f'
                            | 'v'
                            | 'x'
                            | 'u'
                    )
                {
                    return Err(format!(
                        "就绪日志正则 (readyPattern) 包含不兼容的转义序列 (\\{})，请使用双端兼容的正则语法",
                        next
                    ));
                }
            }
            i += 2;
            continue;
        }
        if in_char_class {
            if ch == ']' {
                in_char_class = false;
            }
            i += 1;
            continue;
        }
        if ch == '[' {
            if chars.get(i + 1).copied() == Some(']') {
                return Err(
                    "就绪日志正则 (readyPattern) 包含空字符类 []，请使用双端兼容的正则语法".into(),
                );
            }
            if chars.get(i + 1).copied() == Some('^') && chars.get(i + 2).copied() == Some(']') {
                return Err(
                    "就绪日志正则 (readyPattern) 包含不兼容字符类 [^]，请使用 [\\s\\S] 或 .".into(),
                );
            }
            in_char_class = true;
            i += 1;
            continue;
        }
        if ch == '(' && chars.get(i + 1).copied() == Some('?') {
            match chars.get(i + 2).copied() {
                Some(':') => {
                    i += 3;
                    continue;
                }
                Some('=') | Some('!') => {
                    return Err(
                        "就绪日志正则 (readyPattern) 不支持前后瞻断言 (?= / (?! / (?<= / (?<!)，请使用双端兼容的线性正则语法"
                            .into(),
                    );
                }
                Some('<') => {
                    if matches!(chars.get(i + 3).copied(), Some('=') | Some('!')) {
                        return Err(
                            "就绪日志正则 (readyPattern) 不支持前后瞻断言 (?= / (?! / (?<= / (?<!)，请使用双端兼容的线性正则语法"
                                .into(),
                        );
                    }
                    i += 3;
                    continue;
                }
                _ => {
                    return Err(
                        "就绪日志正则 (readyPattern) 不支持内联标志或引擎专用分组语法 (?...)，请使用双端兼容的正则语法（匹配默认忽略大小写）"
                            .into(),
                    );
                }
            }
        }
        i += 1;
    }
    Ok(())
}

pub fn validate_ready_pattern(pattern: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = pattern.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    check_portable_ready_pattern_syntax(trimmed)?;
    Regex::new(&format!("(?i){}", trimmed))
        .map_err(|e| format!("就绪日志正则 (readyPattern) 无效: {}", e))?;
    Ok(Some(trimmed.to_string()))
}

async fn wait_group_delay(ms: u64, cancel: &mut watch::Receiver<bool>) {
    tokio::select! {
        _ = tokio::time::sleep(std::time::Duration::from_millis(ms)) => {}
        _ = cancel.wait_for(|stopped| *stopped) => {}
    }
}

impl ProcessManager {
    async fn evaluate_after_wait(
        &self,
        service_id: &str,
        timeout_budget_ms: u64,
    ) -> GroupMemberStartOutcome {
        let after_rt = self.get_runtime(service_id).await;
        if after_rt.status == ServiceRuntimeStatus::Running {
            return GroupMemberStartOutcome {
                service_id: service_id.to_string(),
                ok: true,
                wait_outcome: GroupMemberWaitStatus::Ready,
                reason: None,
            };
        }
        let is_timeout = after_rt.status == ServiceRuntimeStatus::Starting
            || matches!(
                after_rt.readiness.as_ref().map(|r| &r.status),
                Some(ServiceReadinessStatus::Timeout)
            );
        if is_timeout {
            return GroupMemberStartOutcome {
                service_id: service_id.to_string(),
                ok: false,
                wait_outcome: GroupMemberWaitStatus::Timeout,
                reason: after_rt
                    .readiness
                    .and_then(|r| r.reason)
                    .or_else(|| Some(format!("等待就绪超时 ({}ms)", timeout_budget_ms))),
            };
        }
        GroupMemberStartOutcome {
            service_id: service_id.to_string(),
            ok: false,
            wait_outcome: GroupMemberWaitStatus::Failed,
            reason: after_rt
                .last_error
                .or_else(|| after_rt.readiness.and_then(|r| r.reason))
                .or_else(|| Some("启动异常退出".into())),
        }
    }

    // Register synchronously, before the HTTP/MCP caller spawns the future.
    // All launches of the same group share cancellation until the next stop.
    pub fn start_group(
        self: &Arc<Self>,
        group: ServiceGroup,
        config: AppConfig,
        options: StartGroupOptions,
    ) -> impl std::future::Future<Output = StartGroupResult> + Send + 'static {
        let cancel = {
            let mut groups = self.active_groups.lock().unwrap();
            groups.retain(|_, tx| tx.receiver_count() > 0);
            groups.entry(group.id.clone()).or_insert_with(|| watch::channel(false).0).subscribe()
        };
        let pm = Arc::clone(self);
        async move {
            let ids: Vec<_> = group.items.iter().map(|i| i.service_id.clone()).collect();
            let mut result = pm.run_group(group, config, options, cancel.clone()).await;
            if *cancel.borrow() {
                for service_id in ids {
                    result.members.insert(service_id.clone(), GroupMemberStartOutcome {
                        service_id,
                        ok: false,
                        wait_outcome: GroupMemberWaitStatus::Blocked,
                        reason: Some("编排启动已取消".into()),
                    });
                }
            }
            result
        }
    }

    async fn run_group(
        self: &Arc<Self>,
        group: ServiceGroup,
        config: AppConfig,
        options: StartGroupOptions,
        mut cancel: watch::Receiver<bool>,
    ) -> StartGroupResult {
        let target_preset = options
            .preset_name_override
            .or(group.default_preset_name.clone());
        let wait_for_all_ready = options.wait_for_all_ready;
        let wait_timeout_ms = options.wait_timeout_ms.unwrap_or(60_000).clamp(2_000, 120_000);
        let service_map: HashMap<String, ServiceConfig> = config
            .services
            .iter()
            .map(|s| (s.id.clone(), s.clone()))
            .collect();
        let mut member_outcomes: HashMap<String, GroupMemberStartOutcome> = HashMap::new();

        // Deduplicate items by service_id while preserving declaration order
        let mut seen_ids = HashSet::new();
        let all_unique_items: Vec<ServiceGroupItem> = group
            .items
            .into_iter()
            .filter(|it| seen_ids.insert(it.service_id.clone()))
            .collect();

        let full_deps_map = sanitize_group_dependencies(&all_unique_items);
        let (unique_items, deps_map) = if let Some(ref target_id) = options.target_service_id {
            let chain_ids =
                collect_upstream_dependency_ids(&full_deps_map, &all_unique_items, target_id);
            if chain_ids.is_empty() {
                return StartGroupResult {
                    members: member_outcomes,
                };
            }
            let filtered_items: Vec<ServiceGroupItem> = all_unique_items
                .into_iter()
                .filter(|it| chain_ids.contains(&it.service_id))
                .collect();
            let mut filtered_deps = HashMap::new();
            for it in &filtered_items {
                let deps = full_deps_map
                    .get(&it.service_id)
                    .map(|ds| {
                        ds.iter()
                            .filter(|d| chain_ids.contains(*d))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                filtered_deps.insert(it.service_id.clone(), deps);
            }
            (filtered_items, filtered_deps)
        } else {
            (all_unique_items, full_deps_map)
        };
        let has_explicit_deps = deps_map.values().any(|v| !v.is_empty());

        if has_explicit_deps {
            // Dependency-graph (DAG) orchestration: independent nodes launch in parallel,
            // downstream nodes strictly require every declared upstream service to reach Running;
            // failed or timed-out upstreams block dependent downstreams with a clear diagnostic.
            #[derive(Clone)]
            struct UpstreamOutcome {
                ok: bool,
                reason: Option<String>,
            }

            let mut depended_by_someone: HashSet<String> = HashSet::new();
            for deps in deps_map.values() {
                for d in deps {
                    depended_by_someone.insert(d.clone());
                }
            }

            let mut tx_map: HashMap<String, watch::Sender<Option<UpstreamOutcome>>> = HashMap::new();
            let mut rx_map: HashMap<String, watch::Receiver<Option<UpstreamOutcome>>> =
                HashMap::new();
            for item in &unique_items {
                let (tx, rx) = watch::channel(None);
                tx_map.insert(item.service_id.clone(), tx);
                rx_map.insert(item.service_id.clone(), rx);
            }

            let mut handles = Vec::new();
            for item in unique_items {
                let item_service_id = item.service_id.clone();
                let Some(svc) = service_map.get(&item_service_id).cloned() else {
                    if let Some(tx) = tx_map.remove(&item_service_id) {
                        let _ = tx.send(Some(UpstreamOutcome {
                            ok: false,
                            reason: Some("服务配置不存在".into()),
                        }));
                    }
                    member_outcomes.insert(
                        item_service_id.clone(),
                        GroupMemberStartOutcome {
                            service_id: item_service_id,
                            ok: false,
                            wait_outcome: GroupMemberWaitStatus::Missing,
                            reason: Some("服务配置不存在".into()),
                        },
                    );
                    continue;
                };
                let pm = Arc::clone(self);
                let cfg = config.clone();
                let pname = if item.preset_id.is_some() {
                    None
                } else {
                    target_preset.clone()
                };
                let my_deps = deps_map.get(&item_service_id).cloned().unwrap_or_default();
                let dep_receivers: Vec<(String, String, watch::Receiver<Option<UpstreamOutcome>>)> =
                    my_deps
                        .iter()
                        .filter_map(|dep_id| {
                            rx_map.get(dep_id).map(|rx| {
                                let dep_name = service_map
                                    .get(dep_id)
                                    .map(|s| {
                                        if let Some(p) = s.port {
                                            format!("{} (:{})", s.name, p)
                                        } else {
                                            s.name.clone()
                                        }
                                    })
                                    .unwrap_or_else(|| dep_id.clone());
                                (dep_id.clone(), dep_name, rx.clone())
                            })
                        })
                        .collect();
                let my_tx = tx_map.remove(&item_service_id);
                let mut cancel = cancel.clone();
                let must_wait_ready = depended_by_someone.contains(&item_service_id)
                    || item.wait_for_ready == Some(true)
                    || wait_for_all_ready;

                handles.push(tokio::spawn(async move {
                    let finish = |ok: bool,
                                  upstream_reason: Option<String>,
                                  wait_outcome: GroupMemberWaitStatus,
                                  detail_reason: Option<String>|
                     -> GroupMemberStartOutcome {
                        if let Some(ref tx) = my_tx {
                            let _ = tx.send(Some(UpstreamOutcome {
                                ok,
                                reason: upstream_reason.clone(),
                            }));
                        }
                        GroupMemberStartOutcome {
                            service_id: svc.id.clone(),
                            ok,
                            wait_outcome,
                            reason: detail_reason.or(upstream_reason),
                        }
                    };

                    if !dep_receivers.is_empty() {
                        let dep_names: Vec<String> =
                            dep_receivers.iter().map(|(_, n, _)| n.clone()).collect();
                        pm.push_log(
                            &svc.id,
                            format!(
                                "\x1b[36m⏳ 编排依赖：等待上游服务 [{}] 就绪...\x1b[0m",
                                dep_names.join("、")
                            ),
                            "system",
                            None,
                            None,
                        )
                        .await;

                        let mut failed_deps = Vec::new();
                        for (_dep_id, dep_name, mut rx) in dep_receivers {
                            let outcome = loop {
                                let current = rx.borrow_and_update().clone();
                                if let Some(res) = current {
                                    break res;
                                }
                                if rx.changed().await.is_err() {
                                    let fallback = rx.borrow().clone();
                                    break fallback.unwrap_or(UpstreamOutcome {
                                        ok: false,
                                        reason: Some("上游任务中断".into()),
                                    });
                                }
                            };
                            if !outcome.ok {
                                match outcome.reason {
                                    Some(r) => failed_deps.push(format!("{}（{}）", dep_name, r)),
                                    None => failed_deps.push(dep_name),
                                }
                            }
                        }

                        if !failed_deps.is_empty() {
                            let reason_text = format!("上游依赖 [{}] 未就绪", failed_deps.join("、"));
                            pm.push_log(
                                &svc.id,
                                format!(
                                    "\x1b[31m⛔ 编排阻塞：{}，已跳过启动当前服务\x1b[0m",
                                    reason_text
                                ),
                                "system",
                                None,
                                None,
                            )
                            .await;
                            {
                                let mut rts = pm.runtimes.write().await;
                                let entry = rts
                                    .entry(svc.id.clone())
                                    .or_insert_with(|| ServiceRuntime::stopped(svc.id.clone()));
                                if entry.status == ServiceRuntimeStatus::Stopped {
                                    entry.last_error = Some(reason_text.clone());
                                    pm.broadcast(&WsServerMessage::Status {
                                        runtime: entry.clone(),
                                    });
                                }
                            }
                            return finish(
                                false,
                                Some("上游依赖未就绪".into()),
                                GroupMemberWaitStatus::Blocked,
                                Some(reason_text),
                            );
                        }

                        pm.push_log(
                            &svc.id,
                            "\x1b[32m✓ 上游依赖已满足，开始启动当前服务\x1b[0m".into(),
                            "system",
                            None,
                            None,
                        )
                        .await;
                    }

                    if *cancel.borrow() {
                        return finish(false, Some("编排启动已取消".into()), GroupMemberWaitStatus::Blocked, None);
                    }
                    let cur_status = pm.get_runtime(&svc.id).await.status;
                    let was_already_running = cur_status == ServiceRuntimeStatus::Running;
                    if cur_status != ServiceRuntimeStatus::Running
                        && cur_status != ServiceRuntimeStatus::Starting
                    {
                        if let Err(e) = pm
                            .start_with_policy(
                                svc.clone(), cfg, item.preset_id, pname, false,
                                LaunchPolicy::Group(cancel.clone()),
                            )
                            .await
                        {
                            let msg = format!("启动失败: {}", e);
                            return finish(
                                false,
                                Some(msg.clone()),
                                GroupMemberWaitStatus::Failed,
                                Some(msg),
                            );
                        }
                    }

                    let mut wait_outcome = if was_already_running {
                        GroupMemberWaitStatus::AlreadyRunning
                    } else {
                        GroupMemberWaitStatus::Started
                    };
                    if must_wait_ready {
                        if !was_already_running {
                            pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
                            let eval_res = pm.evaluate_after_wait(&svc.id, wait_timeout_ms).await;
                            if !eval_res.ok {
                                let short_reason =
                                    if eval_res.wait_outcome == GroupMemberWaitStatus::Timeout {
                                        "等待就绪超时"
                                    } else {
                                        "启动异常退出"
                                    };
                                return finish(
                                    false,
                                    Some(short_reason.into()),
                                    eval_res.wait_outcome,
                                    eval_res.reason,
                                );
                            }
                            wait_outcome = GroupMemberWaitStatus::Ready;
                        }
                    } else {
                        let after_rt = pm.get_runtime(&svc.id).await;
                        if after_rt.status == ServiceRuntimeStatus::Error {
                            return finish(
                                false,
                                Some("启动异常退出".into()),
                                GroupMemberWaitStatus::Failed,
                                after_rt.last_error.or_else(|| Some("启动异常退出".into())),
                            );
                        }
                    }

                    if let Some(ms) = item.delay_ms {
                        if ms > 0 {
                            wait_group_delay(ms, &mut cancel).await;
                        }
                    }
                    finish(true, None, wait_outcome, None)
                }));
            }
            for h in handles {
                if let Ok(outcome) = h.await {
                    member_outcomes.insert(outcome.service_id.clone(), outcome);
                }
            }
            return StartGroupResult {
                members: member_outcomes,
            };
        }

        if group.launch_mode == "parallel" {
            let mut handles = Vec::new();
            for item in unique_items {
                let item_service_id = item.service_id.clone();
                let Some(svc) = service_map.get(&item_service_id).cloned() else {
                    member_outcomes.insert(
                        item_service_id.clone(),
                        GroupMemberStartOutcome {
                            service_id: item_service_id,
                            ok: false,
                            wait_outcome: GroupMemberWaitStatus::Missing,
                            reason: Some("服务配置不存在".into()),
                        },
                    );
                    continue;
                };
                let pm = Arc::clone(self);
                let cfg = config.clone();
                let pname = if item.preset_id.is_some() {
                    None
                } else {
                    target_preset.clone()
                };
                let cancel = cancel.clone();
                let item_wait = wait_for_all_ready || item.wait_for_ready == Some(true);
                handles.push(tokio::spawn(async move {
                    let st = pm.get_runtime(&svc.id).await.status;
                    if st == ServiceRuntimeStatus::Running {
                        return GroupMemberStartOutcome {
                            service_id: svc.id,
                            ok: true,
                            wait_outcome: GroupMemberWaitStatus::AlreadyRunning,
                            reason: None,
                        };
                    }
                    if st != ServiceRuntimeStatus::Starting {
                        if let Err(e) = pm
                            .start_with_policy(
                                svc.clone(), cfg, item.preset_id, pname, false,
                                LaunchPolicy::Group(cancel.clone()),
                            )
                            .await
                        {
                            return GroupMemberStartOutcome {
                                service_id: svc.id,
                                ok: false,
                                wait_outcome: GroupMemberWaitStatus::Failed,
                                reason: Some(format!("启动失败: {}", e)),
                            };
                        }
                    }
                    if item_wait {
                        pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
                        pm.evaluate_after_wait(&svc.id, wait_timeout_ms).await
                    } else {
                        let after_rt = pm.get_runtime(&svc.id).await;
                        if after_rt.status == ServiceRuntimeStatus::Error {
                            GroupMemberStartOutcome {
                                service_id: svc.id,
                                ok: false,
                                wait_outcome: GroupMemberWaitStatus::Failed,
                                reason: after_rt
                                    .last_error
                                    .or_else(|| Some("启动异常退出".into())),
                            }
                        } else {
                            GroupMemberStartOutcome {
                                service_id: svc.id,
                                ok: true,
                                wait_outcome: GroupMemberWaitStatus::Started,
                                reason: None,
                            }
                        }
                    }
                }));
            }
            for h in handles {
                if let Ok(outcome) = h.await {
                    member_outcomes.insert(outcome.service_id.clone(), outcome);
                }
            }
            return StartGroupResult {
                members: member_outcomes,
            };
        }

        for item in unique_items {
            if *cancel.borrow() {
                break;
            }
            let item_service_id = item.service_id.clone();
            let Some(svc) = service_map.get(&item_service_id).cloned() else {
                member_outcomes.insert(
                    item_service_id.clone(),
                    GroupMemberStartOutcome {
                        service_id: item_service_id,
                        ok: false,
                        wait_outcome: GroupMemberWaitStatus::Missing,
                        reason: Some("服务配置不存在".into()),
                    },
                );
                continue;
            };
            let st = self.get_runtime(&svc.id).await.status;
            if st == ServiceRuntimeStatus::Running {
                member_outcomes.insert(
                    svc.id.clone(),
                    GroupMemberStartOutcome {
                        service_id: svc.id,
                        ok: true,
                        wait_outcome: GroupMemberWaitStatus::AlreadyRunning,
                        reason: None,
                    },
                );
                continue;
            }
            let pname = if item.preset_id.is_some() {
                None
            } else {
                target_preset.clone()
            };
            if st != ServiceRuntimeStatus::Starting {
                if let Err(e) = self
                    .start_with_policy(
                        svc.clone(), config.clone(), item.preset_id, pname, false,
                        LaunchPolicy::Group(cancel.clone()),
                    )
                    .await
                {
                    member_outcomes.insert(
                        svc.id.clone(),
                        GroupMemberStartOutcome {
                            service_id: svc.id,
                            ok: false,
                            wait_outcome: GroupMemberWaitStatus::Failed,
                            reason: Some(format!("启动失败: {}", e)),
                        },
                    );
                    continue;
                }
            }
            if item.wait_for_ready == Some(true) || wait_for_all_ready {
                let seq_timeout = if wait_for_all_ready {
                    wait_timeout_ms
                } else {
                    15_000
                };
                self.wait_for_ready(&svc.id, seq_timeout).await;
                let eval_res = self.evaluate_after_wait(&svc.id, seq_timeout).await;
                member_outcomes.insert(svc.id.clone(), eval_res);
            } else {
                let after_rt = self.get_runtime(&svc.id).await;
                let outcome = if after_rt.status == ServiceRuntimeStatus::Error {
                    GroupMemberStartOutcome {
                        service_id: svc.id.clone(),
                        ok: false,
                        wait_outcome: GroupMemberWaitStatus::Failed,
                        reason: after_rt
                            .last_error
                            .or_else(|| Some("启动异常退出".into())),
                    }
                } else {
                    GroupMemberStartOutcome {
                        service_id: svc.id.clone(),
                        ok: true,
                        wait_outcome: GroupMemberWaitStatus::Started,
                        reason: None,
                    }
                };
                member_outcomes.insert(svc.id.clone(), outcome);
            }
            if let Some(ms) = item.delay_ms {
                if ms > 0 {
                    wait_group_delay(ms, &mut cancel).await;
                }
            }
        }
        StartGroupResult {
            members: member_outcomes,
        }
    }

    pub async fn stop_group(&self, group: &ServiceGroup) -> Result<(), String> {
        if let Some(tx) = self.active_groups.lock().unwrap().remove(&group.id) {
            let _ = tx.send(true);
        }
        let mut failures = Vec::new();
        for item in group.items.iter().rev() {
            if let Err(e) = self.stop_service(&item.service_id).await {
                failures.push(format!("{}: {}", item.service_id, e));
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!("编排组停止部分失败: {}", failures.join("; ")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stop_cancels_even_an_unpolled_launch_and_preserves_new_runs() {
        let (tx, _) = tokio::sync::broadcast::channel(8);
        let pm = ProcessManager::new(tx);
        let group: ServiceGroup = serde_json::from_value(serde_json::json!({
            "id":"g", "name":"g", "items":[{"serviceId":"a"}]
        })).unwrap();
        let config = crate::storage::create_empty_config();
        let pending = pm.start_group(group.clone(), config.clone(), StartGroupOptions::default());
        pm.stop_group(&group).await.unwrap();
        let new_run = pm.start_group(group, config, StartGroupOptions::default());
        assert_eq!(pending.await.members["a"].wait_outcome, GroupMemberWaitStatus::Blocked);
        assert_eq!(new_run.await.members["a"].wait_outcome, GroupMemberWaitStatus::Missing);
    }

    fn mk_item(id: &str, deps: &[&str]) -> ServiceGroupItem {
        ServiceGroupItem {
            service_id: id.to_string(),
            preset_id: None,
            delay_ms: None,
            wait_for_ready: Some(true),
            depends_on: deps.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn sanitize_group_dependencies_strips_unknown_self_and_cycles() {
        let items = vec![
            mk_item("a", &["a", "missing", "b"]),
            mk_item("b", &["c"]),
            mk_item("c", &["a"]), // cycle a -> b -> c -> a
        ];
        let map = sanitize_group_dependencies(&items);
        assert_eq!(map.get("a").unwrap(), &vec!["b".to_string()]);
        assert_eq!(map.get("b").unwrap(), &vec!["c".to_string()]);
        assert!(
            map.get("c").unwrap().is_empty(),
            "cycle edge c -> a must be dropped"
        );
    }

    #[test]
    fn validate_ready_pattern_accepts_valid_and_rejects_broken_or_non_portable_regex() {
        assert_eq!(validate_ready_pattern(None).unwrap(), None);
        assert_eq!(validate_ready_pattern(Some("   ")).unwrap(), None);
        assert_eq!(
            validate_ready_pattern(Some("  READY_OK\\d+  ")).unwrap(),
            Some("READY_OK\\d+".to_string())
        );
        assert_eq!(
            validate_ready_pattern(Some("(?:ready|listening) on (?<port>\\d+)")).unwrap(),
            Some("(?:ready|listening) on (?<port>\\d+)".to_string())
        );
        for bad in [
            "[",
            "ready(?=!) ",
            "ready(?!x)",
            "(?<=ok)ready",
            "(ready)\\1",
            "(?i)ready",
            "(?P<p>\\d+)",
            "[]",
            "[^]",
        ] {
            let err = validate_ready_pattern(Some(bad)).unwrap_err();
            assert!(err.contains("readyPattern"), "pattern {} error: {}", bad, err);
        }
    }

    #[test]
    fn collect_upstream_dependency_ids_returns_transitive_ancestors_only() {
        let items = vec![
            mk_item("db", &[]),
            mk_item("api", &["db"]),
            mk_item("web", &["api"]),
            mk_item("other", &[]),
        ];
        let deps = sanitize_group_dependencies(&items);
        let chain = collect_upstream_dependency_ids(&deps, &items, "web");
        assert!(chain.contains("db"));
        assert!(chain.contains("api"));
        assert!(chain.contains("web"));
        assert!(!chain.contains("other"));
        assert!(collect_upstream_dependency_ids(&deps, &items, "missing").is_empty());
    }
}
