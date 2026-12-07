use crate::models::{now_ms, UpdateAssetInfo, UpdateCheckResult, UpdateDownloadTask, WsServerMessage};
use crate::port_manager::hide_window;
use crate::server::AppState;
use crate::storage::data_dir;
use futures_util::StreamExt;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_REPO: &str = "xiaoshi164/service-deck";
const CACHE_TTL_MS: u64 = 5 * 60 * 1000;

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn updates_dir() -> PathBuf {
    data_dir().join("updates")
}

fn parse_semver(raw: &str) -> (u64, u64, u64, bool) {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let (core, is_prerelease) = match trimmed.split_once('-') {
        Some((c, _)) => (c, true),
        None => (trimmed, false),
    };
    let mut parts = core.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    let patch = parts.next().unwrap_or(0);
    (major, minor, patch, is_prerelease)
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    let (lmaj, lmin, lpat, lpre) = parse_semver(latest);
    let (cmaj, cmin, cpat, cpre) = parse_semver(current);
    if (lmaj, lmin, lpat) != (cmaj, cmin, cpat) {
        return (lmaj, lmin, lpat) > (cmaj, cmin, cpat);
    }
    // Stable release is newer than pre-release of the same version
    !lpre && cpre
}

fn detect_install_kind() -> (String, Option<String>) {
    let Ok(exe) = std::env::current_exe() else {
        return ("portable".into(), None);
    };
    let exe_str = exe.to_string_lossy().to_string();
    let lower = exe_str.to_ascii_lowercase();
    let has_uninstaller = exe
        .parent()
        .map(|p| p.join("uninstall.exe").exists())
        .unwrap_or(false);
    let in_install_dir = lower.contains("\\program files")
        || lower.contains("\\appdata\\local\\programs")
        || lower.contains("\\appdata\\local\\servicedeck");

    let kind = if has_uninstaller || in_install_dir {
        "installed".to_string()
    } else {
        "portable".to_string()
    };
    (kind, Some(exe_str))
}

fn sanitize_filename(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn verify_pe_exe(path: &Path, expected_size: u64) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取已下载文件: {}", e))?;
    if meta.len() < 2 {
        return Err("下载文件过小或为空".into());
    }
    if expected_size > 0 && meta.len() != expected_size {
        return Err(format!(
            "文件大小校验失败（期望 {} 字节，实际 {} 字节）",
            expected_size,
            meta.len()
        ));
    }
    let mut f = File::open(path).map_err(|e| format!("无法打开已下载文件: {}", e))?;
    let mut magic = [0u8; 2];
    f.read_exact(&mut magic)
        .map_err(|e| format!("读取文件头失败: {}", e))?;
    if &magic != b"MZ" {
        return Err("文件校验失败：不是有效的 Windows 可执行文件 (MZ)".into());
    }
    Ok(())
}

