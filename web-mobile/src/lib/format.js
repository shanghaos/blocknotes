// 时间与文本显示工具
const pad = (n) => String(n).padStart(2, "0");

function dayOf(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() };
}

// 「今天 HH:mm」/「昨天 HH:mm」/「MM-DD」/「YYYY-MM-DD」
export function formatWhen(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const day = dayOf(iso);
  const today = { y: now.getFullYear(), m: now.getMonth(), d: now.getDate() };
  if (day.y === today.y && day.m === today.m && day.d === today.d) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  const yesterday = new Date(now.getTime() - 86400000);
  if (day.y === yesterday.getFullYear() && day.m === yesterday.getMonth() && day.d === yesterday.getDate()) {
    return `昨天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (day.y === today.y) return `${pad(day.m + 1)}-${pad(day.d)}`;
  return `${day.y}-${pad(day.m + 1)}-${pad(day.d)}`;
}

// 今日日期 YYYY-MM-DD（本地时区，与内核 daily_note 的 today_local 同口径）
export function todayLocal() {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
