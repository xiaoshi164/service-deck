use crate::env_resolver::resolve_service_effective_port;
use crate::models::{AppConfig, PortInfo, ServiceConfig, ServiceRuntime, ServiceRuntimeStatus};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use tokio::process::Command;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn hide_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

async fn get_process_name_map() -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FO", "CSV", "/NH"]);
    hide_window(&mut cmd);
    let Ok(out) = cmd.output().await else {
        return map;
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let re = Regex::new(r#"^"([^"]+)","(\d+)""#).unwrap();
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(caps) = re.captures(trimmed) {
            if let Ok(pid) = caps[2].parse::<u32>() {
                map.insert(pid, caps[1].to_string());
            }
        }
    }
    map
}

pub async fn get_alive_pids(pids: &[u32]) -> Vec<u32> {
    let unique: Vec<u32> = {
        let mut s = HashSet::new();
        pids.iter().copied().filter(|p| *p > 0 && s.insert(*p)).collect()
    };
    if unique.is_empty() {
        return Vec::new();
    }
    let map = get_process_name_map().await;
    unique.into_iter().filter(|p| map.contains_key(p)).collect()
}

pub async fn list_descendant_pids(root_pids: &[u32]) -> Vec<u32> {
    let roots: Vec<u32> = {
        let mut s = HashSet::new();
        root_pids.iter().copied().filter(|p| *p > 0 && s.insert(*p)).collect()
    };
    if roots.is_empty() {
        return Vec::new();
    }

    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-Command",
        r#"Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }"#,
    ]);
    hide_window(&mut cmd);

    let Ok(out) = cmd.output().await else {
        return roots;
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in stdout.lines() {
        let mut parts = line.trim().split(',');
        let (Some(a), Some(b)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(pid), Ok(ppid)) = (a.parse::<u32>(), b.parse::<u32>()) {
            if pid > 0 {
                children_by_parent.entry(ppid).or_default().push(pid);
            }
        }
    }

    fn dfs(
        pid: u32,
        children_by_parent: &HashMap<u32, Vec<u32>>,
        visited: &mut HashSet<u32>,
        post_order: &mut Vec<u32>,
    ) {
        if !visited.insert(pid) {
            return;
        }
        if let Some(children) = children_by_parent.get(&pid) {
            for &c in children {
                dfs(c, children_by_parent, visited, post_order);
            }
        }
        post_order.push(pid);
    }

    let mut visited = HashSet::new();
    let mut post_order = Vec::new();
    for r in roots {
        dfs(r, &children_by_parent, &mut visited, &mut post_order);
    }
    post_order
}

pub struct PortOwnershipVerification {
    pub available: bool,
    pub port_listening: bool,
    pub owned_by_service: bool,
    pub owner_pids: Vec<u32>,
    pub service_listening_ports: Vec<u16>,
    pub expanded_pids: Vec<u32>,
}

