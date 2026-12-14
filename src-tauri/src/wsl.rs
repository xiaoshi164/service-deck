use crate::port_manager::hide_window;
use std::{collections::HashMap, path::PathBuf, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

const SCRIPT: &str = include_str!("../../shared/wsl-service.sh");

fn normalize_posix_path(path: &str) -> String {
    let mut components = Vec::new();
    for component in path.split('/') {
        match component {
            "" | "." => (),
            ".." => {
                components.pop();
            }
            part => components.push(part),
        }
    }
    format!("/{}", components.join("/"))
}

pub fn windows_path_to_wsl_path(raw: &str) -> Option<String> {
    let mut trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if let Some(stripped) = trimmed.strip_prefix(r"\\?\") {
        trimmed = stripped;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'\\' | b'/')
    {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = &trimmed[3..];
    if rest.contains(':') {
        return None;
    }
    let mut parts = Vec::new();
    for segment in rest.split(['\\', '/']) {
        match segment {
            "" | "." => (),
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    if parts.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{}", parts.join("/")))
    }
}

pub fn normalize_wsl_cwd(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(
            "请输入 WSL 中的绝对路径（如 /home/user/app、/mnt/d/Projects/app）或 Windows 本地盘符路径（如 D:\\Projects\\app）"
                .into(),
        );
    }
    if trimmed.starts_with('/') {
        return Ok(trimmed.to_owned());
    }
    if let Some(converted) = windows_path_to_wsl_path(trimmed) {
        return Ok(converted);
    }
    Err(
        "请输入 WSL 中的绝对路径（如 /home/user/app、/mnt/d/Projects/app）或 Windows 本地盘符路径（如 D:\\Projects\\app）"
            .into(),
    )
}

pub fn wsl_path_to_windows_path(linux_path: &str) -> Option<String> {
    if !linux_path.starts_with('/') || linux_path.contains('\0') {
        return None;
    }
    let normalized = normalize_posix_path(linux_path);
    let after_mnt = normalized.strip_prefix("/mnt/")?;
    let (drive_seg, rest) = match after_mnt.split_once('/') {
        Some((d, r)) => (d, r.trim_end_matches('/')),
        None => (after_mnt, ""),
    };
    let mut chars = drive_seg.chars();
    let drive_ch = chars.next()?;
    if chars.next().is_some() || !drive_ch.is_ascii_alphabetic() {
        return None;
    }
    if rest.contains(['\\', ':']) {
        return None;
    }
    let drive = drive_ch.to_ascii_uppercase();
    if rest.is_empty() {
        Some(format!("{drive}:\\"))
    } else {
        Some(format!("{drive}:\\{}", rest.replace('/', "\\")))
    }
}

pub fn validate_target(distro: &str, cwd: &str) -> Result<(), String> {
    if distro.trim().is_empty()
        || distro != distro.trim()
        || matches!(distro, "." | "..")
        || distro.starts_with('-')
        || distro
            .chars()
            .any(|c| matches!(c, '\\' | '/' | ':') || c.is_ascii_control())
    {
        return Err("请输入有效的 WSL 发行版名称".into());
    }
    if !cwd.starts_with('/') || cwd.contains('\0') {
        return Err("请输入 WSL 中的绝对路径，如 /home/user/app 或 /mnt/d/Projects/app".into());
    }
    Ok(())
}

pub fn host_path_with(distro: &str, linux_path: &str, host: &str) -> String {
    format!(
        r"\\{host}\{}{}",
        distro,
        linux_path.replace('/', "\\")
    )
}

pub fn host_path(distro: &str, linux_path: &str) -> String {
    host_path_with(distro, linux_path, "wsl.localhost")
}

pub fn project_path_candidates(distro: &str, cwd: &str) -> Result<[String; 2], String> {
    let normalized_cwd = normalize_wsl_cwd(cwd)?;
    validate_target(distro, &normalized_cwd)?;
    if normalized_cwd.contains(['\\', ':']) {
        return Err("项目路径须能从 Windows 浏览，请使用 Linux 路径".into());
    }
    let normalized = normalize_posix_path(&normalized_cwd);
    Ok([
        host_path_with(distro, &normalized, "wsl.localhost"),
        host_path_with(distro, &normalized, "wsl$"),
    ])
}

pub fn resolve_existing_wsl_dir(distro: &str, cwd: &str) -> Result<Option<PathBuf>, String> {
    let normalized_cwd = normalize_wsl_cwd(cwd)?;
    validate_target(distro, &normalized_cwd)?;
    if cfg!(windows) {
        if let Some(win_path) = wsl_path_to_windows_path(&normalized_cwd) {
            let path_buf = PathBuf::from(&win_path);
            if path_buf.is_dir() {
                return Ok(Some(path_buf));
            }
        }
    }
    let [primary, legacy] = project_path_candidates(distro, &normalized_cwd)?;
    let primary_path = PathBuf::from(&primary);
    if primary_path.is_dir() {
        return Ok(Some(primary_path));
    }
    let legacy_path = PathBuf::from(&legacy);
    if legacy_path.is_dir() {
        return Ok(Some(legacy_path));
    }
    Ok(None)
}

pub fn resolve_wsl_host_path(
    distro: &str,
    cwd: &str,
    file_path: Option<&str>,
) -> Result<PathBuf, String> {
    let normalized_cwd = normalize_wsl_cwd(cwd)?;
    validate_target(distro, &normalized_cwd)?;
    let target_linux = if let Some(fp) = file_path {
        let trimmed = fp.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("无效的 WSL 文件路径".into());
        }
        if let Some(win_file) = windows_path_to_wsl_path(trimmed) {
            win_file
        } else {
            if trimmed.contains('\\') {
                return Err("无效的 WSL 文件路径".into());
            }
            if trimmed.starts_with('/') {
                trimmed.to_owned()
            } else {
                format!("{normalized_cwd}/{trimmed}")
            }
        }
    } else {
        normalized_cwd
    };
    let normalized = normalize_posix_path(&target_linux);
    let win_path = if cfg!(windows) {
        wsl_path_to_windows_path(&normalized).map(PathBuf::from)
    } else {
        None
    };
    if let Some(ref wp) = win_path {
        if wp.exists() {
            return Ok(wp.clone());
        }
    }
    let primary = PathBuf::from(host_path_with(distro, &normalized, "wsl.localhost"));
    if primary.exists() {
        return Ok(primary);
    }
    let legacy = PathBuf::from(host_path_with(distro, &normalized, "wsl$"));
    if legacy.exists() {
        return Ok(legacy);
    }
    Ok(win_path.unwrap_or(primary))
}

pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn decode(data: &[u8]) -> String {
    let text = if data.contains(&0) {
        let units: Vec<_> = data
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(data).into_owned()
    };
    text.trim_start_matches('\u{feff}').trim().to_string()
}

async fn capture(mut cmd: Command, input: Option<String>, seconds: u64) -> Result<String, String> {
    cmd.kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|err| err.to_string())?;
    let stdin = child.stdin.take();
    let output = timeout(Duration::from_secs(seconds), async move {
        let (_, output) = tokio::join!(
            async {
                if let (Some(mut stdin), Some(input)) = (stdin, input) {
                    let _ = stdin.write_all(input.as_bytes()).await;
                }
            },
            child.wait_with_output()
        );
        output
    })
    .await
    .map_err(|_| "WSL command timed out".to_string())?
    .map_err(|err| err.to_string())?;
    let stdout = decode(&output.stdout);
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = decode(&output.stderr);
    Err(if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        output.status.to_string()
    })
}

