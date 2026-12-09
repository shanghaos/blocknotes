//! 伴生服务本机信任账本（2026-12-08 信任模型 §3.4）：分发（bazaar.rs）与执行（services.rs）
//! 解耦后，执行侧的唯一闸门——目录内容指纹必须命中本机授权才允许 spawn。
//!
//! 信任仅属当前设备：账本存放在根数据目录的 `.blocknotes-service-trust.json`，点前缀
//! 天然被 sync::excluded、快照清单与空间迁移排除，不跨设备传播。他机同步落盘的伴生
//! 服务一律冻结在 awaiting_trust，等用户在本机显式批准。
//!
//! 指纹绑定整目录内容（排除来源标记与点前缀文件，保证 bundled 源目录与安装目录可比）：
//! 任意文件变动 1 字节即失效，服务立刻冻结，防同步篡改与静默升级。

use crate::error::AppError;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// 账本文件名：根数据目录下（与内核发现文件 `.blocknotes-kernel.json` 同根）。
pub const TRUST_FILE: &str = ".blocknotes-service-trust.json";

/// 一次授信记录：绑定 (space_id, plugin_name) 与授权时的目录内容指纹。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustGrant {
    pub space_id: String,
    pub plugin_name: String,
    pub fingerprint: String,
    pub spec_summary: String,
    pub plugin_version: String,
    /// catalog（T1 集市高危确认后当场写入）| manual（管理页审批端点）
    pub source: String,
    pub approved_at: String,
}

impl TrustGrant {
    fn to_json(&self) -> Value {
        json!({
            "spaceId": self.space_id, "pluginName": self.plugin_name,
            "fingerprint": self.fingerprint, "specSummary": self.spec_summary,
            "pluginVersion": self.plugin_version, "source": self.source,
            "approvedAt": self.approved_at,
        })
    }

    fn from_json(value: &Value) -> Option<TrustGrant> {
        let text = |key: &str| value.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string();
        let grant = TrustGrant {
            space_id: text("spaceId"),
            plugin_name: text("pluginName"),
            fingerprint: text("fingerprint"),
            spec_summary: text("specSummary"),
            plugin_version: text("pluginVersion"),
            source: text("source"),
            approved_at: text("approvedAt"),
        };
        (grant.space_id.len() + grant.plugin_name.len() > 0 && grant.fingerprint.starts_with("sha256:")).then_some(grant)
    }
}

/// 信任判定结果：reconcile 拉起前的唯一凭据。
#[derive(Debug, Clone)]
pub enum TrustState {
    /// T0 内置：磁盘指纹与随包源目录一致，免账本直接放行。
    BundledVerified,
    /// 本机账本命中且指纹与当前磁盘一致。
    Trusted,
    /// 冻结待审：不 spawn、不反代（503 SERVICE_UNTRUSTED）、不进 MCP 聚合。
    AwaitingTrust {
        /// first_run（无记录）| content_changed（有旧记录但指纹已变）| bundled_modified（内置但与随包不一致）
        reason: &'static str,
        fingerprint: String,
        previous_grant: Option<TrustGrant>,
    },
}

fn ledger_key(space_id: &str, plugin_name: &str) -> String { format!("{space_id}::{plugin_name}") }

