use crate::models::{AppConfig, EnvVarItem};
use keyring::Entry;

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

pub fn seal_env_vars(vars: &mut [EnvVarItem]) -> Result<(), String> {
    for item in vars.iter_mut() {
        if item.secret == Some(true) {
            let ref_id = match item.secret_ref.clone().filter(|s| !s.trim().is_empty()) {
                Some(r) => r,
                None => {
                    let generated = generate_secret_ref();
                    item.secret_ref = Some(generated.clone());
                    generated
                }
            };
            if !item.value.is_empty() && item.value != SECRET_MASK {
                set_secret(&ref_id, &item.value)?;
                item.has_secret = Some(true);
            } else if item.has_secret != Some(true) && get_secret(&ref_id).is_some() {
                item.has_secret = Some(true);
            }
            // Never persist plaintext secrets into config.json
            item.value.clear();
        } else {
            if let Some(old_ref) = item.secret_ref.take() {
                if item.value.is_empty() || item.value == SECRET_MASK {
                    item.value = get_secret(&old_ref).unwrap_or_default();
                }
                delete_secret(&old_ref);
            }
            item.has_secret = None;
            item.secret = None;
        }
    }
    Ok(())
}

pub fn seal_config_secrets(config: &mut AppConfig) -> Result<(), String> {
    for svc in &mut config.services {
        seal_env_vars(&mut svc.vars)?;
        for preset in &mut svc.presets {
            if let Some(ref mut pvars) = preset.vars {
                seal_env_vars(pvars)?;
            }
        }
    }
    for grp in &mut config.groups {
        seal_env_vars(&mut grp.vars)?;
    }
    for eg in &mut config.env_groups {
        seal_env_vars(&mut eg.vars)?;
    }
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
