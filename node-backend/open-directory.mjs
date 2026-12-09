import { spawn as spawnProcess } from "node:child_process";
import { CoreError } from "../core.mjs";

const DIRECTORY_COMMANDS = {
  win32: "cmd.exe",
  darwin: "open",
  linux: "xdg-open",
};
const WINDOWS_DIRECTORY_ENV = "BLOCKNOTES_OPEN_DIRECTORY";
// 路径经环境变量和延迟 Expansion 传入，避免 &、%、! 被 cmd 当作语法解析。
const WINDOWS_DIRECTORY_ARGS = ["/d", "/v:on", "/s", "/c", 'start "" "!BLOCKNOTES_OPEN_DIRECTORY!"'];

export function openDirectory(directory, { platform = process.platform, spawn = spawnProcess } = {}) {
  const command = DIRECTORY_COMMANDS[platform] || DIRECTORY_COMMANDS.linux;
  const windows = platform === "win32";
  const args = windows ? WINDOWS_DIRECTORY_ARGS : [directory];
  const options = {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    ...(windows ? {
      env: { ...process.env, [WINDOWS_DIRECTORY_ENV]: directory },
      windowsVerbatimArguments: true,
    } : {}),
  };
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(new CoreError("OPERATION_FAILED", `无法打开空间所在位置：${error.message}`));
    let child;
    try {
      child = spawn(command, args, options);
    } catch (error) {
      fail(error);
      return;
    }
    child.once("error", fail);
    child.once("spawn", () => {
      child.unref();
      resolve({ command, directory });
    });
  });
}
