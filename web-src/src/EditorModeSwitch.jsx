import { FileCode2 } from "lucide-react";

export function EditorModeSwitch({ mode, onChange, t }) {
  const active = mode === "markdown";
  const label = active ? t("切换为块编辑") : t("Markdown 编辑");
  return (
    <button
      id="btn-editor-mode"
      type="button"
      className={`tb-btn editor-mode-toggle${active ? " active" : ""}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={() => onChange(active ? "rich" : "markdown")}
    >
      <FileCode2 size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
