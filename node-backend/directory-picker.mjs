import { spawn as spawnProcess } from "node:child_process";
import { CoreError } from "../core.mjs";

const WINDOWS_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description = 'Choose a folder for the new space'
$dialog.ShowNewFolderButton = $true
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Write($dialog.SelectedPath)
}
`;

const PICKERS = {
  win32: [{
    command: "powershell.exe",
    args: ["-NoProfile", "-STA", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64")],
  }],
  darwin: [{
    command: "osascript",
    args: ["-e", 'set chosenFolder to choose folder with prompt "Choose a folder for the new space"', "-e", "POSIX path of chosenFolder"],
  }],
  linux: [
    { command: "zenity", args: ["--file-selection", "--directory", "--title", "Choose a folder for the new space"] },
    { command: "kdialog", args: ["--getexistingdirectory", "."] },
  ],
};

function runPicker(picker, spawn) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(picker.command, picker.args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function cancelled(platform, result) {
  if (platform === "win32") return result.code === 0 && !result.stdout.trim();
  if (platform === "darwin") return result.code === 1 && /user cancel/i.test(result.stderr);
  return result.code === 1 && !result.stderr.trim();
}

export async function chooseDirectory({ platform = process.platform, spawn = spawnProcess } = {}) {
  const pickers = PICKERS[platform];
  if (!pickers?.length) throw new CoreError("PICKER_UNAVAILABLE", "当前系统不支持目录选择器，请手动输入路径");
  let lastError = null;
  let started = false;
  for (const picker of pickers) {
    let result;
    try {
      started = true;
      result = await runPicker(picker, spawn);
    } catch (error) {
      if (error?.code === "ENOENT") {
        lastError = error;
        continue;
      }
      throw new CoreError("PICKER_FAILED", `目录选择器启动失败：${error.message}`);
    }
    if (cancelled(platform, result)) return null;
    if (result.code === 0) {
      const selected = result.stdout.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
      return selected || null;
    }
    lastError = new Error(result.stderr.trim() || `目录选择器退出码 ${result.code}`);
  }
  if (!started) throw new CoreError("PICKER_UNAVAILABLE", "未找到可用的目录选择器，请手动输入路径", { cause: lastError?.message });
  throw new CoreError("PICKER_FAILED", `目录选择器执行失败：${lastError?.message || "未知错误"}`, { cause: lastError?.message });
}
