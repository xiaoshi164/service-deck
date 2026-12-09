use crate::models::{now_ms, UpdateAssetInfo, UpdateCheckResult, UpdateDownloadTask, WsServerMessage};
use crate::port_manager::hide_window;
use crate::server::AppState;
use crate::storage::data_dir;
use futures_util::StreamExt;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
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
    let current_exe_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    ("installed".to_string(), current_exe_path)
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

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256Hasher {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256Hasher {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress_block(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            Self::compress_block(&mut self.state, &self.buf);
            self.buf_len = 0;
            data = &data[need..];
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress_block(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;

        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            Self::compress_block(&mut self.state, &self.buf);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        Self::compress_block(&mut self.state, &self.buf);

        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{:08x}", word);
        }
        out
    }
}

#[allow(dead_code)]
pub(crate) fn sha256_bytes_hex(data: &[u8]) -> String {
    let mut h = Sha256Hasher::new();
    h.update(data);
    h.finalize_hex()
}

pub(crate) fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("无法打开文件计算 SHA-256: {}", e))?;
    let mut hasher = Sha256Hasher::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("读取文件计算 SHA-256 失败: {}", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

pub(crate) fn normalize_sha256_digest(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let stripped = s
        .strip_prefix("sha256:")
        .or_else(|| s.strip_prefix("SHA256:"))
        .unwrap_or(s)
        .trim();
    if stripped.len() == 64 && stripped.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(stripped.to_ascii_lowercase())
    } else {
        None
    }
}

pub(crate) fn parse_sha256sums_manifest(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(hash_part) = parts.next() else {
            continue;
        };
        let Some(name_part) = parts.next() else {
            continue;
        };
        if let Some(norm) = normalize_sha256_digest(Some(hash_part)) {
            let clean_name = name_part.trim_start_matches('*');
            if let Some(base) = Path::new(clean_name).file_name().and_then(|s| s.to_str()) {
                map.insert(base.to_string(), norm);
            }
        }
    }
    map
}