/// 目录内容指纹（§3.4 算法）：
/// 1. 递归遍历，遇符号链接（文件或目录）直接报错拒启；
/// 2. 排除根目录的来源标记（blocknotes-market.json）与任意层级的点前缀隐藏文件/目录；
/// 3. 相对路径规范为 `/` 分隔后按字典序排序；
/// 4. 单个 Sha256 逐文件吞入 `rel_path + \0 + len_le64 + bytes + \n`。
/// 排除规则保证 plugin/bundled-plugins/<名> 与安装后的 siyuan-plugins/<名> 指纹完全一致。
pub fn compute_plugin_fingerprint(dir: &Path) -> Result<String, AppError> {
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    collect_regular_files(dir, dir, &mut files)?;
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut hasher = Sha256::new();
    for (relative, path) in &files {
        let data = std::fs::read(path).map_err(|error| AppError::new("SERVICE_TRUST", format!("读取插件文件失败 {}：{error}", path.display())))?;
        hasher.update(relative.as_bytes());
        hasher.update(b"\0");
        hasher.update(&(data.len() as u64).to_le_bytes());
        hasher.update(&data);
        hasher.update(b"\n");
    }
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

fn collect_regular_files(root: &Path, dir: &Path, files: &mut Vec<(String, PathBuf)>) -> Result<(), AppError> {
    let entries = std::fs::read_dir(dir).map_err(|error| AppError::new("SERVICE_TRUST", format!("读取插件目录失败 {}：{error}", dir.display())))?;
    for entry in entries {
        let entry = entry.map_err(|error| AppError::new("SERVICE_TRUST", format!("读取插件目录项失败：{error}")))?;
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path).map_err(|error| AppError::new("SERVICE_TRUST", format!("读取插件文件元数据失败 {}：{error}", path.display())))?;
        if meta.file_type().is_symlink() {
            return Err(AppError::new("SERVICE_TRUST", format!("插件目录含符号链接，已拒绝计算指纹：{}", path.display())));
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() {
            if name.starts_with('.') { continue; }
            collect_regular_files(root, &path, files)?;
        } else if meta.is_file() {
            if name.starts_with('.') { continue; }
            if dir == root && name == crate::bazaar::MARKER_FILE { continue; }
            let relative = path.strip_prefix(root)
                .map_err(|_| AppError::new("SERVICE_TRUST", format!("插件文件越出根目录：{}", path.display())))?
                .to_string_lossy()
                .replace('\\', "/");
            files.push((relative, path));
        }
    }
    Ok(())
}

/// 本机信任账本：内存缓存 + 原子落盘。文件损坏/缺失按空账本起步（宁可冻结服务，不静默放行）。
pub struct TrustStore {
    path: PathBuf,
    grants: Mutex<HashMap<String, TrustGrant>>,
}

impl TrustStore {
    pub fn new(root_data_dir: &Path) -> Self {
        let path = root_data_dir.join(TRUST_FILE);
        let grants = Self::load(&path);
        Self { path, grants: Mutex::new(grants) }
    }

    fn load(path: &Path) -> HashMap<String, TrustGrant> {
        let Some(value) = crate::util::read_json(path) else { return HashMap::new() };
        let mut map = HashMap::new();
        if let Some(grants) = value.get("grants").and_then(Value::as_object) {
            for (key, grant) in grants {
                if let Some(grant) = TrustGrant::from_json(grant).filter(|grant| ledger_key(&grant.space_id, &grant.plugin_name) == *key) {
                    map.insert(key.clone(), grant);
                }
            }
        }
        map
    }

    fn persist(&self, grants: &HashMap<String, TrustGrant>) -> Result<(), AppError> {
        // BTreeMap 让落盘内容稳定有序，便于人工核对与测试断言
        let ordered: BTreeMap<&String, &TrustGrant> = grants.iter().collect();
        let mut object = Map::new();
        for (key, grant) in &ordered { object.insert((*key).clone(), grant.to_json()); }
        let value = json!({ "version": 1, "grants": object });
        crate::util::atomic_write(&self.path, serde_json::to_vec_pretty(&value)?)
    }

    /// 拉起前的信任判定。`bundled_source` 给出内置随包源目录（T0 校验），None 表示非内置。
    /// 判定顺序：随包指纹一致 → BundledVerified；本机账本指纹一致 → Trusted；否则冻结待审。
    pub fn check(&self, space_id: &str, plugin_name: &str, plugin_dir: &Path, bundled_source: Option<&Path>) -> Result<TrustState, AppError> {
        let current = compute_plugin_fingerprint(plugin_dir)?;
        if let Some(source) = bundled_source {
            if let Ok(bundled) = compute_plugin_fingerprint(source) {
                if bundled == current { return Ok(TrustState::BundledVerified); }
            }
        }
        let previous = self.grants.lock().unwrap().get(&ledger_key(space_id, plugin_name)).cloned();
        let reason = if bundled_source.is_some() { "bundled_modified" } else { "first_run" };
        Ok(match previous {
            Some(grant) if grant.fingerprint == current => TrustState::Trusted,
            Some(grant) => TrustState::AwaitingTrust { reason: if bundled_source.is_some() { reason } else { "content_changed" }, fingerprint: current, previous_grant: Some(grant) },
            None => TrustState::AwaitingTrust { reason, fingerprint: current, previous_grant: None },
        })
    }

    /// 写入/刷新一条授权（以 (space_id, plugin_name) 为键，指纹换成最新内容）。
    pub fn grant(&self, space_id: &str, plugin_name: &str, fingerprint: &str, spec_summary: &str, plugin_version: &str, source: &str) -> Result<TrustGrant, AppError> {
        let grant = TrustGrant {
            space_id: space_id.to_string(),
            plugin_name: plugin_name.to_string(),
            fingerprint: fingerprint.to_string(),
            spec_summary: spec_summary.to_string(),
            plugin_version: plugin_version.to_string(),
            source: source.to_string(),
            approved_at: crate::util::now_iso(),
        };
        let mut grants = self.grants.lock().unwrap();
        grants.insert(ledger_key(space_id, plugin_name), grant.clone());
        self.persist(&grants)?;
        Ok(grant)
    }

    /// 撤销一条授权（插件卸载或用户主动撤销）；账本无记录时静默成功。
    pub fn revoke(&self, space_id: &str, plugin_name: &str) -> Result<bool, AppError> {
        let mut grants = self.grants.lock().unwrap();
        let removed = grants.remove(&ledger_key(space_id, plugin_name)).is_some();
        if removed { self.persist(&grants)?; }
        Ok(removed)
    }

    /// 删除空间时清掉该空间全部授权。
    pub fn revoke_space(&self, space_id: &str) -> Result<usize, AppError> {
        let prefix = format!("{space_id}::");
        let mut grants = self.grants.lock().unwrap();
        let before = grants.len();
        grants.retain(|key, _| !key.starts_with(&prefix));
        let removed = before - grants.len();
        if removed > 0 { self.persist(&grants)?; }
        Ok(removed)
    }

    pub fn list_for_space(&self, space_id: &str) -> Vec<TrustGrant> {
        self.grants.lock().unwrap().values().filter(|grant| grant.space_id == space_id).cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-trust-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fingerprint_is_deterministic_and_content_bound() {
        let dir = temp_dir("fingerprint");
        std::fs::create_dir_all(dir.join("service")).unwrap();
        std::fs::write(dir.join("plugin.json"), br#"{ "name": "demo" }"#).unwrap();
        std::fs::write(dir.join("service/index.mjs"), b"export const x = 1;\n").unwrap();
        let base = compute_plugin_fingerprint(&dir).unwrap();
        assert!(base.starts_with("sha256:"));

        // 遍历顺序无关：同样的内容换个创建顺序指纹不变
        let other = temp_dir("fingerprint-order");
        std::fs::create_dir_all(other.join("service")).unwrap();
        std::fs::write(other.join("service/index.mjs"), b"export const x = 1;\n").unwrap();
        std::fs::write(other.join("plugin.json"), br#"{ "name": "demo" }"#).unwrap();
        assert_eq!(compute_plugin_fingerprint(&other).unwrap(), base);

        // 任意文件变动 1 字节即失效
        std::fs::write(dir.join("service/index.mjs"), b"export const x = 2;\n").unwrap();
        assert_ne!(compute_plugin_fingerprint(&dir).unwrap(), base);

        // 排除：来源标记、点前缀文件与目录都不参与指纹
        std::fs::write(dir.join("service/index.mjs"), b"export const x = 1;\n").unwrap();
        std::fs::write(dir.join(crate::bazaar::MARKER_FILE), br#"{"source":"catalog"}"#).unwrap();
        std::fs::write(dir.join(".DS_Store"), b"junk").unwrap();
        std::fs::create_dir_all(dir.join(".tmp-dir")).unwrap();
        std::fs::write(dir.join(".tmp-dir/junk.bin"), b"junk").unwrap();
        assert_eq!(compute_plugin_fingerprint(&dir).unwrap(), base, "标记与隐藏文件不参与指纹");

        // 空目录与非空目录指纹不同
        let empty = temp_dir("fingerprint-empty");
        assert_ne!(compute_plugin_fingerprint(&empty).unwrap(), base);

        for path in [dir, other, empty] { let _ = std::fs::remove_dir_all(path); }
    }

    #[cfg(unix)]
    #[test]
    fn fingerprint_rejects_symlinks() {
        // Windows 无符号链接权限时该用例不可达：链接拒启由 unix 用例覆盖
        let dir = temp_dir("symlink");
        std::fs::write(dir.join("plugin.json"), b"{}").unwrap();
        std::os::unix::fs::symlink("/etc/hostname", dir.join("link.mjs")).unwrap();
        let error = compute_plugin_fingerprint(&dir).unwrap_err();
        assert_eq!(error.code, "SERVICE_TRUST");
        assert!(error.message.contains("符号链接"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ledger_grants_revoke_and_persist_with_space_isolation() {
        let root = temp_dir("ledger");
        let store = TrustStore::new(&root);

        // 无记录 → first_run；授予后 → Trusted
        let plugin = root.join("plugin-dir");
        std::fs::create_dir_all(&plugin).unwrap();
        std::fs::write(plugin.join("index.mjs"), b"v1").unwrap();
        let fingerprint = compute_plugin_fingerprint(&plugin).unwrap();
        assert!(matches!(store.check("s1", "demo", &plugin, None).unwrap(), TrustState::AwaitingTrust { reason: "first_run", .. }));
        store.grant("s1", "demo", &fingerprint, "node index.mjs", "0.1.0", "manual").unwrap();
        assert!(matches!(store.check("s1", "demo", &plugin, None).unwrap(), TrustState::Trusted));

        // 内容变了 → content_changed，且带上旧授权
        std::fs::write(plugin.join("index.mjs"), b"v2").unwrap();
        match store.check("s1", "demo", &plugin, None).unwrap() {
            TrustState::AwaitingTrust { reason: "content_changed", previous_grant: Some(_), .. } => {}
            other => panic!("应为 content_changed：{other:?}"),
        }

        // 空间隔离：s2 看不到 s1 的授权
        std::fs::write(plugin.join("index.mjs"), b"v1").unwrap();
        assert!(matches!(store.check("s2", "demo", &plugin, None).unwrap(), TrustState::AwaitingTrust { reason: "first_run", .. }));
        assert_eq!(store.list_for_space("s1").len(), 1);
        assert_eq!(store.list_for_space("s2").len(), 0);

        // 落盘与重开：账本随文件恢复
        let persisted = std::fs::read_to_string(root.join(TRUST_FILE)).unwrap();
        assert!(persisted.contains("s1::demo"));
        let reopened = TrustStore::new(&root);
        assert!(matches!(reopened.check("s1", "demo", &plugin, None).unwrap(), TrustState::Trusted));

        // bundled 比对：随包指纹一致直接放行（免账本，优先于账本命中）；不一致且无
        // 本机授权时冻结为 bundled_modified；不一致但账本命中以已授信为准 → Trusted
        let bundled = root.join("bundled-src");
        std::fs::create_dir_all(&bundled).unwrap();
        std::fs::write(bundled.join("index.mjs"), b"v1").unwrap();
        assert!(matches!(reopened.check("s1", "demo", &plugin, Some(&bundled)).unwrap(), TrustState::BundledVerified));
        std::fs::write(bundled.join("index.mjs"), b"bundled-v2").unwrap();
        assert!(matches!(reopened.check("s2", "demo", &plugin, Some(&bundled)).unwrap(), TrustState::AwaitingTrust { reason: "bundled_modified", .. }));
        assert!(matches!(reopened.check("s1", "demo", &plugin, Some(&bundled)).unwrap(), TrustState::Trusted), "bundled 不一致但账本命中 → Trusted");

        // 撤销与整空间清理
        assert!(reopened.revoke("s1", "demo").unwrap());
        assert!(!reopened.revoke("s1", "demo").unwrap(), "重复撤销静默成功");
        reopened.grant("s1", "a", "sha256:00", "", "", "manual").unwrap();
        reopened.grant("s2", "a", "sha256:00", "", "", "manual").unwrap();
        assert_eq!(reopened.revoke_space("s1").unwrap(), 1);
        assert_eq!(reopened.list_for_space("s1").len(), 0);
        assert_eq!(reopened.list_for_space("s2").len(), 1);

        // 损坏文件按空账本起步
        std::fs::write(root.join(TRUST_FILE), b"not json").unwrap();
        let corrupt = TrustStore::new(&root);
        assert!(matches!(corrupt.check("s2", "a", &plugin, None).unwrap(), TrustState::AwaitingTrust { reason: "first_run", .. }));

        let _ = std::fs::remove_dir_all(root);
    }
}
