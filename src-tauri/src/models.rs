use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceType {
    Spring,
    Node,
    Custom,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniAppToolsConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wechat_devtools_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hbuilderx_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniAppServiceConfig {
    pub project_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vue_version: Option<String>,
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_dir: Option<String>,
    #[serde(default, rename = "autoOpenWeChatDevTools", skip_serializing_if = "Option::is_none")]
    pub auto_open_we_chat_dev_tools: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniAppKernelInfo {
    pub id: String,
    pub vue_version: String,
    pub label: String,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub kernel_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub description: String,
    pub recommended_node_major: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeChatDevToolsStatus {
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniAppKernelInstallState {
    pub vue_version: String,
    pub status: String,
    pub message: String,
    pub log: String,
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniAppToolsStatus {
    pub wechat_devtools: WeChatDevToolsStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hbuilderx_dir: Option<String>,
    pub kernels: Vec<UniAppKernelInfo>,
    pub kernels_root_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_install: Option<UniAppKernelInstallState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWeChatDevToolsResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
    pub project_dir: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Default for ServiceType {
    fn default() -> Self {
        Self::Custom
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    Java,
    Node,
    Maven,
    Gradle,
}

impl RuntimeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Java => "java",
            Self::Node => "node",
            Self::Maven => "maven",
            Self::Gradle => "gradle",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeSource {
    System,
    Detected,
    Manual,
    Managed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInstall {
    pub id: String,
    pub kind: RuntimeKind,
    pub name: String,
    pub version: String,
    pub major: u32,
    pub home_dir: String,
    pub executable_path: String,
    pub source: RuntimeSource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRequirement {
    pub kind: RuntimeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub major: Option<u32>,
    pub raw_version: String,
    pub source_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_maven: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_gradle: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCatalogItem {
    pub id: String,
    pub kind: RuntimeKind,
    pub label: String,
    pub version: String,
    pub major: u32,
    pub description: String,
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDownloadTask {
    pub task_id: String,
    pub catalog_id: String,
    pub kind: RuntimeKind,
    pub label: String,
    pub target_dir: String,
    pub status: String,
    pub percent: u32,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<RuntimeInstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind_service_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVarItem {
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default = "default_true_opt")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_secret: Option<bool>,
}

fn default_true_opt() -> Option<bool> {
    Some(true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvGroup {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default)]
    pub vars: Vec<EnvVarItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvPreset {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spring_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_group_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jvm_args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vars: Option<Vec<EnvVarItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScenarioStepKind {
    Command,
    LogAssert,
    Delay,
    AiCli,
    Browser,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BrowserActionKind {
    Goto,
    WaitSelector,
    Fill,
    Click,
    Press,
    Wait,
    AssertText,
    AssertUrl,
    Screenshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAction {
    pub id: String,
    pub kind: BrowserActionKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserScreenshotArtifact {
    pub label: String,
    pub url: String,
    pub ts: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserNetworkAnomaly {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_text: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageHtmlDigest {
    pub url: String,
    pub title: String,
    pub head_html: String,
    pub body_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncompiled_template_tokens: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRuntimeTruth {
    pub service_id: String,
    pub service_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_pid_verified: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_url: Option<String>,
    #[serde(default)]
    pub startup_key_lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossEndDiagnosisBundle {
    pub captured_at: u64,
    #[serde(default)]
    pub network_anomalies: Vec<BrowserNetworkAnomaly>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_html_digest: Option<PageHtmlDigest>,
    #[serde(default)]
    pub service_runtime_truth: Vec<ServiceRuntimeTruth>,
    #[serde(default)]
    pub console_errors: Vec<String>,
    #[serde(default)]
    pub correlated_backend_errors: Vec<CorrelatedServiceError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deterministic_hints: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiCliProviderId {
    Claude,
    Codex,
    Gemini,
    Opencode,
    Qoder,
    Custom,
}

impl Default for AiCliProviderId {
    fn default() -> Self {
        Self::Claude
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCliConfig {
    #[serde(default)]
    pub provider: AiCliProviderId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_args_template: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_sec: Option<u64>,
}

impl Default for AiCliConfig {
    fn default() -> Self {
        Self {
            provider: AiCliProviderId::Claude,
            command: None,
            extra_args: None,
            custom_args_template: None,
            timeout_sec: Some(180),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedAiCli {
    pub id: AiCliProviderId,
    pub name: String,
    pub binary: String,
    pub description: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioStep {
    pub id: String,
    pub name: String,
    pub kind: ScenarioStepKind,
    #[serde(default = "default_true_opt", skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_output_contains: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_regex: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_step_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_provider: Option<AiCliProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_actions: Option<Vec<BrowserAction>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_headed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_fail_on_console_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_fail_on_network_error: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceScenario {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_start_service: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_after_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready_timeout_ms: Option<u64>,
    #[serde(default)]
    pub steps: Vec<ScenarioStep>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioStepResult {
    pub step_id: String,
    pub name: String,
    pub kind: ScenarioStepKind,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_log_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_log_entry_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshots: Option<Vec<BrowserScreenshotArtifact>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_console_errors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_network_errors: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioRunRecord {
    pub run_id: String,
    pub service_id: String,
    pub scenario_id: String,
    pub scenario_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_started: Option<bool>,
    pub started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub steps: Vec<ScenarioStepResult>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_error_lines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCommandSuggestion {
    pub label: String,
    pub command: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub r#type: ServiceType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spring_build_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jvm_args: Option<String>,
    #[serde(default)]
    pub spring_config_files: Vec<String>,
    #[serde(default)]
    pub discovered_env_files: Vec<String>,
    #[serde(default)]
    pub env_group_ids: Vec<String>,
    #[serde(default)]
    pub vars: Vec<EnvVarItem>,
    #[serde(default)]
    pub presets: Vec<EnvPreset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready_pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_runtime: Option<RuntimeRequirement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java_runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maven_runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gradle_runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_setup_on_missing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uniapp: Option<UniAppServiceConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scenarios: Vec<ServiceScenario>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceGroupItem {
    pub service_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_for_ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioParamItem {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightAuthRoleInfo {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub updated_at: u64,
    pub cookie_count: usize,
    pub origin_count: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAuthCaptureInfo {
    pub session_id: String,
    pub group_id: String,
    pub role: String,
    pub target_url: String,
    pub started_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceGroup {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_preset_name: Option<String>,
    #[serde(default = "default_launch_mode")]
    pub launch_mode: String,
    #[serde(default)]
    pub items: Vec<ServiceGroupItem>,
    #[serde(default)]
    pub vars: Vec<EnvVarItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scenarios: Option<Vec<GroupScenario>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scenario_params: Option<Vec<GroupScenarioParamItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioInputField {
    pub key: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioServicePlan {
    pub service_id: String,
    pub service_name: String,
    pub needed: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub already_running: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_order: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioEnvOverride {
    pub service_id: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioConnectivityCheck {
    pub id: String,
    pub status: String,
    pub title: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_env_override: Option<GroupScenarioEnvOverride>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apply_override: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedBackendEndpoint {
    pub service_id: String,
    pub service_name: String,
    pub method: String,
    pub path: String,
    pub file: String,
    pub line: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedFrontendApiCall {
    pub service_id: String,
    pub service_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    pub path: String,
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedFrontendRoute {
    pub service_id: String,
    pub service_name: String,
    pub route_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_entry_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub router_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    pub file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioSourceVerification {
    pub status: String,
    #[serde(default)]
    pub matched_backend_endpoints: Vec<VerifiedBackendEndpoint>,
    #[serde(default)]
    pub matched_frontend_apis: Vec<VerifiedFrontendApiCall>,
    #[serde(default)]
    pub matched_frontend_routes: Vec<VerifiedFrontendRoute>,
    #[serde(default)]
    pub missing_in_frontend_endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggest_api_only_fallback: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioPreflight {
    pub summary: String,
    #[serde(default)]
    pub services: Vec<GroupScenarioServicePlan>,
    #[serde(default)]
    pub connectivity_checks: Vec<GroupScenarioConnectivityCheck>,
    #[serde(default)]
    pub inputs: Vec<GroupScenarioInputField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_start_service_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_start_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_expected_result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_expected_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_run_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_verification: Option<GroupScenarioSourceVerification>,
    pub analyzed_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_used: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioFrozenAction {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_id: Option<String>,
    pub kind: BrowserActionKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenario {
    pub id: String,
    pub name: String,
    pub goal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_service_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preflight: Option<GroupScenarioPreflight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_service_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_values: Option<HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_params: Option<Vec<GroupScenarioParamItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frozen_actions: Option<Vec<GroupScenarioFrozenAction>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playwright_spec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playwright_spec_updated_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_started_services_after_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headed: Option<bool>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioCheckpoint {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_name: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorrelatedServiceError {
    pub service_id: String,
    pub service_name: String,
    pub ts: u64,
    pub level: String,
    pub line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupActiveServiceEndpoint {
    pub service_id: String,
    pub service_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupScenarioRunRecord {
    pub run_id: String,
    pub group_id: String,
    pub group_name: String,
    pub scenario_id: String,
    pub scenario_name: String,
    pub goal: String,
    pub mode: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_label: Option<String>,
    pub started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub started_service_ids: Vec<String>,
    #[serde(default)]
    pub active_services: Vec<GroupActiveServiceEndpoint>,
    #[serde(default)]
    pub checkpoints: Vec<GroupScenarioCheckpoint>,
    #[serde(default)]
    pub recorded_actions: Vec<GroupScenarioFrozenAction>,
    #[serde(default)]
    pub screenshots: Vec<BrowserScreenshotArtifact>,
    #[serde(default)]
    pub browser_console_errors: Vec<String>,
    #[serde(default)]
    pub browser_network_errors: Vec<String>,
    #[serde(default)]
    pub correlated_backend_errors: Vec<CorrelatedServiceError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnosis_bundle: Option<CrossEndDiagnosisBundle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playwright_spec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playwright_assertions_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playwright_heal_attempts: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auth_state_roles: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_behavior: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_behavior: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_cause_analysis: Option<String>,
    pub log: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn default_launch_mode() -> String {
    "sequential".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_mcp_mode")]
    pub mode: String,
    #[serde(default)]
    pub mode_confirmed_by_user: bool,
}

fn default_true() -> bool {
    true
}

fn default_mcp_mode() -> String {
    "readonly".to_string()
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: "readonly".to_string(),
            mode_confirmed_by_user: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLoadWarning {
    pub kind: String,
    pub path: String,
    pub message: String,
    pub recovery_hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallRecord {
    pub id: u64,
    pub ts: u64,
    pub tool: String,
    pub summary: String,
    pub ok: bool,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedMcpServer {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub transport: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_client_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

impl ManagedMcpServer {
    pub fn exposes_tool(&self, name: &str) -> bool {
        self.enabled_tools.as_ref().map_or(true, |tools| tools.iter().any(|t| t == name))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHubConfig {
    #[serde(default)]
    pub servers: Vec<ManagedMcpServer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_client_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub services: Vec<ServiceConfig>,
    #[serde(default)]
    pub env_groups: Vec<EnvGroup>,
    #[serde(default)]
    pub groups: Vec<ServiceGroup>,
    #[serde(default = "default_preset_names")]
    pub global_preset_names: Vec<String>,
    #[serde(default)]
    pub recent_scan_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_storage_dir: Option<String>,
    #[serde(default)]
    pub custom_runtimes: Vec<RuntimeInstall>,
    #[serde(default)]
    pub mcp: Option<McpConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_hub: Option<McpHubConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_cli: Option<AiCliConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npm_registry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uniapp: Option<UniAppToolsConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDependencyStatus {
    pub service_id: String,
    pub status: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_running_setup: Option<bool>,
}

fn default_version() -> u32 {
    1
}

fn default_preset_names() -> Vec<String> {
    vec!["dev".into(), "test".into(), "prod".into()]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceRuntimeStatus {
    Stopped,
    Starting,
    Running,
    Stopping,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceReadinessStatus {
    Pending,
    Ready,
    Timeout,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceReadinessMethod {
    Tcp,
    Http,
    Regex,
    Process,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceReadinessInfo {
    pub status: ServiceReadinessStatus,
    pub method: ServiceReadinessMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRuntime {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
    pub service_id: String,
    pub status: ServiceRuntimeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readiness: Option<ServiceReadinessInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_startup_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_preset_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_pid_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_url: Option<String>,
    #[serde(default)]
    pub detected_urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub startup_key_lines: Vec<String>,
    pub error_count: u64,
    pub warn_count: u64,
    pub log_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preparing: Option<bool>,
}

impl ServiceRuntime {
    pub fn stopped(service_id: String) -> Self {
        Self {
            wsl_distro: None,
            service_id,
            status: ServiceRuntimeStatus::Stopped,
            readiness: None,
            pid: None,
            started_at: None,
            ready_at: None,
            startup_duration_ms: None,
            prev_startup_duration_ms: None,
            stopped_at: None,
            exit_code: None,
            active_preset_id: None,
            active_preset_name: None,
            configured_port: None,
            actual_port: None,
            port_pid_verified: None,
            detected_port: None,
            entry_url: None,
            detected_urls: Vec::new(),
            startup_key_lines: Vec::new(),
            error_count: 0,
            warn_count: 0,
            log_count: 0,
            memory_mb: None,
            resolved_command: None,
            last_error: None,
            preparing: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: u64,
    pub service_id: String,
    pub ts: u64,
    pub stream: String,
    pub level: String,
    pub raw: String,
    pub plain: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEnvEntry {
    pub key: String,
    pub value: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
}

impl EnvVarItem {
    pub fn plain(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
            enabled: Some(true),
            comment: None,
            secret: None,
            secret_ref: None,
            has_secret: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedEnvFileInfo {
    pub path: String,
    pub resolved_path: String,
    pub exists: bool,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRuntimes {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java: Option<RuntimeInstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<RuntimeInstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maven: Option<RuntimeInstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gradle: Option<RuntimeInstall>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEnvPreview {
    pub command: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spring_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_runtimes: Option<ResolvedRuntimes>,
    pub env_entries: Vec<ResolvedEnvEntry>,
    pub loaded_files: Vec<LoadedEnvFileInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    pub port: u16,
    pub protocol: String,
    pub local_address: String,
    pub pid: u32,
    pub process_name: String,
    pub state: String,
    pub matched_service_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedServiceCandidate {
    pub temp_id: String,
    pub name: String,
    pub r#type: ServiceType,
    pub cwd: String,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_explicit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_conflict_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub framework: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uniapp: Option<UniAppServiceConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spring_build_tool: Option<String>,
    pub spring_profiles: Vec<String>,
    pub spring_config_files: Vec<String>,
    pub env_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scripts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_runtime: Option<RuntimeRequirement>,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub already_exists: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchOption {
    pub label: String,
    pub command: String,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssetInfo {
    pub name: String,
    pub size: u64,
    pub download_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    pub release_url: String,
    pub install_kind: String,
    pub can_self_update: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_exe_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_asset: Option<UpdateAssetInfo>,
    pub checked_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadTask {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub message: String,
}

impl Default for UpdateDownloadTask {
    fn default() -> Self {
        Self {
            status: "idle".into(),
            variant: None,
            version: None,
            asset_name: None,
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0,
            saved_path: None,
            sha256: None,
            message: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerMessage {
    Snapshot {
        runtimes: HashMap<String, ServiceRuntime>,
    },
    Status {
        runtime: ServiceRuntime,
    },
    Logs {
        #[serde(rename = "serviceId")]
        service_id: String,
        entries: Vec<LogEntry>,
    },
    LogsCleared {
        #[serde(rename = "serviceId")]
        service_id: String,
    },
    ConfigUpdated {
        config: AppConfig,
    },
    RuntimeDownload {
        task: RuntimeDownloadTask,
    },
    AppUpdate {
        task: UpdateDownloadTask,
    },
    ScenarioRun {
        run: ScenarioRunRecord,
    },
    GroupScenarioRun {
        run: GroupScenarioRunRecord,
    },
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
