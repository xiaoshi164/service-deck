import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, EnvVarItem } from '../shared/types.js';
import { atomicWriteFileSync, DATA_DIR, restrictFileToCurrentUser } from './storage.js';

export const SECRET_MASK = '••••••••';

interface EncryptedEntry {
  iv: string;
  tag: string;
  ct: string;
}

interface SecretVaultFile {
  version: 1;
  entries: Record<string, EncryptedEntry>;
}

const masterKeyCache = new Map<string, Buffer>();

function dpapiProtect(rawKey: Buffer): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Security; ' +
          '$raw = [Convert]::FromBase64String($env:SD_VAULT_KEY_B64); ' +
          '$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
          '[Convert]::ToBase64String($enc)',
      ],
      {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 8000,
        env: { ...process.env, SD_VAULT_KEY_B64: rawKey.toString('base64') },
      }
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

function dpapiUnprotect(protectedB64: string): Buffer | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Security; ' +
          '$enc = [Convert]::FromBase64String($env:SD_VAULT_ENC_B64); ' +
          '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
          '[Convert]::ToBase64String($raw)',
      ],
      {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 8000,
        env: { ...process.env, SD_VAULT_ENC_B64: protectedB64.trim() },
      }
    ).trim();
    if (!out) return null;
    const buf = Buffer.from(out, 'base64');
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}

function getOrCreateMasterKey(vaultDir = DATA_DIR): Buffer {
  const resolvedDir = path.resolve(vaultDir);
  const cached = masterKeyCache.get(resolvedDir);
  if (cached) return cached;

  fs.mkdirSync(resolvedDir, { recursive: true });
  const dpapiFile = path.join(resolvedDir, 'secrets.key.dpapi');
  const localFile = path.join(resolvedDir, 'secrets.key.local');

  if (fs.existsSync(dpapiFile)) {
    const enc = fs.readFileSync(dpapiFile, 'utf-8').trim();
    const unwrapped = dpapiUnprotect(enc);
    if (unwrapped) {
      masterKeyCache.set(resolvedDir, unwrapped);
      return unwrapped;
    }
  }

  if (fs.existsSync(localFile)) {
    const hex = fs.readFileSync(localFile, 'utf-8').trim();
    const buf = Buffer.from(hex, 'hex');
    if (buf.length === 32) {
      masterKeyCache.set(resolvedDir, buf);
      return buf;
    }
  }

  const fresh = crypto.randomBytes(32);
  const sealed = dpapiProtect(fresh);
  if (sealed) {
    atomicWriteFileSync(dpapiFile, `${sealed}\n`);
    restrictFileToCurrentUser(dpapiFile);
  } else {
    atomicWriteFileSync(localFile, `${fresh.toString('hex')}\n`);
    restrictFileToCurrentUser(localFile);
  }
  masterKeyCache.set(resolvedDir, fresh);
  return fresh;
}

function readVault(vaultDir = DATA_DIR): SecretVaultFile {
  const vaultFile = path.join(path.resolve(vaultDir), 'secrets.vault.json');
  if (!fs.existsSync(vaultFile)) {
    return { version: 1, entries: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultFile, 'utf-8')) as Partial<SecretVaultFile>;
    if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
      return { version: 1, entries: parsed.entries };
    }
  } catch {
    // ignore corrupt vault read
  }
  return { version: 1, entries: {} };
}

function writeVault(vault: SecretVaultFile, vaultDir = DATA_DIR): void {
  const vaultFile = path.join(path.resolve(vaultDir), 'secrets.vault.json');
  atomicWriteFileSync(vaultFile, `${JSON.stringify(vault, null, 2)}\n`);
  restrictFileToCurrentUser(vaultFile);
}

function generateSecretRef(): string {
  return `sd-sec-${crypto.randomBytes(8).toString('hex')}`;
}

export function setSecret(secretRef: string, plaintext: string, vaultDir = DATA_DIR): void {
  const key = getOrCreateMasterKey(vaultDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const vault = readVault(vaultDir);
  vault.entries[secretRef] = {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
  writeVault(vault, vaultDir);
}

export function getSecret(secretRef: string, vaultDir = DATA_DIR): string | undefined {
  const vault = readVault(vaultDir);
  const entry = vault.entries[secretRef];
  if (!entry) return undefined;
  try {
    const key = getOrCreateMasterKey(vaultDir);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(entry.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(entry.ct, 'base64')),
      decipher.final(),
    ]);
    return pt.toString('utf-8');
  } catch {
    return undefined;
  }
}

export function deleteSecret(secretRef: string, vaultDir = DATA_DIR): void {
  const vault = readVault(vaultDir);
  if (secretRef in vault.entries) {
    delete vault.entries[secretRef];
    writeVault(vault, vaultDir);
  }
}

export interface SecretVaultTransaction {
  obsoleteRefs: string[];
  createdRefs: string[];
  commitVaultCleanup: () => void;
  rollbackVaultWrites: () => void;
}

export function collectOwnedSecretRefs(cfg?: AppConfig | null): Set<string> {
  const refs = new Set<string>();
  if (!cfg) return refs;
  const collect = (vars?: EnvVarItem[]) => {
    for (const v of vars || []) {
      if (v.secret === true && v.secretRef?.trim()) {
        refs.add(v.secretRef.trim());
      }
    }
  };
  for (const s of cfg.services || []) {
    collect(s.vars);
    for (const p of s.presets || []) collect(p.vars);
  }
  for (const g of cfg.groups || []) collect(g.vars);
  for (const eg of cfg.envGroups || []) collect(eg.vars);
  return refs;
}

