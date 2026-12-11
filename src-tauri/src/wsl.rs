use crate::port_manager::hide_window;
use std::{collections::HashMap, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

const SCRIPT: &str = include_str!("../../shared/wsl-service.sh");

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
    validate_target(distro, cwd)?;
    if cwd.contains(['\\', ':']) {
        return Err("项目路径须能从 Windows 浏览，请使用 Linux 路径".into());
    }
    let mut components = Vec::new();
    for component in cwd.split('/') {
        match component {
            "" | "." => (),
            ".." => { components.pop(); }
            part => components.push(part),
        }
    }
    let normalized = format!("/{}", components.join("/"));
    Ok([
        host_path_with(distro, &normalized, "wsl.localhost"),
        host_path_with(distro, &normalized, "wsl$"),
    ])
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
        validate_target(distro, cwd)?;
        if port == Some(0) {
            return Err("WSL 服务端口必须为 1–65535".into());
        }
        let mut token = [0u8; 16];
        getrandom::getrandom(&mut token).map_err(|err| err.to_string())?;
        Ok(Self {
            distro: distro.to_owned(),
            cwd: cwd.to_owned(),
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
}
