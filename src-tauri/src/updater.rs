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

fn get_update_repo() -> String {
    std::env::var("SERVICEDECK_UPDATE_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_REPO.to_string())
}

fn get_web_base_url() -> String {
    std::env::var("SERVICEDECK_UPDATE_WEB_BASE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://github.com".to_string())
}

fn get_jsdelivr_api_url(repo: &str) -> String {
    if let Ok(custom) = std::env::var("SERVICEDECK_UPDATE_JSDELIVR_URL") {
        let t = custom.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    format!("https://data.jsdelivr.com/v1/packages/gh/{}", repo)
}

pub(crate) fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("socks") {
        return None;
    }
    let candidate = if lower.contains("://") {
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            return None;
        }
        trimmed.to_string()
    } else {
        format!("http://{}", trimmed)
    };
    let parsed = reqwest::Url::parse(&candidate).ok()?;
    if parsed.host_str().is_none() {
        return None;
    }
    Some(parsed.to_string())
}

pub(crate) fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return normalize_http_proxy_url(trimmed);
    }
    let mut https_val: Option<&str> = None;
    let mut http_val: Option<&str> = None;
    for part in trimmed.split(';') {
        let p = part.trim();
        if let Some((k, v)) = p.split_once('=') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if val.is_empty() {
                continue;
            }
            if key == "https" && https_val.is_none() {
                https_val = Some(val);
            } else if key == "http" && http_val.is_none() {
                http_val = Some(val);
            }
        }
    }
    https_val
        .and_then(normalize_http_proxy_url)
        .or_else(|| http_val.and_then(normalize_http_proxy_url))
}

fn is_loopback_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let h = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1"
}