fn build_release_api_url() -> String {
    if let Ok(custom) = std::env::var("SERVICEDECK_UPDATE_API_URL") {
        let t = custom.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    let repo = std::env::var("SERVICEDECK_UPDATE_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_REPO.to_string());
    format!("https://api.github.com/repos/{}/releases/latest", repo)
}

pub async fn check_for_updates(
    state: &Arc<AppState>,
    force: bool,
) -> Result<UpdateCheckResult, String> {
    if !force {
        if let Some(cached) = state.update_check.read().await.clone() {
            if now_ms().saturating_sub(cached.checked_at) < CACHE_TTL_MS {
                return Ok(cached);
            }
        }
    }

    let api_url = build_release_api_url();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(format!("ServiceDeck/{}", current_version()))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {}", e))?;

    let resp = client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("检查更新失败（请检查网络连接）: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("检查更新接口返回异常状态: HTTP {}", resp.status()));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取更新信息失败: {}", e))?;
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("解析更新信息 JSON 失败: {}", e))?;

    let tag = v
        .get("tag_name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if tag.is_empty() {
        return Err("未在 GitHub Release 中找到有效版本号".into());
    }
    let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
    let cur = current_version().to_string();
    let has_update = is_newer_version(&latest_version, &cur);

    let release_name = v
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(tag)
        .to_string();
    let release_notes = v
        .get("body")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let published_at = v
        .get("published_at")
        .and_then(|x| x.as_str())
        .map(str::to_string);
    let release_url = v
        .get("html_url")
        .and_then(|x| x.as_str())
        .unwrap_or("https://github.com/xiaoshi164/service-deck/releases")
        .to_string();

    let mut portable_asset: Option<UpdateAssetInfo> = None;
    let mut setup_asset: Option<UpdateAssetInfo> = None;
    let mut first_exe: Option<UpdateAssetInfo> = None;

    if let Some(assets) = v.get("assets").and_then(|x| x.as_array()) {
        for a in assets {
            let name = a.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let dl = a
                .get("browser_download_url")
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let size = a.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
            if name.is_empty() || dl.is_empty() {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if !lower.ends_with(".exe") {
                continue;
            }
            let info = UpdateAssetInfo {
                name: name.to_string(),
                size,
                download_url: dl.to_string(),
            };
            if first_exe.is_none() {
                first_exe = Some(info.clone());
            }
            if lower.contains("portable") && portable_asset.is_none() {
                portable_asset = Some(info);
            } else if (lower.contains("setup") || lower.contains("installer"))
                && setup_asset.is_none()
            {
                setup_asset = Some(info);
            }
        }
    }
    if portable_asset.is_none() {
        portable_asset = first_exe;
    }

    let (install_kind, current_exe_path) = detect_install_kind();
    let result = UpdateCheckResult {
        current_version: cur,
        latest_version,
        has_update,
        release_name,
        release_notes,
        published_at,
        release_url,
        install_kind,
        can_self_update: true,
        current_exe_path,
        portable_asset,
        setup_asset,
        checked_at: now_ms(),
    };

    *state.update_check.write().await = Some(result.clone());
    Ok(result)
}

async fn publish_task(state: &Arc<AppState>, task: UpdateDownloadTask) {
    *state.update_task.write().await = task.clone();
    state.broadcast(&WsServerMessage::AppUpdate { task });
}

fn build_download_candidates(raw_url: &str, use_mirror: bool) -> Vec<(String, &'static str)> {
    let mut urls = Vec::new();
    if use_mirror && raw_url.starts_with("https://github.com/") {
        urls.push((format!("https://gh-proxy.com/{}", raw_url), "加速镜像 #1"));
        urls.push((format!("https://ghfast.top/{}", raw_url), "加速镜像 #2"));
    }
    urls.push((raw_url.to_string(), "GitHub 官方直连"));
    urls
}

pub async fn start_update_download(
    state: Arc<AppState>,
    variant: String,
    use_mirror: bool,
) -> Result<UpdateDownloadTask, String> {
    {
        let cur = state.update_task.read().await;
        if cur.status == "downloading" || cur.status == "applying" {
            return Ok(cur.clone());
        }
    }

    let check = match state.update_check.read().await.clone() {
        Some(c) => c,
        None => check_for_updates(&state, false).await?,
    };

    let (chosen_variant, asset) = if variant == "setup" {
        match check.setup_asset.clone() {
            Some(a) => ("setup".to_string(), a),
            None => return Err("当前 Release 未提供 Setup 安装包，请改用便携版下载".into()),
        }
    } else {
        match check.portable_asset.clone() {
            Some(a) => ("portable".to_string(), a),
            None => return Err("当前 Release 未找到可下载的便携版 EXE 文件".into()),
        }
    };

    let dir = updates_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {}", e))?;
    let safe_name = sanitize_filename(&asset.name);
    let final_path = dir.join(&safe_name);

    // Reuse already-downloaded & verified binary if present
    if final_path.exists() && verify_pe_exe(&final_path, asset.size).is_ok() {
        let ready = UpdateDownloadTask {
            status: "ready".into(),
            variant: Some(chosen_variant),
            version: Some(check.latest_version.clone()),
            asset_name: Some(asset.name.clone()),
            downloaded_bytes: asset.size,
            total_bytes: asset.size,
            percent: 100,
            saved_path: Some(final_path.to_string_lossy().to_string()),
            message: format!("v{} 已下载就绪，点击「立即更新并重启」即可完成升级", check.latest_version),
        };
        publish_task(&state, ready.clone()).await;
        return Ok(ready);
    }

    let initial = UpdateDownloadTask {
        status: "downloading".into(),
        variant: Some(chosen_variant.clone()),
        version: Some(check.latest_version.clone()),
        asset_name: Some(asset.name.clone()),
        downloaded_bytes: 0,
        total_bytes: asset.size,
        percent: 0,
        saved_path: None,
        message: format!("正在准备下载 {}...", asset.name),
    };
    publish_task(&state, initial.clone()).await;

    let bg_state = Arc::clone(&state);
    let version_str = check.latest_version.clone();
    tokio::spawn(async move {
        let candidates = build_download_candidates(&asset.download_url, use_mirror);
        let client = match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(300))
            .user_agent(format!("ServiceDeck/{}", current_version()))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                publish_task(
                    &bg_state,
                    UpdateDownloadTask {
                        status: "error".into(),
                        variant: Some(chosen_variant),
                        version: Some(version_str),
                        asset_name: Some(asset.name),
                        downloaded_bytes: 0,
                        total_bytes: asset.size,
                        percent: 0,
                        saved_path: None,
                        message: format!("创建下载客户端失败: {}", e),
                    },
                )
                .await;
                return;
            }
        };

        let part_path = dir.join(format!("{}.{}.part", safe_name, now_ms()));
        let mut last_err = String::new();

        for (url, label) in candidates {
            let _ = fs::remove_file(&part_path);
            publish_task(
                &bg_state,
                UpdateDownloadTask {
                    status: "downloading".into(),
                    variant: Some(chosen_variant.clone()),
                    version: Some(version_str.clone()),
                    asset_name: Some(asset.name.clone()),
                    downloaded_bytes: 0,
                    total_bytes: asset.size,
                    percent: 0,
                    saved_path: None,
                    message: format!("正在通过 {} 下载 {}...", label, asset.name),
                },
            )
            .await;

            let resp = match client.get(&url).send().await {
                Ok(r) if r.status().is_success() => r,
                Ok(r) => {
                    last_err = format!("{} 返回 HTTP {}", label, r.status());
                    continue;
                }
                Err(e) => {
                    last_err = format!("{} 连接失败: {}", label, e);
                    continue;
                }
            };

            let total = resp
                .content_length()
                .filter(|n| *n > 0)
                .unwrap_or(asset.size);
            let mut file = match File::create(&part_path) {
                Ok(f) => f,
                Err(e) => {
                    last_err = format!("创建临时文件失败: {}", e);
                    break;
                }
            };

            let mut downloaded: u64 = 0;
            let mut last_emit = now_ms();
            let mut stream_ok = true;
            let mut stream = resp.bytes_stream();

            while let Some(chunk_res) = stream.next().await {
                match chunk_res {
                    Ok(bytes) => {
                        if let Err(e) = file.write_all(&bytes) {
                            last_err = format!("写入临时文件失败: {}", e);
                            stream_ok = false;
                            break;
                        }
                        downloaded += bytes.len() as u64;
                        let now = now_ms();
                        if now.saturating_sub(last_emit) >= 220 {
                            last_emit = now;
                            let pct = if total > 0 {
                                ((downloaded.saturating_mul(100)) / total).min(99) as u8
                            } else {
                                0
                            };
                            publish_task(
                                &bg_state,
                                UpdateDownloadTask {
                                    status: "downloading".into(),
                                    variant: Some(chosen_variant.clone()),
                                    version: Some(version_str.clone()),
                                    asset_name: Some(asset.name.clone()),
                                    downloaded_bytes: downloaded,
                                    total_bytes: total,
                                    percent: pct,
                                    saved_path: None,
                                    message: format!("正在通过 {} 下载 ({}%)...", label, pct),
                                },
                            )
                            .await;
                        }
                    }
                    Err(e) => {
                        last_err = format!("{} 下载中断: {}", label, e);
                        stream_ok = false;
                        break;
                    }
                }
            }

            let _ = file.flush();
            drop(file);

            if !stream_ok {
                let _ = fs::remove_file(&part_path);
                continue;
            }

            if let Err(verr) = verify_pe_exe(&part_path, asset.size) {
                last_err = format!("{} {}", label, verr);
                let _ = fs::remove_file(&part_path);
                continue;
            }

            let _ = fs::remove_file(&final_path);
            if let Err(e) = fs::rename(&part_path, &final_path) {
                if let Err(ce) = fs::copy(&part_path, &final_path) {
                    last_err = format!("保存更新文件失败: {} / {}", e, ce);
                    let _ = fs::remove_file(&part_path);
                    continue;
                }
                let _ = fs::remove_file(&part_path);
            }

            publish_task(
                &bg_state,
                UpdateDownloadTask {
                    status: "ready".into(),
                    variant: Some(chosen_variant),
                    version: Some(version_str.clone()),
                    asset_name: Some(asset.name),
                    downloaded_bytes: downloaded,
                    total_bytes: if total > 0 { total } else { downloaded },
                    percent: 100,
                    saved_path: Some(final_path.to_string_lossy().to_string()),
                    message: format!("v{} 已下载并校验通过，点击即可完成更新", version_str),
                },
            )
            .await;
            return;
        }

        let _ = fs::remove_file(&part_path);
        publish_task(
            &bg_state,
            UpdateDownloadTask {
                status: "error".into(),
                variant: Some(chosen_variant),
                version: Some(version_str),
                asset_name: Some(asset.name),
                downloaded_bytes: 0,
                total_bytes: asset.size,
                percent: 0,
                saved_path: None,
                message: format!("下载更新失败：{}", last_err),
            },
        )
        .await;
    });

    Ok(initial)
}

