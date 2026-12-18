import { t as uiText } from "../locale";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { fetchWorkspace, type WorkspaceFile } from "../api";

interface TreeNode {
  name: string;
  path: string;
  dir: boolean;
  file?: WorkspaceFile;
  children: TreeNode[];
}

function buildTree(files: WorkspaceFile[]): TreeNode {
  const root: TreeNode = { name: "", path: "", dir: true, children: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      const isLeaf = i === parts.length - 1;
      let child = node.children.find((c) => c.name === parts[i]);
      if (!child) {
        child = { name: parts[i], path: acc, dir: !isLeaf, children: [], file: isLeaf ? f : undefined };
        node.children.push(child);
      }
      node = child;
    }
  }
  const sortRec = (n: TreeNode) => {
    n.children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    n.children.forEach(sortRec);
  };
  sortRec(root);
  return root;
}

function allDirs(n: TreeNode, acc: string[] = []): string[] {
  if (n.dir && n.path) acc.push(n.path);
  n.children.forEach((c) => allDirs(c, acc));
  return acc;
}

export function WorkspacePanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = () =>
    fetchWorkspace().then((fs) => {
      setFiles(fs);
      setExpanded((prev) => (prev.size ? prev : new Set(allDirs(buildTree(fs)))));
    });

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const tree = useMemo(() => buildTree(files), [files]);
  const current = useMemo(() => files.find((f) => f.path === selected), [files, selected]);

  const toggle = (p: string) =>
    setExpanded((prev) => {
      const n = new Set(prev);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });

  const renderNode = (node: TreeNode, depth: number): ReactNode => {
    const pad = { paddingLeft: `${6 + depth * 13}px` };
    if (node.dir) {
      const open = expanded.has(node.path);
      return (
        <div key={node.path}>
          <button className="wp-node wp-dir" style={pad} onClick={() => toggle(node.path)}>
            <span className="wp-caret">{open ? "▾" : "▸"}</span>📁 {node.name}
          </button>
          {open ? node.children.map((c) => renderNode(c, depth + 1)) : null}
        </div>
      );
    }
    const icon = node.file?.kind === "image" ? "🖼" : node.file?.kind === "video" ? "🎞" : node.file?.kind === "audio" ? "🎵" : "📄";
    return (
      <button
        key={node.path}
        className={"wp-node wp-file" + (node.path === selected ? " active" : "")}
        style={pad}
        onClick={() => setSelected(node.path)}
        title={node.path}
      >
        {icon} {node.name}
      </button>
    );
  };

  const preview = current ? (
    current.kind === "image" ? (
      <img className="wp-media" src={current.url} alt={current.path} />
    ) : current.kind === "video" ? (
      <video className="wp-media" src={current.url} controls />
    ) : current.kind === "audio" ? (
      <audio src={current.url} controls />
    ) : current.ext === ".md" ? (
      <div className="markdown skill-body">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{current.content ?? ""}</ReactMarkdown>
      </div>
    ) : (
      <pre className="pi-code">{current.content ?? uiText("（无法预览）")}</pre>
    )
  ) : null;

  return (
    <>
      <aside className="wp-panel">
        <div className="wp-head">
          <span>Workspace</span>
          <button className="ws-btn" onClick={load}>{uiText("刷新")}</button>
        </div>
        <nav className="wp-tree">
          {files.length ? (
            tree.children.map((c) => renderNode(c, 0))
          ) : (
            <div className="wp-empty">{uiText("暂无文件，点「刷新」重试")}</div>
          )}
        </nav>
      </aside>

      {current ? (
        <div className="wp-overlay" onClick={() => setSelected(undefined)}>
          <div className="wp-overlay-card" onClick={(e) => e.stopPropagation()}>
            <div className="wp-overlay-head">
              <span className="wp-overlay-path">{current.path}</span>
              <button className="ws-btn" onClick={() => setSelected(undefined)}>{uiText("关闭")}</button>
            </div>
            <div className="wp-overlay-body">{preview}</div>
          </div>
        </div>
      ) : null}
    </>
  );
}
