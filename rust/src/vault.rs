// 加密文档保险库（信封加密）：
// 主密码 --argon2id--> KEK，KEK 只在派生瞬间存在，用完即弃；
// 随机 32 字节 DEK 由 KEK 以 AES-256-GCM 包裹后存入 vault.json，解锁后驻留内核内存（Zeroizing 清零）。
// 文档正文用 DEK 加密：AES-256-GCM，每次写入随机 96 位 nonce，AAD 绑定文档 id 防跨文档换密文。
// vault.json 只含盐、KDF 参数、校验块与被包裹的 DEK，不含明文秘密，随空间同步/快照/迁移走；
// 远端拿到 vault.json 只能暴力穷举主密码（argon2id 抬高成本）。主密码丢失不可恢复。

use crate::error::AppError;
use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;
use zeroize::Zeroizing;

/// 落盘正文标记：加密文档的正文是一行 `enc:v1:<base64(nonce||ct)>`
pub const BODY_PREFIX: &str = "enc:v1:";
/// vault 信封的 AAD：与文档正文（AAD=文档 id）区分域
const VAULT_AAD: &[u8] = b"blocknotes-vault";
const CHECK_PLAINTEXT: &[u8] = b"blocknotes-vault-check-v1";
const VAULT_VERSION: i64 = 1;
const KDF_ALGO: &str = "argon2id";
const DEFAULT_M_KIB: u32 = 65536; // 64 MiB，桌面端解锁一次可接受
const DEFAULT_T: u32 = 3;
const DEFAULT_P: u32 = 1;
const DEK_LEN: usize = 32;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;

#[derive(Clone)]
pub struct Blob {
    pub nonce: Vec<u8>,
    pub ct: Vec<u8>,
}

#[derive(Clone)]
pub struct Kdf {
    pub salt: Vec<u8>,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

#[derive(Clone)]
pub struct VaultFile {
    pub kdf: Kdf,
    pub check: Blob,
    pub wrapped: Blob,
}

fn b64_field(raw: &Value, key: &str, expect_len: Option<usize>) -> Result<Vec<u8>, AppError> {
    let text = raw.get(key).and_then(Value::as_str).unwrap_or("");
    let bytes = B64.decode(text).map_err(|_| AppError::conflict("VAULT_CORRUPT", format!("vault.json 的 {key} 不是合法 base64")))?;
    if let Some(expect_len) = expect_len {
        if bytes.len() != expect_len {
            return Err(AppError::conflict("VAULT_CORRUPT", format!("vault.json 的 {key} 长度不符")));
        }
    }
    Ok(bytes)
}

fn parse_blob(raw: &Value) -> Result<Blob, AppError> {
    let nonce = b64_field(raw, "nonce", Some(NONCE_LEN))?;
    let ct = b64_field(raw, "ct", None)?;
    if ct.is_empty() { return Err(AppError::conflict("VAULT_CORRUPT", "vault.json 密文为空")); }
    Ok(Blob { nonce, ct })
}

fn parse_vault(raw: &Value) -> Result<VaultFile, AppError> {
    if raw.get("v").and_then(Value::as_i64) != Some(VAULT_VERSION) {
        return Err(AppError::conflict("VAULT_CORRUPT", "vault.json 版本不识别"));
    }
    let kdf = raw.get("kdf").filter(|v| v.is_object()).ok_or_else(|| AppError::conflict("VAULT_CORRUPT", "vault.json 缺少 kdf"))?;
    if kdf.get("algo").and_then(Value::as_str) != Some(KDF_ALGO) {
        return Err(AppError::conflict("VAULT_CORRUPT", "vault.json KDF 算法不识别"));
    }
    let salt = b64_field(kdf, "salt", Some(SALT_LEN))?;
    let num = |key: &str, min: u32, max: u32| kdf.get(key).and_then(Value::as_u64).filter(|v| *v >= min as u64 && *v <= max as u64).map(|v| v as u32);
    let m_kib = num("mKib", 8192, 1_048_576).unwrap_or(DEFAULT_M_KIB);
    let t = num("t", 1, 10).unwrap_or(DEFAULT_T);
    let p = num("p", 1, 8).unwrap_or(DEFAULT_P);
    Ok(VaultFile {
        kdf: Kdf { salt, m_kib, t, p },
        check: parse_blob(raw.get("check").unwrap_or(&Value::Null))?,
        wrapped: parse_blob(raw.get("wrapped").unwrap_or(&Value::Null))?,
    })
}

/// 读 vault.json：文件缺失 → None；存在但损坏 → 显式报错（绝不静默降级，
/// 否则 setup 会把包着旧 DEK 的文件覆盖掉，加密文档全部失联）。
pub fn load(path: impl AsRef<Path>) -> Result<Option<VaultFile>, AppError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let raw: Value = serde_json::from_str(&text).map_err(|_| AppError::conflict("VAULT_CORRUPT", "vault.json 不是合法 JSON"))?;
    parse_vault(&raw).map(Some)
}

