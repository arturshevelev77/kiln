import { isValidElement, useState, type ReactNode } from "react";

const EXT: Record<string, string> = {
  javascript: "js", js: "js", typescript: "ts", ts: "ts", tsx: "tsx", jsx: "jsx",
  python: "py", py: "py", rust: "rs", rs: "rs", bash: "sh", sh: "sh", shell: "sh",
  json: "json", html: "html", css: "css", sql: "sql", cpp: "cpp", c: "c", java: "java",
  go: "go", yaml: "yml", yml: "yml", markdown: "md", md: "md", lua: "lua",
  csharp: "cs", cs: "cs", toml: "toml", xml: "xml",
};

export default function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const el = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
  const lang = /language-([\w+-]+)/.exec(el?.props.className ?? "")?.[1] ?? "";
  const code = String(el?.props.children ?? "").replace(/\n$/, "");

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = code;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function download() {
    const ext = EXT[lang.toLowerCase()] ?? "txt";
    const url = URL.createObjectURL(new Blob([code], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `code.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="codeblock-lang">{lang || "код"}</span>
        <div className="codeblock-actions">
          <button type="button" onClick={copy}>
            {copied ? "Скопировано" : "Копировать"}
          </button>
          <button type="button" onClick={download}>
            Скачать
          </button>
        </div>
      </div>
      <pre>{children}</pre>
    </div>
  );
}
