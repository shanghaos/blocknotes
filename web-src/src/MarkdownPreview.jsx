import { useEffect, useRef } from "react";
import { Editor } from "./editor/editor.js";

export function MarkdownPreview({ blocks, docId, onNavigate, className = "" }) {
  const containerRef = useRef(null);
  const editorRef = useRef(null);
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  useEffect(() => {
    const editor = new Editor({
      container: containerRef.current,
      editable: false,
      onNavigate: (target) => onNavigateRef.current?.(target),
    });
    editorRef.current = editor;
    return () => {
      editor.destroy();
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    editorRef.current?.setPreviewBlocks(blocks, docId);
  }, [blocks, docId]);

  return <div ref={containerRef} className={`markdown-preview ${className}`.trim()} />;
}