fn is_proxy_reachable(proxy_url: &str) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    let Ok(parsed) = reqwest::Url::parse(proxy_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let Some(port) = parsed.port_or_known_default() else {
        return false;
    };
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    for addr in addrs.take(2) {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn read_windows_registry_proxy() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

    let enable_out = std::process::Command::new("reg.exe")
        .args(["query", key, "/v", "ProxyEnable"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !enable_out.status.success() {
        return None;
    }
    let enable_text = String::from_utf8_lossy(&enable_out.stdout).to_ascii_lowercase();
    let enabled = enable_text.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.contains("proxyenable")
            && (trimmed.ends_with("0x1") || trimmed.ends_with(" 1"))
    });
    if !enabled {
        return None;
    }

    let server_out = std::process::Command::new("reg.exe")
        .args(["query", key, "/v", "ProxyServer"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !server_out.status.success() {
        return None;
    }
    let server_text = String::from_utf8_lossy(&server_out.stdout);
    for line in server_text.lines() {
        if let Some((_, rest)) = line.split_once("REG_SZ") {
            let val = rest.trim();
            if let Some(proxy_url) = parse_windows_proxy_server(val) {
                return Some(proxy_url);
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn read_windows_registry_proxy() -> Option<String> {
    None
}

fn detect_system_http_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(val) = std::env::var(key) {
            if let Some(proxy_url) = normalize_http_proxy_url(&val) {
                return Some(proxy_url);
            }
        }
    }
    if let Some(win_proxy) = read_windows_registry_proxy() {
        if is_proxy_reachable(&win_proxy) {
            return Some(win_proxy);
        }
    }
    None
}

fn build_http_client(
    timeout_secs: u64,
    connect_timeout_secs: Option<u64>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("ServiceDeck/{}", current_version()));
    if let Some(ct) = connect_timeout_secs {
        builder = builder.connect_timeout(Duration::from_secs(ct));
    }
    if let Some(proxy_url) = detect_system_http_proxy() {
        builder = builder.proxy(reqwest::Proxy::custom(move |url| {
            if is_loopback_url(url) {
                None
            } else {
                Some(proxy_url.clone())
            }
        }));
    }
    builder
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {}", e))
}

fn format_reqwest_error(e: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut parts = vec![e.to_string()];
    let mut src = e.source();
    let mut depth = 0;
    while let Some(cause) = src {
        if depth >= 3 {
            break;
        }
        let s = cause.to_string();
        if !s.is_empty() && !parts.iter().any(|p| p.contains(&s)) {
            parts.push(s);
        }
        src = cause.source();
        depth += 1;
    }
    parts.join(" -> ")
}

pub(crate) fn pick_latest_jsdelivr_version(versions: &[String]) -> Option<String> {
    let mut best_stable: Option<String> = None;
    let mut best_any: Option<String> = None;
    for raw in versions {
        let cleaned = raw.trim().trim_start_matches(['v', 'V']);
        if cleaned.is_empty() {
            continue;
        }
        let (maj, min, pat, is_pre) = parse_semver(cleaned);
        if (maj, min, pat) == (0, 0, 0) {
            continue;
        }
        let candidate = cleaned.to_string();
        if !is_pre {
            let take = match &best_stable {
                Some(cur) => is_newer_version(&candidate, cur),
                None => true,
            };
            if take {
                best_stable = Some(candidate.clone());
            }
        }
        let take_any = match &best_any {
            Some(cur) => is_newer_version(&candidate, cur),
            None => true,
        };
        if take_any {
            best_any = Some(candidate);
        }
    }
    best_stable.or(best_any)
}

fn get_optional_github_token() -> Option<String> {
    for key in ["SERVICEDECK_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn is_github_api_url(raw_url: &str) -> bool {
    reqwest::Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("api.github.com")))
        .unwrap_or(false)
}

fn build_release_api_url() -> String {
    if let Ok(custom) = std::env::var("SERVICEDECK_UPDATE_API_URL") {
        let t = custom.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    format!("https://api.github.com/repos/{}/releases/latest", get_update_repo())
}

fn percent_encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{:02X}", b);
        }
    }
    out
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub(crate) fn extract_tag_from_release_url(raw_url: &str) -> Option<String> {
    let lower = raw_url.to_ascii_lowercase();
    let marker = "/releases/tag/";
    let idx = lower.find(marker)?;
    let rest = &raw_url[idx + marker.len()..];
    let end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let segment = rest[..end].trim();
    if segment.is_empty() {
        return None;
    }
    let decoded = percent_decode_utf8(segment).trim().to_string();
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

pub(crate) fn parse_content_range_total(header: Option<&str>) -> u64 {
    let Some(raw) = header else {
        return 0;
    };
    let Some((_, total_str)) = raw.trim().rsplit_once('/') else {
        return 0;
    };
    total_str.trim().parse::<u64>().unwrap_or(0)
}

fn decode_html_entities(input: &str) -> String {
    input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

pub(crate) fn html_to_simple_markdown(html: &str) -> String {
    let mut text = decode_html_entities(html);
    if let Ok(re) = regex::Regex::new(r"(?is)<h[1-4][^>]*>(.*?)</h[1-4]>") {
        text = re
            .replace_all(&text, |caps: &regex::Captures| {
                format!("\n### {}\n", caps[1].trim())
            })
            .into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"(?is)<li[^>]*>(.*?)</li>") {
        text = re
            .replace_all(&text, |caps: &regex::Captures| {
                format!("\n- {}", caps[1].trim())
            })
            .into_owned();
    }
    if let Ok(re_tag) = regex::Regex::new(r"(?is)<[^>]+>") {
        if let Ok(re_a) = regex::Regex::new(r#"(?is)<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)</a>"#)
        {
            text = re_a
                .replace_all(&text, |caps: &regex::Captures| {
                    let href = &caps[1];
                    let clean_label = re_tag.replace_all(&caps[2], "").trim().to_string();
                    if clean_label.is_empty() || clean_label == href || href.contains("/compare/") {
                        href.to_string()
                    } else {
                        format!("[{}]({})", clean_label, href)
                    }
                })
                .into_owned();
        }
        if let Ok(re_b) = regex::Regex::new(r"(?is)<(?:strong|b)[^>]*>(.*?)</(?:strong|b)>") {
            text = re_b.replace_all(&text, "**$1**").into_owned();
        }
        if let Ok(re_code) = regex::Regex::new(r"(?is)<(?:code|tt)[^>]*>(.*?)</(?:code|tt)>") {
            text = re_code.replace_all(&text, "`$1`").into_owned();
        }
        if let Ok(re_br) = regex::Regex::new(r"(?is)<br\s*/?>") {
            text = re_br.replace_all(&text, "\n").into_owned();
        }
        if let Ok(re_p) = regex::Regex::new(r"(?is)</p>") {
            text = re_p.replace_all(&text, "\n").into_owned();
        }
        text = re_tag.replace_all(&text, "").into_owned();
    }
    text = decode_html_entities(&text);
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) struct AtomReleaseInfo {
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub release_notes: Option<String>,
}

pub(crate) fn parse_release_atom_entry(xml: &str, target_tag: &str) -> Option<AtomReleaseInfo> {
    let re_entry = regex::Regex::new(r"(?is)<entry\b.*?</entry>").ok()?;
    let re_link = regex::Regex::new(r#"(?is)<link\b[^>]*href=["']([^"']+)["'][^>]*>"#).ok()?;
    let re_id = regex::Regex::new(r"(?is)<id>(.*?)</id>").ok()?;
    let re_title = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>").ok()?;
    let re_updated = regex::Regex::new(r"(?is)<updated>(.*?)</updated>").ok()?;
    let re_content = regex::Regex::new(r"(?is)<content[^>]*>(.*?)</content>").ok()?;

    let target_lower = target_tag.trim().to_ascii_lowercase();
    let target_encoded = percent_encode_path_segment(target_tag.trim()).to_ascii_lowercase();

    let mut matched_entry: Option<&str> = None;
    for m in re_entry.find_iter(xml) {
        let entry = m.as_str();
        if let Some(caps) = re_link.captures(entry) {
            if let Some(link_tag) = extract_tag_from_release_url(&caps[1]) {
                if link_tag.eq_ignore_ascii_case(&target_lower) {
                    matched_entry = Some(entry);
                    break;
                }
            }
        }
        if let Some(caps) = re_id.captures(entry) {
            let id_lower = caps[1].trim().to_ascii_lowercase();
            if id_lower.ends_with(&format!("/{}", target_lower))
                || id_lower.ends_with(&format!("/{}", target_encoded))
            {
                matched_entry = Some(entry);
                break;
            }
        }
        if let Some(caps) = re_title.captures(entry) {
            let title_clean = decode_html_entities(&caps[1]).trim().to_ascii_lowercase();
            if title_clean == target_lower {
                matched_entry = Some(entry);
                break;
            }
        }
    }

    let entry = matched_entry?;
    let release_name = re_title
        .captures(entry)
        .map(|c| decode_html_entities(&c[1]).trim().to_string())
        .filter(|s| !s.is_empty());
    let published_at = re_updated
        .captures(entry)
        .map(|c| c[1].trim().to_string())
        .filter(|s| !s.is_empty());
    let release_notes = re_content
        .captures(entry)
        .map(|c| html_to_simple_markdown(&c[1]))
        .filter(|s| !s.is_empty());

    Some(AtomReleaseInfo {
        release_name,
        published_at,
        release_notes,
    })
}

fn select_setup_asset_from_manifest(
    manifest: &HashMap<String, String>,
    download_base_url: &str,
) -> Option<UpdateAssetInfo> {
    let mut keys: Vec<&String> = manifest.keys().collect();
    keys.sort();
    let mut setup_asset: Option<UpdateAssetInfo> = None;
    let mut fallback_exe: Option<UpdateAssetInfo> = None;
    for name in keys {
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".exe") {
            continue;
        }
        let sha256 = manifest.get(name).cloned();
        let info = UpdateAssetInfo {
            name: name.clone(),
            size: 0,
            download_url: format!(
                "{}/{}",
                download_base_url,
                percent_encode_path_segment(name)
            ),
            sha256,
        };
        if (lower.contains("setup") || lower.contains("installer")) && setup_asset.is_none() {
            setup_asset = Some(info);
        } else if !lower.contains("portable") && fallback_exe.is_none() {
            fallback_exe = Some(info);
        }
    }
    setup_asset.or(fallback_exe)
}

async fn fetch_asset_content_length(client: &reqwest::Client, download_url: &str) -> u64 {
    if let Ok(resp) = client.head(download_url).send().await {
        if resp.status().is_success() {
            if let Some(len) = resp
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|n| *n > 0)
            {
                return len;
            }
        }
    }
    if let Ok(resp) = client
        .get(download_url)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .send()
        .await
    {
        if resp.status().is_success() {
            let range_total = parse_content_range_total(
                resp.headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok()),
            );
            if range_total > 0 {
                return range_total;
            }
            if let Some(len) = resp
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|n| *n > 0)
            {
                return len;
            }
        }
    }
    0
}

async fn check_for_updates_via_web(
    repo: &str,
    cur: &str,
) -> Result<UpdateCheckResult, String> {
    let web_base = get_web_base_url();
    let latest_url = format!("{}/{}/releases/latest", web_base, repo);
    let client = build_http_client(15, Some(8))?;

    let resp = client
        .get(&latest_url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("请求 GitHub Release 网页失败: {}", format_reqwest_error(&e)))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub 网页接口返回 HTTP {}", resp.status()));
    }

    let final_url = resp.url().to_string();
    let body_text = resp.text().await.unwrap_or_default();

    let mut tag = serde_json::from_str::<Value>(&body_text)
        .ok()
        .and_then(|v| v.get("tag_name").and_then(|x| x.as_str()).map(str::trim).map(str::to_string))
        .filter(|s| !s.is_empty())
        .unwrap_or_default();

    if tag.is_empty() {
        if let Some(from_url) = extract_tag_from_release_url(&final_url) {
            tag = from_url;
        }
    }
    if tag.is_empty() {
        return Err("未能从 GitHub Release 页面解析出最新版本号".into());
    }

    let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
    let encoded_tag = percent_encode_path_segment(&tag);
    let release_url = format!("{}/{}/releases/tag/{}", web_base, repo, encoded_tag);
    let download_base = format!("{}/{}/releases/download/{}", web_base, repo, encoded_tag);
    let sum_url = format!("{}/SHA256SUMS.txt", download_base);
    let atom_url = format!("{}/{}/releases.atom", web_base, repo);

    let sum_fut = async {
        let r = client.get(&sum_url).send().await.ok()?;
        if r.status().is_success() {
            r.text().await.ok()
        } else {
            None
        }
    };
    let atom_fut = async {
        let r = client
            .get(&atom_url)
            .header("Accept", "application/atom+xml, application/xml, text/xml")
            .send()
            .await
            .ok()?;
        if r.status().is_success() {
            r.text().await.ok()
        } else {
            None
        }
    };

    let (sum_text_opt, atom_text_opt) = tokio::join!(sum_fut, atom_fut);

    let mut setup_asset = sum_text_opt.and_then(|txt| {
        let manifest = parse_sha256sums_manifest(&txt);
        select_setup_asset_from_manifest(&manifest, &download_base)
    });
    if let Some(ref mut sa) = setup_asset {
        let exact_size = fetch_asset_content_length(&client, &sa.download_url).await;
        if exact_size > 0 {
            sa.size = exact_size;
        }
    }

    let atom_info = atom_text_opt.and_then(|xml| parse_release_atom_entry(&xml, &tag));
    let (install_kind, current_exe_path) = detect_install_kind();

    Ok(UpdateCheckResult {
        current_version: cur.to_string(),
        latest_version: latest_version.clone(),
        has_update: is_newer_version(&latest_version, cur),
        release_name: atom_info
            .as_ref()
            .and_then(|a| a.release_name.clone())
            .unwrap_or_else(|| tag.clone()),
        release_notes: atom_info
            .as_ref()
            .and_then(|a| a.release_notes.clone())
            .unwrap_or_default(),
        published_at: atom_info.and_then(|a| a.published_at),
        release_url,
        install_kind,
        can_self_update: true,
        current_exe_path,
        setup_asset,
        checked_at: now_ms(),
    })
}

async fn check_for_updates_via_jsdelivr(
    repo: &str,
    cur: &str,
) -> Result<UpdateCheckResult, String> {
    let api_url = get_jsdelivr_api_url(repo);
    let client = build_http_client(12, Some(8))?;
    let resp = client
        .get(&api_url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("请求 jsDelivr 版本接口失败: {}", format_reqwest_error(&e)))?;
    if !resp.status().is_success() {
        return Err(format!("jsDelivr 版本接口返回 HTTP {}", resp.status()));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取 jsDelivr 响应失败: {}", format_reqwest_error(&e)))?;
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 jsDelivr JSON 失败: {}", e))?;

    let versions: Vec<String> = v
        .get("versions")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.as_str()
                        .or_else(|| item.get("version").and_then(|vv| vv.as_str()))
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();

    let latest_version = pick_latest_jsdelivr_version(&versions)
        .ok_or_else(|| "jsDelivr 返回的版本列表为空".to_string())?;
    let tag = format!("v{}", latest_version);
    let web_base = get_web_base_url();
    let release_url = format!(
        "{}/{}/releases/tag/{}",
        web_base,
        repo,
        percent_encode_path_segment(&tag)
    );
    let has_update = is_newer_version(&latest_version, cur);
    let (install_kind, current_exe_path) = detect_install_kind();

    let notes = if has_update {
        "当前网络无法直连 GitHub 官方校验服务，已通过 CDN 检测到新版本。\n- 可点击右上角「Release」手动下载安装包，或开启/切换代理后点击「重新检查」启用一键升级。".to_string()
    } else {
        String::new()
    };

    Ok(UpdateCheckResult {
        current_version: cur.to_string(),
        latest_version,
        has_update,
        release_name: tag,
        release_notes: notes,
        published_at: None,
        release_url,
        install_kind,
        can_self_update: true,
        current_exe_path,
        setup_asset: None,
        checked_at: now_ms(),
    })
}

pub async fn check_for_updates(
    state: &Arc<AppState>,
    force: bool,
) -> Result<UpdateCheckResult, String> {
    let cached_snapshot = state.update_check.read().await.clone();
    if !force {
        if let Some(ref cached) = cached_snapshot {
            if now_ms().saturating_sub(cached.checked_at) < CACHE_TTL_MS {
                return Ok(cached.clone());
            }
        }
    }

    let custom_api = std::env::var("SERVICEDECK_UPDATE_API_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let custom_web = std::env::var("SERVICEDECK_UPDATE_WEB_BASE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let custom_jsdelivr = std::env::var("SERVICEDECK_UPDATE_JSDELIVR_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let allow_web_fallback = custom_api.is_none() || custom_web.is_some();
    let allow_jsdelivr_fallback = custom_api.is_none() || custom_jsdelivr.is_some();

    let repo = get_update_repo();
    let api_url = build_release_api_url();
    let cur = current_version().to_string();

    let client = build_http_client(12, Some(8))?;

    let mut req = client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");

    if is_github_api_url(&api_url) {
        if let Some(token) = get_optional_github_token() {
            req = req.bearer_auth(token);
        }
    }
    if cached_snapshot.is_some() {
        if let Some(etag) = state.update_etag.read().await.clone() {
            req = req.header(reqwest::header::IF_NONE_MATCH, etag);
        }
    }

    let mut is_rate_limited = false;
    let primary_err: String = match req.send().await {
        Ok(resp) => {
            if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
                if let Some(mut cached) = cached_snapshot {
                    cached.checked_at = now_ms();
                    *state.update_check.write().await = Some(cached.clone());
                    return Ok(cached);
                }
            }

            if resp.status().is_success() {
                let etag = resp
                    .headers()
                    .get(reqwest::header::ETAG)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                match resp.text().await {
                    Ok(text) => match serde_json::from_str::<Value>(&text) {
                        Ok(v) => {
                            let tag = v
                                .get("tag_name")
                                .and_then(|x| x.as_str())
                                .unwrap_or("")
                                .trim();
                            if tag.is_empty() {
                                "未在 GitHub Release 中找到有效版本号".to_string()
                            } else {
                                let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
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
                                    .map(str::to_string)
                                    .unwrap_or_else(|| {
                                        format!("https://github.com/{}/releases", repo)
                                    });

                                let mut setup_asset: Option<UpdateAssetInfo> = None;
                                let mut fallback_exe: Option<UpdateAssetInfo> = None;
                                let mut checksum_manifest_url: Option<String> = None;

                                if let Some(assets) = v.get("assets").and_then(|x| x.as_array()) {
                                    for a in assets {
                                        let name =
                                            a.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                        let dl = a
                                            .get("browser_download_url")
                                            .and_then(|x| x.as_str())
                                            .unwrap_or("");
                                        let size =
                                            a.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
                                        let sha256 = normalize_sha256_digest(
                                            a.get("digest").and_then(|x| x.as_str()),
                                        );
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
                                        if (lower.contains("setup") || lower.contains("installer"))
                                            && setup_asset.is_none()
                                        {
                                            setup_asset = Some(info);
                                        } else if !lower.contains("portable")
                                            && fallback_exe.is_none()
                                        {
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
                                                    let manifest =
                                                        parse_sha256sums_manifest(&sum_text);
                                                    if let Some(ref mut sa) = setup_asset {
                                                        if sa.sha256.is_none() {
                                                            sa.sha256 =
                                                                manifest.get(&sa.name).cloned();
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                let (install_kind, current_exe_path) = detect_install_kind();
                                let result = UpdateCheckResult {
                                    current_version: cur.clone(),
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

                                *state.update_etag.write().await = etag;
                                *state.update_check.write().await = Some(result.clone());
                                return Ok(result);
                            }
                        }
                        Err(e) => format!("解析更新信息 JSON 失败: {}", e),
                    },
                    Err(e) => format!("读取更新信息失败: {}", e),
                }
            } else {
                let status = resp.status();
                let remaining_zero = resp
                    .headers()
                    .get("x-ratelimit-remaining")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.trim() == "0")
                    .unwrap_or(false);
                let body_preview = resp
                    .text()
                    .await
                    .unwrap_or_default()
                    .chars()
                    .take(300)
                    .collect::<String>()
                    .to_ascii_lowercase();
                is_rate_limited = status == reqwest::StatusCode::TOO_MANY_REQUESTS
                    || (status == reqwest::StatusCode::FORBIDDEN
                        && (remaining_zero || body_preview.contains("rate limit")));
                if is_rate_limited {
                    format!("GitHub API 触发频率限制 (HTTP {})", status.as_u16())
                } else {
                    format!("检查更新接口返回异常状态: HTTP {}", status)
                }
            }
        }
        Err(e) => format!("检查更新失败（请检查网络连接）: {}", format_reqwest_error(&e)),
    };

    // Fallback #1: rate-limit-free github.com official web endpoints
    let mut web_err_msg = String::new();
    if allow_web_fallback {
        match check_for_updates_via_web(&repo, &cur).await {
            Ok(web_result) => {
                *state.update_etag.write().await = None;
                *state.update_check.write().await = Some(web_result.clone());
                return Ok(web_result);
            }
            Err(web_err) => {
                web_err_msg = web_err;
            }
        }
    }

    // Fallback #2: jsDelivr global CDN GitHub tags API (no rate limit, reachable without proxy)
    if allow_jsdelivr_fallback {
        if let Ok(cdn_result) = check_for_updates_via_jsdelivr(&repo, &cur).await {
            *state.update_etag.write().await = None;
            *state.update_check.write().await = Some(cdn_result.clone());
            return Ok(cdn_result);
        }
    }

    if !web_err_msg.is_empty() {
        if is_rate_limited {
            return Err(format!(
                "{}，且 GitHub 网页降级通道也失败（常见于共享代理出口 IP，请稍后重试或切换网络节点）: {}",
                primary_err, web_err_msg
            ));
        }
        return Err(format!("{}；网页降级失败: {}", primary_err, web_err_msg));
    }

    Err(primary_err)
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
        let client = match build_http_client(300, Some(12)) {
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

    #[test]
    fn web_fallback_parsers_extract_tag_range_and_atom_notes() {
        assert_eq!(
            extract_tag_from_release_url(
                "https://github.com/xiaoshi164/service-deck/releases/tag/v2.24.3?tab=readme"
            )
            .as_deref(),
            Some("v2.24.3")
        );
        assert_eq!(parse_content_range_total(Some("bytes 0-0/4102246")), 4_102_246);
        assert_eq!(parse_content_range_total(Some("bytes */0")), 0);

        let atom = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v2.24.3</id>
    <updated>2026-12-13T07:29:19Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/xiaoshi164/service-deck/releases/tag/v2.24.3"/>
    <title>v2.24.3</title>
    <content type="html">&lt;h3&gt;问题修复&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;修复检查更新 403 限流&lt;/li&gt;&lt;/ul&gt;&lt;p&gt;&lt;strong&gt;Full Changelog&lt;/strong&gt;: &lt;a href=&quot;https://github.com/xiaoshi164/service-deck/compare/v2.24.2...v2.24.3&quot;&gt;&lt;tt&gt;v2.24.2...v2.24.3&lt;/tt&gt;&lt;/a&gt;&lt;/p&gt;</content>
  </entry>
</feed>"#;
        let info = parse_release_atom_entry(atom, "v2.24.3").expect("atom entry matched");
        assert_eq!(info.release_name.as_deref(), Some("v2.24.3"));
        assert_eq!(info.published_at.as_deref(), Some("2026-12-13T07:29:19Z"));
        let notes = info.release_notes.unwrap_or_default();
        assert!(notes.contains("### 问题修复"));
        assert!(notes.contains("- 修复检查更新 403 限流"));
        assert!(notes.contains("https://github.com/xiaoshi164/service-deck/compare/v2.24.2...v2.24.3"));
    }

    #[test]
    fn windows_proxy_and_jsdelivr_version_parsers_handle_common_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890/")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7892")
                .as_deref(),
            Some("http://127.0.0.1:7891/")
        );
        assert_eq!(parse_windows_proxy_server("socks=127.0.0.1:7891"), None);
        assert_eq!(normalize_http_proxy_url("socks5://127.0.0.1:7891"), None);
        assert!(is_loopback_url(
            &reqwest::Url::parse("http://127.0.0.1:19527/api/test").unwrap()
        ));
        assert!(!is_loopback_url(
            &reqwest::Url::parse("https://github.com/xiaoshi164/service-deck").unwrap()
        ));

        let picked = pick_latest_jsdelivr_version(&[
            "2.24.3".into(),
            "2.25.0-beta.1".into(),
            "2.24.4".into(),
            "2.24.1".into(),
        ]);
        assert_eq!(picked.as_deref(), Some("2.24.4"));
    }
}