pub async fn verify_service_port_ownership(
    target_port: u16,
    seed_pids: &[u32],
) -> PortOwnershipVerification {
    let roots: Vec<u32> = {
        let mut s = HashSet::new();
        seed_pids
            .iter()
            .copied()
            .filter(|p| *p > 0 && s.insert(*p))
            .collect()
    };
    if roots.is_empty() {
        return PortOwnershipVerification {
            available: false,
            port_listening: false,
            owned_by_service: false,
            owner_pids: Vec::new(),
            service_listening_ports: Vec::new(),
            expanded_pids: roots,
        };
    }

    let mut netstat_cmd = Command::new("netstat");
    netstat_cmd.args(["-ano", "-p", "TCP"]);
    hide_window(&mut netstat_cmd);
    let Ok(output) = netstat_cmd.output().await else {
        return PortOwnershipVerification {
            available: false,
            port_listening: false,
            owned_by_service: false,
            owner_pids: Vec::new(),
            service_listening_ports: Vec::new(),
            expanded_pids: roots,
        };
    };
    if !output.status.success() {
        return PortOwnershipVerification {
            available: false,
            port_listening: false,
            owned_by_service: false,
            owner_pids: Vec::new(),
            service_listening_ports: Vec::new(),
            expanded_pids: roots,
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut pids_by_port: HashMap<u16, Vec<u32>> = HashMap::new();
    let mut ports_by_pid: HashMap<u32, HashSet<u16>> = HashMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("TCP") {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 5 || cols[3] != "LISTENING" {
            continue;
        }
        let Some(last_colon) = cols[1].rfind(':') else {
            continue;
        };
        let Ok(port) = cols[1][last_colon + 1..].parse::<u16>() else {
            continue;
        };
        let Ok(pid) = cols[4].parse::<u32>() else {
            continue;
        };
        if port == 0 || pid == 0 {
            continue;
        }
        let plist = pids_by_port.entry(port).or_default();
        if !plist.contains(&pid) {
            plist.push(pid);
        }
        ports_by_pid.entry(pid).or_default().insert(port);
    }

    let current_owners = pids_by_port.remove(&target_port).unwrap_or_default();
    let mut known_set: HashSet<u32> = roots.iter().copied().collect();
    let mut owned = current_owners.iter().any(|pid| known_set.contains(pid));
    if !owned {
        let expanded = list_descendant_pids(&roots).await;
        for p in expanded {
            known_set.insert(p);
        }
        owned = current_owners.iter().any(|pid| known_set.contains(pid));
    }

    let mut service_ports_set = HashSet::new();
    for pid in &known_set {
        if let Some(pset) = ports_by_pid.get(pid) {
            for &p in pset {
                if p != 9229 && p != 9230 {
                    service_ports_set.insert(p);
                }
            }
        }
    }
    let mut service_listening_ports: Vec<u16> = service_ports_set.into_iter().collect();
    service_listening_ports.sort_unstable();

    PortOwnershipVerification {
        available: true,
        port_listening: !current_owners.is_empty(),
        owned_by_service: owned,
        owner_pids: current_owners,
        service_listening_ports,
        expanded_pids: known_set.into_iter().collect(),
    }
}

pub async fn list_listening_ports(services: &[ServiceConfig]) -> Result<Vec<PortInfo>, String> {
    list_listening_ports_inner(services, None, None, None).await
}

pub async fn list_listening_ports_with_context(
    config: &AppConfig,
    runtimes: &HashMap<String, ServiceRuntime>,
    tracked_pids: &HashMap<String, Vec<u32>>,
) -> Result<(Vec<PortInfo>, HashMap<String, u16>), String> {
    let mut effective_ports: HashMap<String, u16> = HashMap::new();
    for s in &config.services {
        if let Some(p) = resolve_service_effective_port(s, config, None) {
            effective_ports.insert(s.id.clone(), p);
        }
    }
    let ports = list_listening_ports_inner(
        &config.services,
        Some(runtimes),
        Some(tracked_pids),
        Some(&effective_ports),
    )
    .await?;
    Ok((ports, effective_ports))
}

async fn list_listening_ports_inner(
    services: &[ServiceConfig],
    runtimes: Option<&HashMap<String, ServiceRuntime>>,
    tracked_pids: Option<&HashMap<String, Vec<u32>>>,
    effective_ports: Option<&HashMap<String, u16>>,
) -> Result<Vec<PortInfo>, String> {
    let mut netstat_cmd = Command::new("netstat");
    netstat_cmd.args(["-ano", "-p", "TCP"]);
    hide_window(&mut netstat_cmd);

    let (netstat_res, proc_map) = tokio::join!(netstat_cmd.output(), get_process_name_map());
    let output = netstat_res.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout);

    let mut service_port_map: HashMap<u16, Vec<String>> = HashMap::new();
    let mut pid_to_service_ids: HashMap<u32, Vec<String>> = HashMap::new();
    let mut add_port = |port: u16, sid: &str| {
        if port == 0 {
            return;
        }
        let list = service_port_map.entry(port).or_default();
        if !list.iter().any(|x| x == sid) {
            list.push(sid.to_string());
        }
    };
    let mut add_pid = |pid: u32, sid: &str| {
        if pid == 0 {
            return;
        }
        let list = pid_to_service_ids.entry(pid).or_default();
        if !list.iter().any(|x| x == sid) {
            list.push(sid.to_string());
        }
    };

    for s in services {
        let rt = runtimes.and_then(|m| m.get(&s.id));
        if s.wsl_distro.is_some() || rt.is_some_and(|r| r.wsl_distro.is_some()) {
            continue;
        }
        let is_live = rt
            .map(|r| matches!(r.status, ServiceRuntimeStatus::Running | ServiceRuntimeStatus::Starting))
            .unwrap_or(false);
        if is_live {
            if let Some(r) = rt {
                if let Some(pid) = r.pid {
                    add_pid(pid, &s.id);
                }
                if let Some(tpids) = tracked_pids.and_then(|m| m.get(&s.id)) {
                    for &tp in tpids {
                        add_pid(tp, &s.id);
                    }
                }
                if let Some(dp) = r.actual_port.or(r.detected_port) {
                    add_port(dp, &s.id);
                } else if let Some(ep) = effective_ports
                    .and_then(|m| m.get(&s.id).copied())
                    .or(s.port)
                {
                    add_port(ep, &s.id);
                }
            }
        } else if let Some(eff_map) = effective_ports {
            if let Some(&ep) = eff_map.get(&s.id) {
                add_port(ep, &s.id);
            }
        } else {
            if let Some(p) = s.port {
                add_port(p, &s.id);
            }
            for preset in &s.presets {
                if let Some(p) = preset.port {
                    add_port(p, &s.id);
                }
            }
        }
    }

    let mut seen = HashSet::new();
    let mut results = Vec::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("TCP") {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let (protocol, local_addr, state, pid_str) = (cols[0], cols[1], cols[3], cols[4]);
        if state != "LISTENING" {
            continue;
        }
        let Some(last_colon) = local_addr.rfind(':') else {
            continue;
        };
        let Ok(port) = local_addr[last_colon + 1..].parse::<u16>() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        if !seen.insert((port, pid)) {
            continue;
        }

        let mut matched_service_ids: Vec<String> = Vec::new();
        if let Some(by_pid) = pid_to_service_ids.get(&pid) {
            for id in by_pid {
                if !matched_service_ids.contains(id) {
                    matched_service_ids.push(id.clone());
                }
            }
        }
        if let Some(by_port) = service_port_map.get(&port) {
            for id in by_port {
                if !matched_service_ids.contains(id) {
                    matched_service_ids.push(id.clone());
                }
            }
        }

        results.push(PortInfo {
            port,
            protocol: protocol.to_string(),
            local_address: local_addr[..last_colon].to_string(),
            pid,
            process_name: proc_map
                .get(&pid)
                .cloned()
                .unwrap_or_else(|| "unknown".into()),
            state: state.to_string(),
            matched_service_ids,
        });
    }

    results.sort_by(|a, b| {
        let am = if a.matched_service_ids.is_empty() { 1 } else { 0 };
        let bm = if b.matched_service_ids.is_empty() { 1 } else { 0 };
        am.cmp(&bm).then(a.port.cmp(&b.port))
    });

    Ok(results)
}

fn is_process_gone(msg: &str) -> bool {
    let lower = msg.to_lowercase();
    lower.contains("not found")
        || lower.contains("no running instance")
        || msg.contains("找不到")
        || msg.contains("没有找到")
}

async fn run_taskkill(pid: u32, tree: bool) -> Option<String> {
    let mut cmd = Command::new("taskkill");
    let pid_s = pid.to_string();
    if tree {
        cmd.args(["/PID", &pid_s, "/T", "/F"]);
    } else {
        cmd.args(["/PID", &pid_s, "/F"]);
    }
    hide_window(&mut cmd);
    match cmd.output().await {
        Ok(out) if out.status.success() => None,
        Ok(out) => {
            let err_text = format!(
                "{} {}",
                String::from_utf8_lossy(&out.stderr),
                String::from_utf8_lossy(&out.stdout)
            )
            .trim()
            .to_string();
            if is_process_gone(&err_text) {
                None
            } else {
                Some(err_text)
            }
        }
        Err(e) => Some(e.to_string()),
    }
}

async fn run_stop_process_fallback(pids: &[u32]) -> Option<String> {
    if pids.is_empty() {
        return None;
    }
    let id_list = pids
        .iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-Command",
        &format!("Stop-Process -Id {} -Force -ErrorAction Stop", id_list),
    ]);
    hide_window(&mut cmd);
    match cmd.output().await {
        Ok(out) if out.status.success() => None,
        Ok(out) => {
            let err_text = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if is_process_gone(&err_text) || err_text.contains("Cannot find a process") {
                None
            } else {
                Some(err_text)
            }
        }
        Err(e) => Some(e.to_string()),
    }
}

