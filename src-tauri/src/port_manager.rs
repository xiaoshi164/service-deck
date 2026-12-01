use crate::models::{PortInfo, ServiceConfig};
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

pub async fn list_listening_ports(services: &[ServiceConfig]) -> Result<Vec<PortInfo>, String> {
    let mut netstat_cmd = Command::new("netstat");
    netstat_cmd.args(["-ano", "-p", "TCP"]);
    hide_window(&mut netstat_cmd);

    let (netstat_res, proc_map) = tokio::join!(netstat_cmd.output(), get_process_name_map());
    let output = netstat_res.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout);

    let mut service_port_map: HashMap<u16, Vec<String>> = HashMap::new();
    for s in services {
        let mut ports = HashSet::new();
        if let Some(p) = s.port {
            ports.insert(p);
        }
        for preset in &s.presets {
            if let Some(p) = preset.port {
                ports.insert(p);
            }
        }
        for p in ports {
            service_port_map.entry(p).or_default().push(s.id.clone());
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
            matched_service_ids: service_port_map.get(&port).cloned().unwrap_or_default(),
        });
    }

    results.sort_by(|a, b| {
        let am = if a.matched_service_ids.is_empty() { 1 } else { 0 };
        let bm = if b.matched_service_ids.is_empty() { 1 } else { 0 };
        am.cmp(&bm).then(a.port.cmp(&b.port))
    });

    Ok(results)
}

pub async fn kill_process_tree(pid: u32) -> Result<(), String> {
    if pid == 0 {
        return Err("无效的 PID".into());
    }
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
    hide_window(&mut cmd);
    let out = cmd.output().await.map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err_text = String::from_utf8_lossy(&out.stderr);
        let lower = err_text.to_lowercase();
        if !lower.contains("not found") && !err_text.contains("找不到") {
            return Err(err_text.trim().to_string());
        }
    }
    Ok(())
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