pub(crate) fn verify_update_exe(
    path: &Path,
    expected_size: u64,
    expected_sha256: Option<&str>,
) -> Result<String, String> {
    if expected_size == 0 {
        return Err("缺少更新包预期文件大小信息，出于安全考虑已拒绝应用未校验文件".into());
    }
    let Some(expected_hash) = normalize_sha256_digest(expected_sha256) else {
        return Err("缺少官方 SHA-256 完整性摘要，出于安全考虑已拒绝应用未校验更新包".into());
    };

    let meta = fs::metadata(path).map_err(|e| format!("无法读取已下载文件: {}", e))?;
    if meta.len() < 64 {
        return Err("下载文件过小或为空".into());
    }
    if meta.len() != expected_size {
        return Err(format!(
            "文件大小校验失败（期望 {} 字节，实际 {} 字节）",
            expected_size,
            meta.len()
        ));
    }

    let mut f = File::open(path).map_err(|e| format!("无法打开已下载文件: {}", e))?;
    let mut hdr = [0u8; 64];
    f.read_exact(&mut hdr)
        .map_err(|e| format!("读取文件头失败: {}", e))?;
    if &hdr[0..2] != b"MZ" {
        return Err("文件校验失败：不是有效的 Windows 可执行文件 (MZ)".into());
    }
    let pe_offset = u32::from_le_bytes([hdr[0x3c], hdr[0x3d], hdr[0x3e], hdr[0x3f]]) as u64;
    if pe_offset < 0x40 || pe_offset + 4 > meta.len() {
        return Err("文件校验失败：PE 头部偏移无效".into());
    }
    f.seek(SeekFrom::Start(pe_offset))
        .map_err(|e| format!("定位 PE 签名失败: {}", e))?;
    let mut pe_sig = [0u8; 4];
    f.read_exact(&mut pe_sig)
        .map_err(|e| format!("读取 PE 签名失败: {}", e))?;
    if &pe_sig != b"PE\0\0" {
        return Err("文件校验失败：缺少有效的 Windows PE 签名".into());
    }
    drop(f);

    let actual_hash = compute_file_sha256(path)?;
    if actual_hash != expected_hash {
        return Err(format!(
            "SHA-256 完整性校验失败（期望 {}...，实际 {}...），文件可能损坏或被篡改",
            &expected_hash[..12],
            &actual_hash[..12]
        ));
    }
    Ok(actual_hash)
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

    let mut setup_asset: Option<UpdateAssetInfo> = None;
    let mut fallback_exe: Option<UpdateAssetInfo> = None;
    let mut checksum_manifest_url: Option<String> = None;

    if let Some(assets) = v.get("assets").and_then(|x| x.as_array()) {
        for a in assets {
            let name = a.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let dl = a
                .get("browser_download_url")
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let size = a.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
            let sha256 = normalize_sha256_digest(a.get("digest").and_then(|x| x.as_str()));
            if name.is_empty() || dl.is_empty() {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if lower == "sha256sums.txt" || lower == "checksums.txt" {
                checksum_manifest_url = Some(dl.to_string());
                continue;
            }
            if !lower.ends_with(".exe") {
                continue;
            }
            let info = UpdateAssetInfo {
                name: name.to_string(),
                size,
                download_url: dl.to_string(),
                sha256,
            };
            if (lower.contains("setup") || lower.contains("installer")) && setup_asset.is_none() {
                setup_asset = Some(info);
            } else if !lower.contains("portable") && fallback_exe.is_none() {
                fallback_exe = Some(info);
            }
        }
    }
    if setup_asset.is_none() {
        setup_asset = fallback_exe;
    }

    // Fallback: populate SHA-256 from official SHA256SUMS.txt if release API lacked asset.digest
    let needs_manifest = setup_asset
        .as_ref()
        .map(|a| a.sha256.is_none())
        .unwrap_or(false);
    if needs_manifest {
        if let Some(ref sum_url) = checksum_manifest_url {
            if let Ok(sum_resp) = client.get(sum_url).send().await {
                if sum_resp.status().is_success() {
                    if let Ok(sum_text) = sum_resp.text().await {
                        let manifest = parse_sha256sums_manifest(&sum_text);
                        if let Some(ref mut sa) = setup_asset {
                            if sa.sha256.is_none() {
                                sa.sha256 = manifest.get(&sa.name).cloned();
                            }
                        }
                    }
                }
            }
        }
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

fn build_download_candidates(
    raw_url: &str,
    use_mirror: bool,
    has_verified_sha256: bool,
) -> Vec<(String, &'static str)> {
    let mut urls = Vec::new();
    if use_mirror && has_verified_sha256 && raw_url.starts_with("https://github.com/") {
        urls.push((format!("https://gh-proxy.com/{}", raw_url), "加速镜像 #1"));
        urls.push((format!("https://ghfast.top/{}", raw_url), "加速镜像 #2"));
    }
    urls.push((raw_url.to_string(), "GitHub 官方直连"));
    urls
}

pub async fn start_update_download(
    state: Arc<AppState>,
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

    let chosen_variant = "setup".to_string();
    let Some(asset) = check.setup_asset.clone() else {
        return Err("当前 Release 未提供 Windows 安装包".into());
    };

    let Some(expected_sha256) = normalize_sha256_digest(asset.sha256.as_deref()) else {
        return Err("官方发布元数据缺少 SHA-256 校验摘要，出于安全考虑已中止下载".into());
    };
    if asset.size == 0 {
        return Err("官方发布元数据缺少有效文件大小，出于安全考虑已中止下载".into());
    }

    let dir = updates_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {}", e))?;
    let safe_name = sanitize_filename(&asset.name);
    let final_path = dir.join(&safe_name);

    // Reuse already-downloaded & SHA-256 verified binary if present
    if final_path.exists()
        && verify_update_exe(&final_path, asset.size, Some(&expected_sha256)).is_ok()
    {
        let ready = UpdateDownloadTask {
            status: "ready".into(),
            variant: Some(chosen_variant),
            version: Some(check.latest_version.clone()),
            asset_name: Some(asset.name.clone()),
            downloaded_bytes: asset.size,
            total_bytes: asset.size,
            percent: 100,
            saved_path: Some(final_path.to_string_lossy().to_string()),
            sha256: Some(expected_sha256),
            message: format!(
                "v{} 安装包已通过 SHA-256 校验就绪，点击「运行安装程序并退出」即可完成升级",
                check.latest_version
            ),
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
        sha256: Some(expected_sha256.clone()),
        message: format!("正在准备下载 {}...", asset.name),
    };
    publish_task(&state, initial.clone()).await;

    let bg_state = Arc::clone(&state);
    let version_str = check.latest_version.clone();
    tokio::spawn(async move {
        let candidates = build_download_candidates(&asset.download_url, use_mirror, true);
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
                        sha256: Some(expected_sha256),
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
                    sha256: Some(expected_sha256.clone()),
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
                                    sha256: Some(expected_sha256.clone()),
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

            if let Err(verr) =
                verify_update_exe(&part_path, asset.size, Some(&expected_sha256))
            {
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
                    total_bytes: asset.size,
                    percent: 100,
                    saved_path: Some(final_path.to_string_lossy().to_string()),
                    sha256: Some(expected_sha256),
                    message: format!(
                        "v{} 已下载并通过 SHA-256 完整性校验，点击即可完成更新",
                        version_str
                    ),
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
                sha256: Some(expected_sha256),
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

pub(crate) fn build_setup_update_ps_script(
    old_pid: u32,
    setup_exe: &str,
    expected_size: u64,
    expected_sha256: &str,
) -> Result<String, String> {
    let Some(sha) = normalize_sha256_digest(Some(expected_sha256)) else {
        return Err("生成安装版更新脚本失败：缺少有效的 SHA-256 摘要".into());
    };
    if expected_size == 0 {
        return Err("生成安装版更新脚本失败：缺少有效的预期文件大小".into());
    }
    Ok(format!(
        "\u{FEFF}$ErrorActionPreference = 'Stop'\r\n\
         $oldPid = {}\r\n\
         $setupExe = '{}'\r\n\
         $expectedSize = {}\r\n\
         $expectedSha256 = '{}'\r\n\
         for ($i = 0; $i -lt 120; $i++) {{\r\n\
           if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
           Start-Sleep -Milliseconds 250\r\n\
         }}\r\n\
         Start-Sleep -Milliseconds 300\r\n\
         function Get-FileSha256Hex([string]$FilePath) {{\r\n\
           $sha = [System.Security.Cryptography.SHA256]::Create()\r\n\
           $stream = [System.IO.File]::OpenRead($FilePath)\r\n\
           try {{\r\n\
             $bytes = $sha.ComputeHash($stream)\r\n\
             return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()\r\n\
           }} finally {{\r\n\
             $stream.Dispose()\r\n\
             $sha.Dispose()\r\n\
           }}\r\n\
         }}\r\n\
         if (Test-Path -LiteralPath $setupExe) {{\r\n\
           $item = Get-Item -LiteralPath $setupExe -ErrorAction Stop\r\n\
           $hash = Get-FileSha256Hex $setupExe\r\n\
           if (($item.Length -eq $expectedSize) -and ($hash -ieq $expectedSha256)) {{\r\n\
             if ($env:SERVICEDECK_UPDATER_MARKER_FILE) {{\r\n\
               Set-Content -LiteralPath $env:SERVICEDECK_UPDATER_MARKER_FILE -Value 'VERIFIED' -Encoding ASCII\r\n\
             }}\r\n\
             if ($env:SERVICEDECK_UPDATER_NO_LAUNCH -ne '1') {{\r\n\
               $prevDir = ''\r\n\
               try {{\r\n\
                 $regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ServiceDeck'\r\n\
                 if (Test-Path -LiteralPath $regPath) {{\r\n\
                   $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue\r\n\
                   $uninstRaw = [string]$props.UninstallString\r\n\
                   $uninstExe = $uninstRaw.Trim().Trim('\"')\r\n\
                   $locRaw = [string]$props.InstallLocation\r\n\
                   $prevDir = $locRaw.Trim().Trim('\"')\r\n\
                   if (-not $prevDir -and $uninstExe) {{ $prevDir = Split-Path -Parent $uninstExe }}\r\n\
                   if ($uninstExe -and (Test-Path -LiteralPath $uninstExe) -and $prevDir) {{\r\n\
                     Start-Process -FilePath $uninstExe -ArgumentList ('/S /UPDATE _?=' + $prevDir) -Wait -WindowStyle Hidden\r\n\
                     Remove-Item -LiteralPath $uninstExe -Force -ErrorAction SilentlyContinue\r\n\
                   }}\r\n\
                 }}\r\n\
               }} catch {{}}\r\n\
               $installArgs = '/P /R /UPDATE'\r\n\
               if ($prevDir) {{ $installArgs = '/P /R /UPDATE /D=' + $prevDir }}\r\n\
               Start-Process -FilePath $setupExe -ArgumentList $installArgs\r\n\
             }}\r\n\
           }}\r\n\
         }}\r\n\
         if ($env:SERVICEDECK_UPDATER_KEEP_SCRIPT -ne '1') {{\r\n\
           Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n\
         }}\r\n",
        old_pid,
        escape_ps_single_quoted(setup_exe),
        expected_size,
        escape_ps_single_quoted(&sha),
    ))
}

pub async fn apply_downloaded_update(state: Arc<AppState>) -> Result<String, String> {
    let task = state.update_task.read().await.clone();
    if task.status != "ready" {
        return Err("请先下载完成安装包后再执行应用更新".into());
    }
    let Some(saved_path_str) = task.saved_path.clone() else {
        return Err("未找到已下载的安装包文件路径".into());
    };
    let saved_path = PathBuf::from(&saved_path_str);
    let verified_sha = verify_update_exe(&saved_path, task.total_bytes, task.sha256.as_deref())?;

    let current_pid = std::process::id();
    let script_path = updates_dir().join(format!("apply-update-{}.ps1", now_ms()));
    let ps_script =
        build_setup_update_ps_script(current_pid, &saved_path_str, task.total_bytes, &verified_sha)?;

    fs::write(&script_path, ps_script.as_bytes())
        .map_err(|e| format!("写入更新应用脚本失败: {}", e))?;

    let active_ids = state.pm.active_service_ids().await;
    let active_total = active_ids.len();

    let mut applying = task.clone();
    applying.status = "applying".into();
    applying.percent = if active_total > 0 { 10 } else { 80 };
    applying.message = if active_total > 0 {
        format!("准备并行关闭 {} 个运行中的托管服务...", active_total)
    } else {
        "当前无运行中服务，正在启动新版安装程序...".into()
    };
    publish_task(&state, applying.clone()).await;

    // Stop active services in parallel with live step-by-step progress, then spawn installer & exit
    let exit_state = Arc::clone(&state);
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
                    format!("所有托管服务已关闭 ({}/{})，正在准备拉起安装向导...", done, total)
                };
                publish_task(&exit_state, progress_task.clone()).await;
            }
        }

        progress_task.percent = 88;
        progress_task.message = "正在启动新版安装向导...".into();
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
            err_task.message = format!("启动安装向导失败: {}", e);
            publish_task(&exit_state, err_task).await;
            return;
        }

        progress_task.percent = 96;
        progress_task.message = "正在退出当前程序，新版安装向导即将弹出...".into();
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

    Ok("setup".to_string())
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

#[cfg(test)]
mod tests {
    use super::*;

    fn build_dummy_pe_bytes(payload: &[u8]) -> Vec<u8> {
        let mut buf = vec![0u8; 128];
        buf[0] = b'M';
        buf[1] = b'Z';
        let pe_offset: u32 = 0x40;
        buf[0x3c..0x40].copy_from_slice(&pe_offset.to_le_bytes());
        buf[0x40..0x44].copy_from_slice(b"PE\0\0");
        buf.extend_from_slice(payload);
        buf
    }

    #[test]
    fn sha256_matches_nist_test_vectors() {
        assert_eq!(
            sha256_bytes_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_bytes_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn verify_update_exe_enforces_size_pe_signature_and_sha256() {
        let tmp = std::env::temp_dir().join(format!("sd-upd-test-{}.exe", now_ms()));
        let valid_pe = build_dummy_pe_bytes(b"servicedeck-v2.20.6-payload");
        let valid_sha = sha256_bytes_hex(&valid_pe);
        fs::write(&tmp, &valid_pe).unwrap();

        // Must reject size=0 or missing sha256
        assert!(verify_update_exe(&tmp, 0, Some(&valid_sha)).is_err());
        assert!(verify_update_exe(&tmp, valid_pe.len() as u64, None).is_err());

        // Must reject wrong sha256 even when size & PE header match
        let wrong_sha = "0".repeat(64);
        assert!(verify_update_exe(&tmp, valid_pe.len() as u64, Some(&wrong_sha)).is_err());

        // Valid PE + exact size + matching sha256 (with or without sha256: prefix) succeeds
        let prefixed = format!("sha256:{}", valid_sha.to_uppercase());
        assert_eq!(
            verify_update_exe(&tmp, valid_pe.len() as u64, Some(&prefixed)).unwrap(),
            valid_sha
        );

        // MZ without PE\0\0 signature must fail
        let mut fake_mz = vec![0u8; 128];
        fake_mz[0] = b'M';
        fake_mz[1] = b'Z';
        fake_mz[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        let fake_sha = sha256_bytes_hex(&fake_mz);
        fs::write(&tmp, &fake_mz).unwrap();
        assert!(verify_update_exe(&tmp, fake_mz.len() as u64, Some(&fake_sha)).is_err());

        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn setup_update_script_enforces_size_and_sha256_before_launch() {
        let sha = "a".repeat(64);
        let script = build_setup_update_ps_script(
            1234,
            "C:\\Temp\\ServiceDeck-Tauri-Setup-2.20.6.exe",
            4_194_304,
            &sha,
        )
        .unwrap();
        assert!(script.contains("System.Security.Cryptography.SHA256"));
        assert!(script.contains("($item.Length -eq $expectedSize) -and ($hash -ieq $expectedSha256)"));
        assert!(script.contains("'/S /UPDATE _?='"));
        assert!(script.contains("Start-Process -FilePath $setupExe -ArgumentList $installArgs"));

        // Mirror candidates must be excluded by default or when sha256 is absent
        let direct_only =
            build_download_candidates("https://github.com/xiaoshi164/service-deck/a.exe", false, true);
        assert_eq!(direct_only.len(), 1);
        let unverified_no_mirror =
            build_download_candidates("https://github.com/xiaoshi164/service-deck/a.exe", true, false);
        assert_eq!(unverified_no_mirror.len(), 1);
    }
}