pub fn save(path: impl AsRef<Path>, file: &VaultFile) -> Result<(), AppError> {
    let blob = |blob: &Blob| json!({ "nonce": B64.encode(&blob.nonce), "ct": B64.encode(&blob.ct) });
    let raw = json!({
        "v": VAULT_VERSION,
        "kdf": { "algo": KDF_ALGO, "salt": B64.encode(&file.kdf.salt), "mKib": file.kdf.m_kib, "t": file.kdf.t, "p": file.kdf.p },
        "check": blob(&file.check),
        "wrapped": blob(&file.wrapped),
    });
    crate::util::atomic_write(path, serde_json::to_vec_pretty(&raw)?)
}

fn cipher_for(key: &[u8; 32]) -> Aes256Gcm {
    Aes256Gcm::new(key.into())
}

fn seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Blob, AppError> {
    let cipher = cipher_for(key);
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ct = cipher
        .encrypt(&nonce, Payload { msg: plaintext, aad })
        .map_err(|_| AppError::new("OPERATION_FAILED", "加密失败"))?;
    Ok(Blob { nonce: nonce.to_vec(), ct })
}

fn open(key: &[u8; 32], aad: &[u8], blob: &Blob) -> Result<Vec<u8>, AppError> {
    let cipher = cipher_for(key);
    let nonce = Nonce::from_slice(&blob.nonce);
    cipher
        .decrypt(nonce, Payload { msg: blob.ct.as_slice(), aad })
        .map_err(|_| AppError::conflict("VAULT_DECRYPT_FAILED", "解密失败：密文损坏或密钥不匹配"))
}

/// 主密码 → KEK（内存派生，不落盘）。
fn derive_kek(password: &str, kdf: &Kdf) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let params = Params::new(kdf.m_kib, kdf.t, kdf.p, Some(32))
        .map_err(|_| AppError::conflict("VAULT_CORRUPT", "vault.json KDF 参数非法"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; 32];
    argon
        .hash_password_into(password.as_bytes(), &kdf.salt, &mut out)
        .map_err(|_| AppError::new("OPERATION_FAILED", "密钥派生失败"))?;
    Ok(Zeroizing::new(out))
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; len];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

/// 新建保险库：随机盐 + 随机 DEK，返回（落盘文件, DEK）。
pub fn new_vault_file(password: &str) -> Result<(VaultFile, Zeroizing<[u8; 32]>), AppError> {
    let kdf = Kdf { salt: random_bytes(SALT_LEN), m_kib: DEFAULT_M_KIB, t: DEFAULT_T, p: DEFAULT_P };
    let kek = derive_kek(password, &kdf)?;
    let dek = Zeroizing::new({
        let mut dek = [0u8; DEK_LEN];
        dek.copy_from_slice(&random_bytes(DEK_LEN));
        dek
    });
    let check = seal(&kek, VAULT_AAD, CHECK_PLAINTEXT)?;
    let wrapped = seal(&kek, VAULT_AAD, &dek[..])?;
    Ok((VaultFile { kdf, check, wrapped }, dek))
}

/// 验证主密码并解出 DEK。错密码在 check 块的 GCM 认证处被拦下。
pub fn unwrap_dek(file: &VaultFile, password: &str) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let kek = derive_kek(password, &file.kdf)?;
    let check = open(&kek, VAULT_AAD, &file.check).map_err(|_| AppError::new("VAULT_WRONG_PASSWORD", "主密码不正确"))?;
    if check != CHECK_PLAINTEXT {
        return Err(AppError::new("VAULT_WRONG_PASSWORD", "主密码不正确"));
    }
    let dek = open(&kek, VAULT_AAD, &file.wrapped)
        .map_err(|_| AppError::conflict("VAULT_CORRUPT", "DEK 解包失败，vault.json 可能损坏"))?;
    let mut out = [0u8; DEK_LEN];
    if dek.len() != DEK_LEN { return Err(AppError::conflict("VAULT_CORRUPT", "DEK 长度不符")); }
    out.copy_from_slice(&dek);
    Ok(Zeroizing::new(out))
}

