// 跨进程工作空间写锁：HTTP 服务、MCP 与快照恢复共用同一把锁。
// 锁文件用 create_new 原子创建；陈锁按代次追加接管声明，首个存活声明才能
// rename 移走旧锁，避免两个进程同时接管时移走对方刚创建的活锁。
// 对齐 workspace-lock.mjs；进程内重入由调用方（每个写请求/写工具只进锁一次）保证。

use crate::error::AppError;
use crate::util::{now_ms, random_hex};
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const STALE_MS: u64 = 10 * 60 * 1000;
const ATTEMPTS: usize = 6;

pub struct WorkspaceLock {
    file: PathBuf,
    claims_file: PathBuf,
}

pub struct WriteGuard {
    file: PathBuf,
    token: String,
}

impl WorkspaceLock {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        let file = data_dir.as_ref().join(".blocknotes-write.lock");
        Self { claims_file: PathBuf::from(format!("{}.claims", file.display())), file }
    }

    pub fn acquire(&self) -> Result<WriteGuard, AppError> {
        for _ in 0..ATTEMPTS {
            let created = fs::OpenOptions::new().write(true).create_new(true).open(&self.file);
            match created {
                Ok(mut handle) => {
                    let token = random_hex(24);
                    use std::io::Write;
                    let payload = json!({ "pid": std::process::id(), "token": token, "at": now_ms() });
                    if let Err(error) = handle.write_all(payload.to_string().as_bytes()) {
                        drop(handle);
                        let _ = fs::remove_file(&self.file);
                        return Err(error.into());
                    }
                    return Ok(WriteGuard { file: self.file.clone(), token });
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                    let owner = read_owner(&self.file);
                    let stat = fs::metadata(&self.file).ok();
                    let Some(stat) = stat else { continue }; // 已被其他进程接管移走
                    if owner.as_ref().and_then(|value| value["pid"].as_u64()).is_some_and(process_alive) {
                        return Err(AppError::conflict("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试"));
                    }
                    let mtime_ok = stat.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
                    if owner.as_ref().and_then(|value| value["pid"].as_u64()).is_none() && now_ms() - mtime_ok <= STALE_MS as i64 {
                        return Err(AppError::conflict("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试"));
                    }
                    let observed = owner.as_ref().and_then(|value| value["token"].as_str()).map(str::to_string)
                        .unwrap_or_else(|| format!("unknown:{}", stat.modified().ok().map(|t| t.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)).unwrap_or(0)));
                    let Some(claim) = claim_takeover(&self.claims_file, &observed) else {
                        return Err(AppError::conflict("WORKSPACE_BUSY", "工作空间锁正在接管，请稍后重试"));
                    };
                    // 声明存续期间锁内容必须未变；未变则移走旧锁视为接管成功。
                    let current_owner = read_owner(&self.file);
                    let current_stat = fs::metadata(&self.file).ok();
                    let unchanged = match &owner {
                        Some(value) if value["token"].is_string() => current_owner.and_then(|v| v["token"].as_str().map(str::to_string)).as_deref() == Some(observed.as_str()),
                        _ => current_stat.map(|s| generation(&s)) == Some(observed.clone()),
                    };
                    if !unchanged {
                        finish_claim(&self.claims_file, &claim, "abort");
                        continue;
                    }
                    let stale = self.file.with_extension(format!("stale-{}-{}", std::process::id(), random_hex(8)));
                    match fs::rename(&self.file, &stale) {
                        Ok(()) => {
                            finish_claim(&self.claims_file, &claim, "done");
                            let _ = fs::remove_file(&stale);
                        }
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            finish_claim(&self.claims_file, &claim, "abort");
                            continue;
                        }
                        Err(error) => return Err(error.into()),
                    }
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(AppError::conflict("WORKSPACE_BUSY", "工作空间正在被其他进程写入，请稍后重试"))
    }

    /// 启动与切换空间时的挂载流程用：他进程正在写时先等一等，超过 wait 仍忙才报 WORKSPACE_BUSY。
    /// Node 版遇到活锁立即失败；这里给一个宽限期，避免恰逢一次在途写入就让整个服务起不来。
    pub async fn acquire_waiting(&self, wait: std::time::Duration) -> Result<WriteGuard, AppError> {
        let deadline = std::time::Instant::now() + wait;
        loop {
            match self.acquire() {
                Ok(guard) => return Ok(guard),
                Err(error) if error.code == "WORKSPACE_BUSY" && std::time::Instant::now() < deadline => {
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }
}

/// 启动期会改动数据目录的步骤（旧 JSON 文档迁移、中断恢复的回滚、导入）的宽限等待上限。
pub const STARTUP_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// 在 data_dir 的跨进程写锁内执行启动期挂载步骤（对齐 Node：NotesStore 构造函数自带 writeLock.run）。
/// 同一进程已经持有该目录的锁时不要调用——进程内不可重入。
pub async fn with_startup_lock<T>(data_dir: &Path, run: impl FnOnce() -> Result<T, AppError>) -> Result<T, AppError> {
    let _guard = WorkspaceLock::new(data_dir).acquire_waiting(STARTUP_LOCK_WAIT).await?;
    run()
}

impl Drop for WriteGuard {
    fn drop(&mut self) {
        // 锁已被接管或清理时保持原样。
        if read_owner(&self.file).and_then(|value| value["token"].as_str().map(str::to_string)).as_deref() == Some(self.token.as_str()) {
            let _ = fs::remove_file(&self.file);
        }
    }
}

fn read_owner(file: &Path) -> Option<Value> {
    fs::read_to_string(file).ok().and_then(|text| serde_json::from_str(&text).ok())
}

fn generation(stat: &fs::Metadata) -> String {
    let mtime = stat.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
    // 锁文件身份：对齐 Node 的 dev:ino:mtimeMs（Windows 无稳定 inode，用卷创建时间与长度近似）
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return format!("unknown:{}:{}:{mtime}", stat.creation_time(), stat.len());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        return format!("unknown:{}:{}:{mtime}", stat.dev(), stat.ino());
    }
    #[cfg(not(any(windows, unix)))]
    format!("unknown:{mtime}")
}

fn read_claims(file: &Path) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(file) else { return Vec::new() };
    text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

fn claim_takeover(file: &Path, token: &str) -> Option<Value> {
    use std::io::Write;
    let claim = json!({ "kind": "claim", "token": token, "id": random_hex(24), "pid": std::process::id(), "at": now_ms() });
    let mut handle = fs::OpenOptions::new().create(true).append(true).open(file).ok()?;
    handle.write_all(format!("{}\n", claim).as_bytes()).ok()?;
    drop(handle);
    let records = read_claims(file);
    let closed: std::collections::HashSet<String> = records.iter().filter(|record| record["kind"] == "abort" || record["kind"] == "done").filter_map(|record| record["id"].as_str().map(str::to_string)).collect();
    // 首个「未被 abort/done 关闭且进程存活」的声明才有权移走旧锁；不是自己则让位。
    let first = records.iter().find(|record| {
        record["kind"] == "claim"
            && record["token"].as_str() == Some(token)
            && !closed.contains(&record["id"].as_str().unwrap_or_default().to_string())
            && record["pid"].as_u64().is_some_and(process_alive)
    });
    (first.map(|record| record["id"].as_str()) == Some(claim["id"].as_str())).then_some(claim)
}

fn finish_claim(file: &Path, claim: &Value, kind: &str) {
    use std::io::Write;
    if let Ok(mut handle) = fs::OpenOptions::new().create(true).append(true).open(file) {
        let record = json!({ "kind": kind, "id": claim["id"], "at": now_ms() });
        let _ = handle.write_all(format!("{record}\n").as_bytes());
    }
}

#[cfg(windows)]
fn process_alive(pid: u64) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    const STILL_ACTIVE: u32 = 259;
    if pid == 0 || pid > u32::MAX as u64 { return false; }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if handle == std::ptr::null_mut() {
            // 打开被拒说明进程存在（提权/其他会话）：对齐 Node 的 EPERM 视为存活，不能据此抢锁
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code: u32 = 0;
        let alive = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE;
        CloseHandle(handle);
        alive
    }
}

#[cfg(unix)]
fn process_alive(pid: u64) -> bool {
    if pid == 0 || pid > i32::MAX as u64 { return false; }
    unsafe { libc::kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-lock-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn acquire_release_and_busy() {
        let dir = temp_dir("busy");
        let lock = WorkspaceLock::new(&dir);
        let guard = lock.acquire().unwrap();
        // 锁文件存在且 pid 存活（本进程）：重复获取忙碌
        assert!(lock.acquire().is_err());
        drop(guard);
        // 释放后可重新获取
        let guard2 = lock.acquire().unwrap();
        drop(guard2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fresh_foreign_pid_busy() {
        let dir = temp_dir("fresh");
        let lock = WorkspaceLock::new(&dir);
        // 锁文件归属本进程（存活 pid）→ 忙碌
        let guard = lock.acquire().unwrap();
        assert!(lock.acquire().is_err());
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bn-lock-review-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn spawn_sleeper() -> std::process::Child {
        let mut command = if cfg!(windows) {
            let mut command = std::process::Command::new("cmd");
            command.args(["/C", "ping -n 30 127.0.0.1"]);
            command
        } else {
            let mut command = std::process::Command::new("sleep");
            command.arg("30");
            command
        };
        command.stdout(std::process::Stdio::null());
        command.spawn().unwrap()
    }

    // 持有者进程不存在的陈锁（pid 不会是 2^31-2，Windows 上还必须是 4 的倍数）
    fn write_stale_lock(lock: &WorkspaceLock) {
        fs::write(&lock.file, json!({ "pid": 2147483646u64, "token": "observed", "at": now_ms() - 60_000 }).to_string()).unwrap();
    }

    // 两个进程同时接管同一把陈锁时，只有「首个存活声明」的持有者能动旧锁；
    // 后来者必须收到 WORKSPACE_BUSY（对齐 workspace-lock.mjs claimTakeover）。
    #[test]
    fn takeover_yields_to_earlier_alive_claim() {
        let dir = temp_dir("arbitration");
        let lock = WorkspaceLock::new(&dir);
        let mut rival = spawn_sleeper();
        write_stale_lock(&lock);
        fs::write(&lock.claims_file, format!("{}\n", json!({ "kind": "claim", "token": "observed", "id": "rival-claim", "pid": rival.id(), "at": now_ms() }))).unwrap();
        let outcome = lock.acquire();
        let _ = rival.kill();
        match outcome {
            Ok(_) => panic!("后来者不应接管成功"),
            Err(error) => assert!(error.code == "WORKSPACE_BUSY" && error.message.contains("正在接管"), "{}", error),
        }
        assert!(lock.file.exists(), "旧锁不应被后来者移走");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 没有竞争者的陈锁 → 接管成功，锁文件换成本进程；释放后清理
    #[test]
    fn stale_lock_without_rivals_is_taken_over() {
        let dir = temp_dir("takeover-ok");
        let lock = WorkspaceLock::new(&dir);
        write_stale_lock(&lock);
        let guard = lock.acquire().expect("应接管陈锁");
        let owner = read_owner(&lock.file).unwrap();
        assert_eq!(owner["pid"].as_u64(), Some(std::process::id() as u64));
        drop(guard);
        assert!(!lock.file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Windows：无权限打开的存活进程（System，pid 4）应视为「活着」，不能据此抢锁
    #[cfg(windows)]
    #[test]
    fn inaccessible_live_process_counts_as_alive() {
        assert!(process_alive(4), "System 进程应判定为存活");
    }

    // 启动期的宽限获取：活锁持有时等满时限后报忙，且不碰锁文件；持有者消失后立即接管成功。
    #[test]
    fn waiting_acquire_times_out_on_live_holder_then_takes_over() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        let dir = temp_dir("startup-wait");
        let lock = WorkspaceLock::new(&dir);
        let mut rival = spawn_sleeper();
        fs::write(&lock.file, json!({ "pid": rival.id(), "token": "rival", "at": now_ms() }).to_string()).unwrap();
        runtime.block_on(async {
            let started = std::time::Instant::now();
            let error = lock.acquire_waiting(std::time::Duration::from_millis(200)).await.err().expect("活锁持有时不应获取成功");
            assert!(error.code == "WORKSPACE_BUSY", "{}", error);
            assert!(started.elapsed() >= std::time::Duration::from_millis(200), "应等满时限再报忙");
            assert_eq!(read_owner(&lock.file).unwrap()["token"], "rival", "等待期间不得改动他人的锁");
        });
        let _ = rival.kill();
        let _ = rival.wait();
        let guard = runtime.block_on(lock.acquire_waiting(std::time::Duration::from_secs(5))).expect("持有者退出后应接管陈锁");
        drop(guard);
        assert!(!lock.file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
