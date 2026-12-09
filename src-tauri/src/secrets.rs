use crate::models::{AppConfig, EnvVarItem};
use keyring::Entry;
use std::collections::HashSet;

const SERVICE_NAME: &str = "ServiceDeck";
pub const SECRET_MASK: &str = "••••••••";

fn generate_secret_ref() -> String {
    let mut buf = [0u8; 8];
    if getrandom::getrandom(&mut buf).is_ok() {
        let hex: String = buf.iter().map(|b| format!("{:02x}", b)).collect();
        return format!("sd-sec-{}", hex);
    }
    format!("sd-sec-{}", crate::models::now_ms())
}

pub fn set_secret(secret_ref: &str, plaintext: &str) -> Result<(), String> {
    let entry = Entry::new(SERVICE_NAME, secret_ref)
        .map_err(|e| format!("初始化系统凭据管理器失败: {}", e))?;
    entry
        .set_password(plaintext)
        .map_err(|e| format!("写入系统凭据失败 ({}): {}", secret_ref, e))
}

pub fn get_secret(secret_ref: &str) -> Option<String> {
    let entry = Entry::new(SERVICE_NAME, secret_ref).ok()?;
    entry.get_password().ok()
}

pub fn delete_secret(secret_ref: &str) {
    if let Ok(entry) = Entry::new(SERVICE_NAME, secret_ref) {
        let _ = entry.delete_credential();
    }
}

pub trait SecretBackend {
    fn set(&mut self, secret_ref: &str, plaintext: &str) -> Result<(), String>;
    fn get(&self, secret_ref: &str) -> Option<String>;
    fn delete(&mut self, secret_ref: &str);
}

struct OsKeyringBackend;

impl SecretBackend for OsKeyringBackend {
    fn set(&mut self, secret_ref: &str, plaintext: &str) -> Result<(), String> {
        set_secret(secret_ref, plaintext)
    }
    fn get(&self, secret_ref: &str) -> Option<String> {
        get_secret(secret_ref)
    }
    fn delete(&mut self, secret_ref: &str) {
        delete_secret(secret_ref);
    }
}

pub fn collect_owned_secret_refs(config: &AppConfig) -> HashSet<String> {
    let mut refs = HashSet::new();
    let mut collect = |vars: &[EnvVarItem]| {
        for v in vars {
            if v.secret == Some(true) {
                if let Some(ref r) = v.secret_ref {
                    let t = r.trim();
                    if !t.is_empty() {
                        refs.insert(t.to_string());
                    }
                }
            }
        }
    };
    for svc in &config.services {
        collect(&svc.vars);
        for p in &svc.presets {
            if let Some(ref pvars) = p.vars {
                collect(pvars);
            }
        }
    }
    for grp in &config.groups {
        collect(&grp.vars);
    }
    for eg in &config.env_groups {
        collect(&eg.vars);
    }
    refs
}

pub struct SecretVaultTransaction {
    pub obsolete_refs: Vec<String>,
    pub created_refs: Vec<String>,
    prev_refs: HashSet<String>,
}

impl SecretVaultTransaction {
    pub fn commit_with<B: SecretBackend>(&self, committed_cfg: &AppConfig, backend: &mut B) {
        let still_owned = collect_owned_secret_refs(committed_cfg);
        let mut seen = HashSet::new();
        for r in &self.obsolete_refs {
            if seen.insert(r.as_str()) && !still_owned.contains(r) {
                backend.delete(r);
            }
        }
    }

    pub fn commit_vault_cleanup(&self, committed_cfg: &AppConfig) {
        let mut backend = OsKeyringBackend;
        self.commit_with(committed_cfg, &mut backend);
    }

    pub fn rollback_with<B: SecretBackend>(&self, backend: &mut B) {
        let mut seen = HashSet::new();
        for r in &self.created_refs {
            if seen.insert(r.as_str()) && !self.prev_refs.contains(r) {
                backend.delete(r);
            }
        }
    }

    pub fn rollback_vault_writes(&self) {
        let mut backend = OsKeyringBackend;
        self.rollback_with(&mut backend);
    }
}