pub struct TerminateTreeResult {
    pub ok: bool,
    pub surviving_pids: Vec<u32>,
    pub error: Option<String>,
}

pub async fn terminate_process_tree_verified(
    seed_pids: &[u32],
    timeout_ms: u64,
) -> TerminateTreeResult {
    let expanded = list_descendant_pids(seed_pids).await;
    let mut all_set = HashSet::new();
    let mut all_pids = Vec::new();
    for &p in expanded.iter().chain(seed_pids.iter()) {
        if p > 0 && all_set.insert(p) {
            all_pids.push(p);
        }
    }
    if all_pids.is_empty() {
        return TerminateTreeResult {
            ok: true,
            surviving_pids: Vec::new(),
            error: None,
        };
    }

    let mut errors = Vec::new();
    for &pid in seed_pids {
        if pid == 0 {
            continue;
        }
        if let Some(e) = run_taskkill(pid, true).await {
            errors.push(format!("taskkill({}): {}", pid, e));
        }
    }

    let mut surviving = get_alive_pids(&all_pids).await;
    if !surviving.is_empty() {
        for &pid in &surviving {
            if let Some(e) = run_taskkill(pid, false).await {
                errors.push(format!("taskkill({}): {}", pid, e));
            }
        }
        surviving = get_alive_pids(&all_pids).await;
    }

    if !surviving.is_empty() {
        if let Some(e) = run_stop_process_fallback(&surviving).await {
            errors.push(format!("Stop-Process: {}", e));
        }
    }

    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_millis(timeout_ms.max(300));
    loop {
        surviving = get_alive_pids(&all_pids).await;
        if surviving.is_empty() {
            return TerminateTreeResult {
                ok: true,
                surviving_pids: Vec::new(),
                error: None,
            };
        }
        if tokio::time::Instant::now() >= deadline {
            let reason = errors
                .first()
                .cloned()
                .unwrap_or_else(|| format!("等待进程退出超时 ({}ms)", timeout_ms));
            let pid_list = surviving
                .iter()
                .map(|p| p.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            return TerminateTreeResult {
                ok: false,
                surviving_pids: surviving,
                error: Some(format!(
                    "以下进程未能终止 PID=[{}]: {}",
                    pid_list, reason
                )),
            };
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
}

pub async fn kill_process_tree(pid: u32) -> Result<(), String> {
    if pid == 0 {
        return Err("无效的 PID".into());
    }
    let timeout_ms = std::env::var("SERVICEDECK_STOP_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(5000);
    let res = terminate_process_tree_verified(&[pid], timeout_ms).await;
    if res.ok {
        Ok(())
    } else {
        Err(res
            .error
            .unwrap_or_else(|| format!("无法终止进程树 PID {}", pid)))
    }
}

pub async fn get_process_memory_map(pids: &[u32]) -> HashMap<u32, f64> {
    let mut result = HashMap::new();
    if pids.is_empty() {
        return result;
    }
    let wanted: HashSet<u32> = pids.iter().copied().collect();
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FO", "CSV", "/NH"]);
    hide_window(&mut cmd);
    let Ok(out) = cmd.output().await else {
        return result;
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let re = Regex::new(r#"^"[^"]+","(\d+)","[^"]*","[^"]*","([^"]+)""#).unwrap();
    for line in text.lines() {
        if let Some(caps) = re.captures(line.trim()) {
            if let Ok(pid) = caps[1].parse::<u32>() {
                if !wanted.contains(&pid) {
                    continue;
                }
                let digits: String = caps[2].chars().filter(|c| c.is_ascii_digit()).collect();
                if let Ok(kb) = digits.parse::<f64>() {
                    let mb = ((kb / 1024.0) * 10.0).round() / 10.0;
                    result.insert(pid, mb);
                }
            }
        }
    }
    result
}