pub async fn list_distros() -> Result<Vec<String>, String> {
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["--list", "--quiet"]);
    Ok(capture(cmd, None, 10)
        .await?
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect())
}

#[derive(Clone)]
pub struct WslService {
    pub distro: String,
    cwd: String,
    token: String,
    pub port: Option<u16>,
}

pub struct Status {
    pub pid: Option<u32>,
    pub memory_mb: f64,
    pub listening: bool,
}

impl WslService {
    pub fn new(distro: &str, cwd: &str, port: Option<u16>) -> Result<Self, String> {
        let normalized_cwd = normalize_wsl_cwd(cwd)?;
        validate_target(distro, &normalized_cwd)?;
        if port == Some(0) {
            return Err("WSL 服务端口必须为 1–65535".into());
        }
        let mut token = [0u8; 16];
        getrandom::getrandom(&mut token).map_err(|err| err.to_string())?;
        Ok(Self {
            distro: distro.to_owned(),
            cwd: normalized_cwd,
            token: token.iter().map(|b| format!("{:02x}", b)).collect(),
            port,
        })
    }

    pub fn command(&self) -> Command {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["--distribution", &self.distro, "--exec", "bash", "-s"]);
        cmd
    }

    fn input(&self, action: &str, launch: &str) -> String {
        let port = self.port.map(|p| p.to_string()).unwrap_or_default();
        let body = format!(
            "action={action}\ntoken={}\nport={port}\nworkdir={}\n{launch}{}",
            self.token,
            quote(&self.cwd),
            SCRIPT.replace("\r\n", "\n")
        );
        // One shell line leaves the remainder of stdin available for service input.
        format!(
            "eval $'{}'\n",
            body.replace('\\', "\\\\")
                .replace('\'', "\\'")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
        )
    }

    pub fn launch_input(
        &self,
        command: &str,
        env: &HashMap<String, String>,
    ) -> Result<String, String> {
        let mut exports = String::new();
        for (key, value) in env {
            let mut bytes = key.bytes();
            if !bytes
                .next()
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
                || value.contains('\0')
            {
                return Err(format!("WSL 环境变量无效: {key}"));
            }
            exports.push_str(&format!("export {}\n", quote(&format!("{key}={value}"))));
        }
        Ok(self.input(
            "start",
            &format!(
                "service_command={}\nenv_script={}\n",
                quote(&command.replace("\r\n", "\n")),
                quote(&exports)
            ),
        ))
    }

    pub async fn prepare(&self) -> Result<(), String> {
        capture(self.command(), Some(self.input("prepare", "")), 10)
            .await
            .map(|_| ())
    }

    pub async fn status(&self) -> Option<Status> {
        let stdout = capture(self.command(), Some(self.input("status", "")), 5)
            .await
            .ok()?;
        let mut parts = stdout.split_whitespace();
        let pid = parts.next()?.parse::<u32>().ok()?;
        let rss = parts.next()?.parse::<u64>().ok()?;
        let listening = parts.next()? == "1";
        Some(Status {
            pid: (pid != 0).then_some(pid),
            memory_mb: (rss as f64 / 1024.0).round(),
            listening,
        })
    }

    pub async fn stop(&self) -> Result<(), String> {
        capture(self.command(), Some(self.input("stop", "")), 7)
            .await
            .map(|_| ())
    }

    pub async fn discard(&self) {
        let _ = capture(self.command(), Some(self.input("discard", "")), 5).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_path_candidates_and_validation() {
        let [primary, legacy] =
            project_path_candidates("Ubuntu", "/home/dev/../项目目录").unwrap();
        assert_eq!(primary, r"\\wsl.localhost\Ubuntu\home\项目目录");
        assert_eq!(legacy, r"\\wsl$\Ubuntu\home\项目目录");
        assert!(project_path_candidates("Test Distro", "/home/dev").is_ok());
        assert!(project_path_candidates(" Ubuntu ", "/home/dev").is_err());
        assert!(project_path_candidates(" .. ", "/home/dev").is_err());
        assert!(project_path_candidates("..", "/home/dev").is_err());
    }

    #[test]
    fn windows_and_wsl_path_mapping() {
        assert_eq!(
            windows_path_to_wsl_path(r"D:\Projects\my-app").as_deref(),
            Some("/mnt/d/Projects/my-app")
        );
        assert_eq!(
            windows_path_to_wsl_path(r"D:\").as_deref(),
            Some("/mnt/d")
        );
        assert_eq!(
            windows_path_to_wsl_path(r"\\?\C:\Users\dev\..\app\").as_deref(),
            Some("/mnt/c/Users/app")
        );
        assert_eq!(windows_path_to_wsl_path("D:relative"), None);
        assert_eq!(
            normalize_wsl_cwd(r"D:\VibeCoding\service-launcher").unwrap(),
            "/mnt/d/VibeCoding/service-launcher"
        );
        assert_eq!(
            wsl_path_to_windows_path("/mnt/d/VibeCoding/service-launcher").as_deref(),
            Some(r"D:\VibeCoding\service-launcher")
        );
        assert_eq!(
            wsl_path_to_windows_path("/mnt/d").as_deref(),
            Some(r"D:\")
        );
        assert_eq!(
            wsl_path_to_windows_path("/mnt/d/Projects/../../etc/passwd"),
            None
        );
        assert_eq!(wsl_path_to_windows_path("/mnt/data/app"), None);
        assert_eq!(wsl_path_to_windows_path("/home/dev/app"), None);
    }
}