/// 换主密码：验证旧密码 → 取回 DEK → 新盐新 KEK 重包裹。DEK 不变，文档无需重加密。
pub fn rewrap(file: &VaultFile, old_password: &str, new_password: &str) -> Result<VaultFile, AppError> {
    let dek = unwrap_dek(file, old_password)?;
    let kdf = Kdf { salt: random_bytes(SALT_LEN), m_kib: DEFAULT_M_KIB, t: DEFAULT_T, p: DEFAULT_P };
    let kek = derive_kek(new_password, &kdf)?;
    let check = seal(&kek, VAULT_AAD, CHECK_PLAINTEXT)?;
    let wrapped = seal(&kek, VAULT_AAD, &dek[..])?;
    Ok(VaultFile { kdf, check, wrapped })
}

/// 文档正文 → `enc:v1:` 密文行。AAD 绑定文档 id。
pub fn encrypt_body(dek: &[u8; 32], doc_id: &str, plaintext: &str) -> Result<String, AppError> {
    let blob = seal(dek, doc_id.as_bytes(), plaintext.trim().as_bytes())?;
    let mut packed = blob.nonce;
    packed.extend_from_slice(&blob.ct);
    Ok(format!("{}{}", BODY_PREFIX, B64.encode(packed)))
}

/// `enc:v1:` 密文行 → 明文正文。
pub fn decrypt_body(dek: &[u8; 32], doc_id: &str, body: &str) -> Result<String, AppError> {
    let corrupt = || AppError::conflict("VAULT_DECRYPT_FAILED", "密文格式不正确，文档可能已损坏");
    let line = body.trim();
    let rest = line.strip_prefix(BODY_PREFIX).ok_or_else(corrupt)?;
    let packed = B64.decode(rest.trim()).map_err(|_| corrupt())?;
    if packed.len() <= NONCE_LEN { return Err(corrupt()); }
    let blob = Blob { nonce: packed[..NONCE_LEN].to_vec(), ct: packed[NONCE_LEN..].to_vec() };
    let plain = open(dek, doc_id.as_bytes(), &blob).map_err(|_| corrupt())?;
    String::from_utf8(plain).map_err(|_| corrupt())
}

pub fn validate_password(password: &str) -> Result<String, AppError> {
    let password = password.trim();
    if password.chars().count() < 4 {
        return Err(AppError::invalid("主密码至少 4 个字符"));
    }
    if password.chars().count() > 256 {
        return Err(AppError::invalid("主密码过长（最多 256 字符）"));
    }
    Ok(password.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_roundtrip_and_wrong_password() {
        let (file, dek) = new_vault_file("correct horse").unwrap();
        let got = unwrap_dek(&file, "correct horse").unwrap();
        assert_eq!(got.as_slice(), dek.as_slice());
        let err = unwrap_dek(&file, "wrong").unwrap_err();
        assert_eq!(err.code, "VAULT_WRONG_PASSWORD");
    }

    #[test]
    fn rewrap_keeps_same_dek() {
        let (file, dek) = new_vault_file("old-pass").unwrap();
        let next = rewrap(&file, "old-pass", "new-pass").unwrap();
        assert_eq!(unwrap_dek(&next, "new-pass").unwrap().as_slice(), dek.as_slice());
        assert!(rewrap(&next, "old-pass", "x").is_err());
    }

    #[test]
    fn body_roundtrip_binds_doc_id() {
        let (_, dek) = new_vault_file("p").unwrap();
        let line = encrypt_body(&dek, "20260101120000-abcdefg", "# 标题\n\n正文 *强调*。").unwrap();
        assert!(line.starts_with(BODY_PREFIX));
        assert_eq!(decrypt_body(&dek, "20260101120000-abcdefg", &line).unwrap(), "# 标题\n\n正文 *强调*。");
        // 同一密文换成别的文档 id 解不开：AAD 绑定生效
        assert!(decrypt_body(&dek, "20260101120001-otherxy", &line).is_err());
    }

    #[test]
    fn vault_json_roundtrip_and_corrupt_detection() {
        let (file, dek) = new_vault_file("roundtrip").unwrap();
        let dir = std::env::temp_dir().join(format!("bn-vault-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vault.json");
        save(&path, &file).unwrap();
        let loaded = load(&path).unwrap().unwrap();
        assert_eq!(unwrap_dek(&loaded, "roundtrip").unwrap().as_slice(), dek.as_slice());
        std::fs::write(&path, "{broken").unwrap();
        assert!(load(&path).is_err(), "损坏的 vault.json 必须显式报错而不是当作未配置");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