fn escape_ps_single_quoted(s: &str) -> String {
    s.replace('\'', "''")
}

pub async fn apply_downloaded_update(state: Arc<AppState>) -> Result<String, String> {
    let task = state.update_task.read().await.clone();
    if task.status != "ready" {
        return Err("请先下载完成更新包后再执行应用更新".into());
    }
    let Some(saved_path_str) = task.saved_path.clone() else {
        return Err("未找到已下载的更新文件路径".into());
    };
    let saved_path = PathBuf::from(&saved_path_str);
    verify_pe_exe(&saved_path, 0)?;

    let variant = task.variant.clone().unwrap_or_else(|| "portable".into());
    let current_pid = std::process::id();
    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;

    let script_path = updates_dir().join(format!("apply-update-{}.ps1", now_ms()));
    let ps_script = if variant == "setup" {
        format!(
            "\u{FEFF}$ErrorActionPreference = 'SilentlyContinue'\r\n\
             $oldPid = {}\r\n\
             $setupExe = '{}'\r\n\
             for ($i = 0; $i -lt 120; $i++) {{\r\n\
               if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
               Start-Sleep -Milliseconds 250\r\n\
             }}\r\n\
             Start-Sleep -Milliseconds 300\r\n\
             Start-Process -FilePath $setupExe\r\n\
             Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n",
            current_pid,
            escape_ps_single_quoted(&saved_path_str),
        )
    } else {
        let target_str = current_exe.to_string_lossy().to_string();
        format!(
            "\u{FEFF}$ErrorActionPreference = 'Stop'\r\n\
             $oldPid = {}\r\n\
             $newExe = '{}'\r\n\
             $targetExe = '{}'\r\n\
             $backupExe = \"$targetExe.old\"\r\n\
             for ($i = 0; $i -lt 120; $i++) {{\r\n\
               if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
               Start-Sleep -Milliseconds 250\r\n\
             }}\r\n\
             Start-Sleep -Milliseconds 300\r\n\
             $replaced = $false\r\n\
             for ($attempt = 0; $attempt -lt 15; $attempt++) {{\r\n\
               try {{\r\n\
                 if (Test-Path -LiteralPath $backupExe) {{ Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue }}\r\n\
                 if (Test-Path -LiteralPath $targetExe) {{ Move-Item -LiteralPath $targetExe -Destination $backupExe -Force }}\r\n\
                 Copy-Item -LiteralPath $newExe -Destination $targetExe -Force\r\n\
                 $replaced = $true\r\n\
                 break\r\n\
               }} catch {{\r\n\
                 Start-Sleep -Milliseconds 350\r\n\
               }}\r\n\
             }}\r\n\
             if ($replaced) {{\r\n\
               Start-Process -FilePath $targetExe\r\n\
               Start-Sleep -Seconds 2\r\n\
               Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue\r\n\
             }} else {{\r\n\
               if ((Test-Path -LiteralPath $backupExe) -and (-not (Test-Path -LiteralPath $targetExe))) {{\r\n\
                 Move-Item -LiteralPath $backupExe -Destination $targetExe -Force -ErrorAction SilentlyContinue\r\n\
               }}\r\n\
               Start-Process -FilePath $newExe\r\n\
             }}\r\n\
             Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n",
            current_pid,
            escape_ps_single_quoted(&saved_path_str),
            escape_ps_single_quoted(&target_str),
        )
    };

    fs::write(&script_path, ps_script.as_bytes())
        .map_err(|e| format!("写入更新应用脚本失败: {}", e))?;

    let active_ids = state.pm.active_service_ids().await;
    let active_total = active_ids.len();
    let version_label = task
        .version
        .clone()
        .unwrap_or_else(|| "最新版".to_string());

    let mut applying = task.clone();
    applying.status = "applying".into();
    applying.percent = if active_total > 0 { 10 } else { 80 };
    applying.message = if active_total > 0 {
        format!("准备并行关闭 {} 个运行中的托管服务...", active_total)
    } else if variant == "setup" {
        "当前无运行中服务，正在启动新版安装程序...".into()
    } else {
        format!("当前无运行中服务，准备替换为 v{} 并重启...", version_label)
    };
    publish_task(&state, applying.clone()).await;

    // Stop active services in parallel with live step-by-step progress, then spawn updater helper & exit
    let exit_state = Arc::clone(&state);
    let variant_bg = variant.clone();
    tokio::spawn(async move {
        let mut progress_task = applying;

        if !active_ids.is_empty() {
            let name_map: std::collections::HashMap<String, String> = {
                let cfg = exit_state.config.read().await;
                cfg.services
                    .iter()
                    .map(|s| (s.id.clone(), s.name.clone()))
                    .collect()
            };
            let preview_names: Vec<String> = active_ids
                .iter()
                .take(3)
                .map(|id| name_map.get(id).cloned().unwrap_or_else(|| id.clone()))
                .collect();
            let suffix = if active_ids.len() > 3 {
                format!(" 等 {} 个服务", active_ids.len())
            } else {
                String::new()
            };
            progress_task.percent = 15;
            progress_task.message = format!(
                "正在并行关闭运行中的服务 (0/{})：{}{}",
                active_ids.len(),
                preview_names.join("、"),
                suffix
            );
            publish_task(&exit_state, progress_task.clone()).await;

            let total = active_ids.len();
            let mut join_set = tokio::task::JoinSet::new();
            for sid in active_ids {
                let pm = Arc::clone(&exit_state.pm);
                let display_name = name_map.get(&sid).cloned().unwrap_or_else(|| sid.clone());
                join_set.spawn(async move {
                    let timed = tokio::time::timeout(
                        Duration::from_secs(8),
                        pm.stop_service(&sid),
                    )
                    .await;
                    let note = match timed {
                        Ok(Ok(_)) => format!("已停止 {}", display_name),
                        Ok(Err(_)) => format!("{} 已尝试终止", display_name),
                        Err(_) => format!("{} 停止超时已跳过", display_name),
                    };
                    note
                });
            }

            let mut done = 0usize;
            while let Some(res) = join_set.join_next().await {
                done += 1;
                let note = res.unwrap_or_else(|_| "服务已停止".into());
                let remaining = total.saturating_sub(done);
                let pct = (15 + (done * 65) / total).min(80) as u8;
                progress_task.percent = pct;
                progress_task.message = if remaining > 0 {
                    format!(
                        "正在并行关闭服务 ({}/{})：{}，剩余 {} 个...",
                        done, total, note, remaining
                    )
                } else {
                    format!("所有托管服务已关闭 ({}/{})，正在准备替换程序...", done, total)
                };
                publish_task(&exit_state, progress_task.clone()).await;
            }
        }

        progress_task.percent = 88;
        progress_task.message = if variant_bg == "setup" {
            "正在启动新版安装向导...".into()
        } else {
            format!("正在启动更新助手以替换为 v{}...", version_label)
        };
        publish_task(&exit_state, progress_task.clone()).await;

        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            &script_path.to_string_lossy(),
        ]);
        hide_window(&mut cmd);
        if let Err(e) = cmd.spawn() {
            let mut err_task = progress_task;
            err_task.status = "error".into();
            err_task.message = format!("启动更新助手失败: {}", e);
            publish_task(&exit_state, err_task).await;
            return;
        }

        progress_task.percent = 96;
        progress_task.message = if variant_bg == "setup" {
            "正在退出当前程序，新版安装向导即将弹出...".into()
        } else {
            format!("正在退出旧版并自动启动 v{}，请稍候...", version_label)
        };
        publish_task(&exit_state, progress_task).await;

        tokio::time::sleep(Duration::from_millis(250)).await;
        exit_state.pm.mark_exit_cleanup_done();
        crate::storage::clear_instance_info_if_owned(std::process::id());
        if let Some(handle) = exit_state.app_handle.read().await.clone() {
            handle.exit(0);
        } else {
            std::process::exit(0);
        }
    });

    Ok(variant)
}

pub fn open_updates_folder(saved_path: Option<&str>) -> Result<(), String> {
    if let Some(p) = saved_path {
        let path = Path::new(p);
        if path.exists() {
            let mut cmd = std::process::Command::new("explorer.exe");
            cmd.arg(format!("/select,{}", p));
            cmd.spawn()
                .map_err(|e| format!("打开文件所在目录失败: {}", e))?;
            return Ok(());
        }
    }
    let dir = updates_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    open::that(&dir).map_err(|e| format!("打开更新目录失败: {}", e))
}