fn prepare_env_vars_with<B: SecretBackend>(
    vars: &mut [EnvVarItem],
    backend: &mut B,
    obsolete_refs: &mut Vec<String>,
    created_refs: &mut Vec<String>,
) -> Result<(), String> {
    for item in vars.iter_mut() {
        if item.secret == Some(true) {
            let existing_ref = item
                .secret_ref
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            if !item.value.is_empty() && item.value != SECRET_MASK {
                match existing_ref {
                    None => {
                        let generated = generate_secret_ref();
                        backend.set(&generated, &item.value)?;
                        created_refs.push(generated.clone());
                        item.secret_ref = Some(generated);
                    }
                    Some(ref_id) => match backend.get(&ref_id) {
                        None => {
                            backend.set(&ref_id, &item.value)?;
                            created_refs.push(ref_id.clone());
                            item.secret_ref = Some(ref_id);
                        }
                        Some(old_val) if old_val != item.value => {
                            // Rotate to a new ref so failed config save preserves the old credential
                            let next_ref = generate_secret_ref();
                            backend.set(&next_ref, &item.value)?;
                            created_refs.push(next_ref.clone());
                            obsolete_refs.push(ref_id);
                            item.secret_ref = Some(next_ref);
                        }
                        Some(_) => {
                            item.secret_ref = Some(ref_id);
                        }
                    },
                }
                item.has_secret = Some(true);
            } else {
                let ref_id = match existing_ref {
                    Some(r) => r,
                    None => {
                        let generated = generate_secret_ref();
                        item.secret_ref = Some(generated.clone());
                        generated
                    }
                };
                if item.has_secret != Some(true) && backend.get(&ref_id).is_some() {
                    item.has_secret = Some(true);
                }
            }
            // Never persist plaintext secrets into config.json
            item.value.clear();
        } else {
            if let Some(old_ref) = item.secret_ref.take() {
                if item.value.is_empty() || item.value == SECRET_MASK {
                    item.value = backend.get(&old_ref).unwrap_or_default();
                }
                // Defer vault deletion until config.json write succeeds
                obsolete_refs.push(old_ref);
            }
            item.has_secret = None;
            item.secret = None;
        }
    }
    Ok(())
}

pub fn prepare_config_secrets_with<B: SecretBackend>(
    config: &mut AppConfig,
    prev_refs: HashSet<String>,
    backend: &mut B,
) -> Result<SecretVaultTransaction, String> {
    let mut obsolete_refs = Vec::new();
    let mut created_refs = Vec::new();

    for svc in &mut config.services {
        prepare_env_vars_with(&mut svc.vars, backend, &mut obsolete_refs, &mut created_refs)?;
        for preset in &mut svc.presets {
            if let Some(ref mut pvars) = preset.vars {
                prepare_env_vars_with(pvars, backend, &mut obsolete_refs, &mut created_refs)?;
            }
        }
    }
    for grp in &mut config.groups {
        prepare_env_vars_with(&mut grp.vars, backend, &mut obsolete_refs, &mut created_refs)?;
    }
    for eg in &mut config.env_groups {
        prepare_env_vars_with(&mut eg.vars, backend, &mut obsolete_refs, &mut created_refs)?;
    }

    let next_refs = collect_owned_secret_refs(config);
    for old_ref in &prev_refs {
        if !next_refs.contains(old_ref) {
            obsolete_refs.push(old_ref.clone());
        }
    }

    Ok(SecretVaultTransaction {
        obsolete_refs,
        created_refs,
        prev_refs,
    })
}

pub fn prepare_config_secrets(
    config: &mut AppConfig,
    prev_refs: HashSet<String>,
) -> Result<SecretVaultTransaction, String> {
    let mut backend = OsKeyringBackend;
    prepare_config_secrets_with(config, prev_refs, &mut backend)
}

#[allow(dead_code)]
pub fn seal_config_secrets(config: &mut AppConfig) -> Result<(), String> {
    let tx = prepare_config_secrets(config, HashSet::new())?;
    tx.commit_vault_cleanup(config);
    Ok(())
}