function prepareEnvVars(
  vars: EnvVarItem[],
  vaultDir: string,
  obsoleteRefs: string[],
  createdRefs: string[]
): void {
  for (const item of vars) {
    if (item.secret === true) {
      let refId = item.secretRef?.trim();
      if (item.value && item.value !== SECRET_MASK) {
        if (!refId) {
          refId = generateSecretRef();
          item.secretRef = refId;
          setSecret(refId, item.value, vaultDir);
          createdRefs.push(refId);
        } else {
          const existingVal = getSecret(refId, vaultDir);
          if (existingVal === undefined) {
            setSecret(refId, item.value, vaultDir);
            createdRefs.push(refId);
          } else if (existingVal !== item.value) {
            // Rotate to a new ref so a failed disk save leaves the previous ref untouched
            const nextRef = generateSecretRef();
            item.secretRef = nextRef;
            setSecret(nextRef, item.value, vaultDir);
            createdRefs.push(nextRef);
            obsoleteRefs.push(refId);
          }
        }
        item.hasSecret = true;
      } else {
        if (!refId) {
          refId = generateSecretRef();
          item.secretRef = refId;
        }
        if (!item.hasSecret && getSecret(refId, vaultDir) !== undefined) {
          item.hasSecret = true;
        }
      }
      // Never persist plaintext secrets into config.json
      item.value = '';
    } else {
      if (item.secretRef) {
        const oldRef = item.secretRef;
        delete item.secretRef;
        if (!item.value || item.value === SECRET_MASK) {
          item.value = getSecret(oldRef, vaultDir) || '';
        }
        // Defer deletion until config.json is durably persisted to disk
        obsoleteRefs.push(oldRef);
      }
      delete item.hasSecret;
      delete item.secret;
    }
  }
}

export function prepareConfigSecrets(
  config: AppConfig,
  vaultDir = DATA_DIR,
  previousConfig?: AppConfig | null
): SecretVaultTransaction {
  const prevRefs = collectOwnedSecretRefs(previousConfig);
  const obsoleteRefs: string[] = [];
  const createdRefs: string[] = [];

  for (const svc of config.services || []) {
    prepareEnvVars(svc.vars || [], vaultDir, obsoleteRefs, createdRefs);
    for (const preset of svc.presets || []) {
      if (preset.vars) prepareEnvVars(preset.vars, vaultDir, obsoleteRefs, createdRefs);
    }
  }
  for (const grp of config.groups || []) {
    if (grp.vars) prepareEnvVars(grp.vars, vaultDir, obsoleteRefs, createdRefs);
  }
  for (const eg of config.envGroups || []) {
    prepareEnvVars(eg.vars || [], vaultDir, obsoleteRefs, createdRefs);
  }

  const nextRefs = collectOwnedSecretRefs(config);
  for (const oldRef of prevRefs) {
    if (!nextRefs.has(oldRef)) {
      obsoleteRefs.push(oldRef);
    }
  }

  return {
    obsoleteRefs,
    createdRefs,
    commitVaultCleanup: () => {
      const stillOwned = collectOwnedSecretRefs(config);
      for (const ref of new Set(obsoleteRefs)) {
        if (!stillOwned.has(ref)) {
          deleteSecret(ref, vaultDir);
        }
      }
    },
    rollbackVaultWrites: () => {
      for (const ref of new Set(createdRefs)) {
        if (!prevRefs.has(ref)) {
          deleteSecret(ref, vaultDir);
        }
      }
    },
  };
}

export async function commitConfigSecretsWithSave(
  candidate: AppConfig,
  saveFn: (cfg: AppConfig) => void | Promise<void>,
  vaultDir = DATA_DIR,
  previousConfig?: AppConfig | null
): Promise<void> {
  const tx = prepareConfigSecrets(candidate, vaultDir, previousConfig);
  try {
    await saveFn(candidate);
  } catch (err) {
    tx.rollbackVaultWrites();
    throw err;
  }
  tx.commitVaultCleanup();
}

export function sealEnvVars(vars: EnvVarItem[], vaultDir = DATA_DIR): void {
  const obsoleteRefs: string[] = [];
  const createdRefs: string[] = [];
  prepareEnvVars(vars, vaultDir, obsoleteRefs, createdRefs);
  const stillOwned = new Set(
    vars
      .filter((v) => v.secret === true && v.secretRef?.trim())
      .map((v) => v.secretRef!.trim())
  );
  for (const ref of new Set(obsoleteRefs)) {
    if (!stillOwned.has(ref)) {
      deleteSecret(ref, vaultDir);
    }
  }
}

export function sealConfigSecrets(config: AppConfig, vaultDir = DATA_DIR): void {
  const tx = prepareConfigSecrets(config, vaultDir);
  tx.commitVaultCleanup();
}

export function resolveVarValue(
  item: EnvVarItem,
  vaultDir = DATA_DIR
): { value: string; isSecret: boolean } {
  if (item.secret === true) {
    if (item.value && item.value !== SECRET_MASK) {
      return { value: item.value, isSecret: true };
    }
    if (item.secretRef) {
      return { value: getSecret(item.secretRef, vaultDir) || '', isSecret: true };
    }
    return { value: '', isSecret: true };
  }
  return { value: item.value || '', isSecret: false };
}

export function configOwnsSecretRef(cfg: AppConfig, secretRef: string): boolean {
  const matches = (vars?: EnvVarItem[]) =>
    (vars || []).some((v) => v.secret === true && v.secretRef === secretRef);

  if ((cfg.services || []).some((s) => matches(s.vars) || (s.presets || []).some((p) => matches(p.vars)))) {
    return true;
  }
  if ((cfg.groups || []).some((g) => matches(g.vars))) {
    return true;
  }
  return (cfg.envGroups || []).some((g) => matches(g.vars));
}