/// Resolve the runtime plaintext value of an EnvVarItem, returning `(plaintext, is_secret)`.
pub fn resolve_var_value(item: &EnvVarItem) -> (String, bool) {
    if item.secret == Some(true) {
        if !item.value.is_empty() && item.value != SECRET_MASK {
            return (item.value.clone(), true);
        }
        if let Some(ref secret_ref) = item.secret_ref {
            return (get_secret(secret_ref).unwrap_or_default(), true);
        }
        return (String::new(), true);
    }
    (item.value.clone(), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ServiceConfig, ServiceType};
    use crate::storage::create_empty_config;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MockVault {
        map: HashMap<String, String>,
    }

    impl SecretBackend for MockVault {
        fn set(&mut self, secret_ref: &str, plaintext: &str) -> Result<(), String> {
            self.map.insert(secret_ref.to_string(), plaintext.to_string());
            Ok(())
        }
        fn get(&self, secret_ref: &str) -> Option<String> {
            self.map.get(secret_ref).cloned()
        }
        fn delete(&mut self, secret_ref: &str) {
            self.map.remove(secret_ref);
        }
    }

    fn sample_service_with_secret() -> ServiceConfig {
        let mut var = EnvVarItem::plain("DB_PASS", "orig-中文-secret!");
        var.secret = Some(true);
        ServiceConfig {
            id: "svc-sec-1".into(),
            name: "api".into(),
            r#type: ServiceType::Node,
            cwd: ".".into(),
            command: "node index.js".into(),
            args: None,
            port: None,
            spring_build_tool: None,
            spring_profile: None,
            spring_config_files: None,
            jvm_opts: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
            gradle_runtime_id: None,
            required_runtime: None,
            env_files: Vec::new(),
            discovered_env_files: None,
            env_group_ids: Vec::new(),
            vars: vec![var],
            presets: Vec::new(),
            active_preset_id: None,
            auto_restart: None,
            ready_pattern: None,
            stop_signal: None,
            color: None,
            notes: None,
            setup_command: None,
            scenarios: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn failed_config_save_preserves_vault_secret_during_unseal_and_rotation() {
        let mut vault = MockVault::default();
        let mut committed = create_empty_config();
        committed.services.push(sample_service_with_secret());

        let tx1 = prepare_config_secrets_with(&mut committed, HashSet::new(), &mut vault).unwrap();
        tx1.commit_with(&committed, &mut vault);
        let orig_ref = committed.services[0].vars[0].secret_ref.clone().unwrap();
        assert_eq!(committed.services[0].vars[0].value, "");
        assert_eq!(vault.get(&orig_ref).as_deref(), Some("orig-中文-secret!"));

        // 1. Unseal candidate, then simulate disk write failure (do NOT call commit_with)
        let prev_refs = collect_owned_secret_refs(&committed);
        let mut unseal_candidate = committed.clone();
        unseal_candidate.services[0].vars[0].secret = Some(false);
        unseal_candidate.services[0].vars[0].value = SECRET_MASK.into();

        let tx_fail =
            prepare_config_secrets_with(&mut unseal_candidate, prev_refs.clone(), &mut vault)
                .unwrap();
        assert_eq!(unseal_candidate.services[0].vars[0].value, "orig-中文-secret!");
        // Disk write fails -> rollback_with keeps orig_ref untouched!
        tx_fail.rollback_with(&mut vault);
        assert_eq!(
            vault.get(&orig_ref).as_deref(),
            Some("orig-中文-secret!"),
            "original credential must survive failed config save"
        );

        // 2. Rotate secret value, then simulate disk write failure -> new ref deleted, old ref intact
        let mut rotate_candidate = committed.clone();
        rotate_candidate.services[0].vars[0].value = "new-rotated-pass!".into();
        let tx_rot_fail =
            prepare_config_secrets_with(&mut rotate_candidate, prev_refs.clone(), &mut vault)
                .unwrap();
        let new_ref = rotate_candidate.services[0].vars[0].secret_ref.clone().unwrap();
        assert_ne!(new_ref, orig_ref);
        tx_rot_fail.rollback_with(&mut vault);
        assert_eq!(vault.get(&new_ref), None);
        assert_eq!(vault.get(&orig_ref).as_deref(), Some("orig-中文-secret!"));

        // 3. Unseal succeeds on retry -> commit_with now cleans up orig_ref
        let mut unseal_ok = committed.clone();
        unseal_ok.services[0].vars[0].secret = Some(false);
        let tx_ok = prepare_config_secrets_with(&mut unseal_ok, prev_refs, &mut vault).unwrap();
        tx_ok.commit_with(&unseal_ok, &mut vault);
        assert_eq!(unseal_ok.services[0].vars[0].value, "orig-中文-secret!");
        assert_eq!(vault.get(&orig_ref), None);
    }
}
