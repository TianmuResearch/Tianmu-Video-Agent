import { t as uiText } from "../locale";
/**
 * 工具和技能 Hub（左边栏入口打开）：当前租户自助装/卸**技能**与**工具**。
 * 这是「租户库存」——装了才可能被智能体用上；具体哪个智能体用其中哪些，在智能体配置里选。
 *
 * 技能页：已安装（可卸载）/ 未安装（可安装）/ 自建（distill 沉淀的 custom-*，只读不可卸）。
 *   安装 = 服务端在本租户技能目录建一个指向中心库的软链接；装完在线会话即时热重载。
 *   预览按需拉该技能目录下的**全部**文件（SKILL.md + 参考资料/子目录），不是只看 SKILL.md。
 * 工具页：按用途分组逐个装/卸；read 是内置常驻（技能加载依赖它），锁定不可卸。
 */
import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  adminSetSkillTags,
  fetchSkillFiles,
  fetchSkillHub,
  fetchTools,
  setSkillInstalled,
  setSkillTags,
  setToolInstalled,
  withBase,
  type HubSkill,
  type InstalledSkill,
  type SkillFile,
  type SkillTags,
  type ToolInfo,
} from "../api";
import { DIMS } from "../skillTaxonomy";

const emptyTags = (): SkillTags => ({ category: [], genre: [], angle: [], av: [] });

/**
 * custom 技能的三维标签展示 + 就地编辑。
 * 权限：自建技能（kind=custom）租户自己可改；系统/hub 技能（kind=linked）仅管理员可改，
 * 普通用户只读展示。保存后由 onRefresh 从服务端重取列表。
 */
function SkillTagEditor({
  skill,
  isAdmin,
  onRefresh,
}: {
  skill: InstalledSkill;
  isAdmin: boolean;
  onRefresh: (list: InstalledSkill[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<SkillTags>(
    skill.tags ?? emptyTags(),
  );
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // 自建=租户可改；hub 技能=仅管理员
  const editable = skill.kind === "custom" || (skill.kind === "linked" && isAdmin);

  // 切换技能时重置草稿
  useEffect(() => {
    setDraft(skill.tags ?? emptyTags());
    setEditing(false);
    setErr("");
  }, [skill.name, skill.tags]);

  const add = (k: keyof SkillTags, v: string) => {
    const val = v.trim();
    if (!val) return;
    setDraft((d) => (d[k].includes(val) ? d : { ...d, [k]: [...d[k], val] }));
    setInputs((s) => ({ ...s, [k]: "" }));
  };
  const del = (k: keyof SkillTags, v: string) => setDraft((d) => ({ ...d, [k]: d[k].filter((x) => x !== v) }));

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      if (skill.kind === "custom") {
        onRefresh(await setSkillTags(skill.name, draft)); // 租户路由，返回最新列表
      } else {
        await adminSetSkillTags(skill.name, draft); // admin 路由，void → 重取
        onRefresh((await fetchSkillHub()).installed);
      }
      setEditing(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cur = skill.tags ?? emptyTags();
  const hasAny = DIMS.some((f) => cur[f.key].length);

  if (!editing) {
    return (
      <div className="sh-tagbar">
        {hasAny ? (
          DIMS.map((f) =>
            cur[f.key].length ? (
              <span key={f.key} className="sh-tagline">
                <span className="sh-tagline-label">{uiText(f.label)}</span>
                {cur[f.key].map((v) => (
                  <span key={uiText(v)} className={`sh-tagchip sh-tagchip-${f.key}`}>
                    {uiText(v)}
                  </span>
                ))}
              </span>
            ) : null,
          )
        ) : (
          <span className="sh-tag-empty">{uiText("未打标签")}</span>
        )}
        {editable ? (
          <button className="sh-tag-edit" onClick={() => setEditing(true)}>{uiText("编辑标签")}</button>
        ) : (
          <span className="sh-tag-locked">{uiText("系统技能标签由管理员维护")}</span>
        )}
      </div>
    );
  }

  return (
    <div className="sh-tagedit">
      {DIMS.map((f) => (
        <div key={f.key} className="sh-tagedit-row">
          <span className="sh-tagline-label">{uiText(f.label)}</span>
          <div className="sh-tagedit-chips">
            {draft[f.key].map((v) => (
              <span key={uiText(v)} className={`sh-tagchip sh-tagchip-${f.key}`}>
                {uiText(v)}
                <button className="sh-tagchip-x" onClick={() => del(f.key, v)}>
                  ×
                </button>
              </span>
            ))}
            <input
              className="sh-tag-input"
              placeholder={uiText("加标签，回车")}
              value={inputs[f.key] ?? ""}
              onChange={(e) => setInputs((s) => ({ ...s, [f.key]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  add(f.key, inputs[f.key] ?? "");
                }
              }}
            />
          </div>
        </div>
      ))}
      {err ? <div className="sh-err">{err}</div> : null}
      <div className="sh-tagedit-foot">
        <button className="ws-btn" onClick={() => setEditing(false)}>{uiText("取消")}</button>
        <button className="sh-btn on" disabled={busy} onClick={save}>
          {busy ? uiText("保存中…") : uiText("保存标签")}
        </button>
      </div>
    </div>
  );
}

interface Row {
  name: string;
  description: string;
  state: "installed" | "available" | "custom" | "broken";
}

/**
 * 渲染 markdown 前剥掉 YAML frontmatter。
 * 不剥的话 `---\nname: x\n---` 会被 markdown 当成 setext 标题，在预览顶部糊出一大坨粗体；
 * name/description 左侧列表已经展示，这里没必要重复。
 */
function stripFrontmatter(s: string): string {
  return s.startsWith("---") ? s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trimStart() : s;
}

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

/** 工具页：按分组逐个装/卸 */
function ToolsTab() {
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchTools()
      .then(setTools)
      .finally(() => setLoading(false));
  }, []);

  const groups = useMemo(() => {
    const m = new Map<string, ToolInfo[]>();
    for (const t of tools) (m.get(t.group) ?? m.set(t.group, []).get(t.group)!).push(t);
    return [...m.entries()];
  }, [tools]);

  const toggle = async (t: ToolInfo) => {
    setBusy(t.name);
    setErr("");
    try {
      setTools(await setToolInstalled(t.name, !t.installed));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <>
      {err ? <div className="sh-err">{err}</div> : null}
      <div className="sh-tools">
        {loading ? <div className="wp-empty">{uiText("加载中…")}</div> : null}
        {groups.map(([g, list]) => (
          <section key={uiText(g)} className="sh-group">
            <div className="sh-group-head">
              <span className="sh-group-title">
                {uiText(g)} <span className="sh-count">{list.filter((t) => t.installed).length}/{list.length}</span>
              </span>
            </div>
            {list.map((t) => (
              <div key={t.name} className="sh-item">
                <div className="sh-item-main">
                  <div className="sh-name">
                    {uiText(t.label)} <span className="sh-tool-id">{t.name}</span>
                  </div>
                  <div className="sh-desc">{t.description || uiText("（无描述）")}</div>
                </div>
                {t.builtin ? (
                  <span className="sh-tag">{uiText("内置常驻")}</span>
                ) : (
                  <button
                    className={`sh-btn${t.installed ? " on" : ""}`}
                    disabled={busy === t.name}
                    onClick={() => toggle(t)}
                  >
                    {busy === t.name ? "…" : t.installed ? uiText("卸载") : uiText("安装")}
                  </button>
                )}
              </div>
            ))}
          </section>
        ))}
      </div>
    </>
  );
}

/** 技能页 */
function SkillsTab({ isAdmin }: { isAdmin: boolean }) {
  const [hub, setHub] = useState<HubSkill[]>([]);
  const [installed, setInstalled] = useState<InstalledSkill[]>([]);
  const [sel, setSel] = useState<Row | null>(null);
  const [files, setFiles] = useState<SkillFile[]>([]);
  const [filePath, setFilePath] = useState<string>("");
  const [filesLoading, setFilesLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchSkillHub()
      .then((r) => {
        setHub(r.hub);
        setInstalled(r.installed);
      })
      .finally(() => setLoading(false));
  }, []);

  // 选中技能 → 拉它目录下的全部文件，默认展示 SKILL.md（后端已置顶）
  useEffect(() => {
    if (!sel) return;
    setFilesLoading(true);
    setFiles([]);
    fetchSkillFiles(sel.name)
      .then((fs) => {
        setFiles(fs);
        setFilePath(fs[0]?.path ?? "");
      })
      .finally(() => setFilesLoading(false));
  }, [sel]);

  const rows = useMemo<Row[]>(() => {
    const byName = new Map(installed.map((s) => [s.name, s]));
    const fromHub: Row[] = hub.map((h) => {
      const cur = byName.get(h.name);
      return {
        name: h.name,
        description: h.description,
        state: !cur ? "available" : cur.kind === "broken" ? "broken" : cur.kind === "custom" ? "custom" : "installed",
      };
    });
    // 只在租户侧存在的（distill 沉淀的自建技能）
    const custom: Row[] = installed
      .filter((s) => !hub.some((h) => h.name === s.name))
      .map((s) => ({
        name: s.name,
        description: s.description ?? "",
        state: s.kind === "broken" ? "broken" : "custom",
      }));
    return [...fromHub, ...custom];
  }, [hub, installed]);

  const groups: { key: Row["state"]; title: string; hint: string }[] = [
    { key: "installed", title: uiText("已安装"), hint: uiText("智能体当前可用；卸载后立即从技能列表移除") },
    { key: "available", title: uiText("未安装"), hint: uiText("安装后当前会话即时生效") },
    { key: "custom", title: uiText("自建技能"), hint: uiText("本账号沉淀的技能，只属于你，不可从技能库卸载") },
    { key: "broken", title: uiText("失效"), hint: uiText("软链接指向的技能已从库里移除") },
  ];

  const toggle = async (row: Row, install: boolean) => {
    setBusy(row.name);
    setErr("");
    try {
      setInstalled(await setSkillInstalled(row.name, install));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const current = files.find((f) => f.path === filePath);
  const selInstalled = sel ? installed.find((s) => s.name === sel.name) : undefined;

  return (
    <>
      {err ? <div className="sh-err">{err}</div> : null}
      <div className="sh-body">
          <div className="sh-list">
            {loading ? <div className="wp-empty">{uiText("加载中…")}</div> : null}
            {groups.map((g) => {
              const items = rows.filter((r) => r.state === g.key);
              if (!items.length) return null;
              return (
                <section key={g.key} className="sh-group">
                  <div className="sh-group-head">
                    <span className="sh-group-title">
                      {g.title} <span className="sh-count">{items.length}</span>
                    </span>
                    <span className="sh-group-hint">{g.hint}</span>
                  </div>
                  {items.map((r) => (
                    <div
                      key={r.name}
                      className={`sh-item${sel?.name === r.name ? " on" : ""}`}
                      onClick={() => setSel(r)}
                    >
                      <div className="sh-item-main">
                        <div className="sh-name">{r.name}</div>
                        <div className="sh-desc">{r.description || uiText("（无描述）")}</div>
                      </div>
                      {r.state === "custom" ? (
                        <span className="sh-tag">{uiText("自建")}</span>
                      ) : (
                        <button
                          className={`sh-btn${r.state === "installed" ? " on" : ""}`}
                          disabled={busy === r.name}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle(r, r.state !== "installed");
                          }}
                        >
                          {busy === r.name ? "…" : r.state === "installed" ? uiText("卸载") : r.state === "broken" ? uiText("重装") : uiText("安装")}
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              );
            })}
            {!loading && !rows.length ? <div className="wp-empty">{uiText("技能库为空")}</div> : null}
          </div>

          <div className="sh-preview">
            {!sel ? (
              <div className="wp-empty">{uiText("点左侧技能查看内容")}</div>
            ) : (
              <>
                <div className="sh-preview-head">
                  <span className="sh-preview-name">{sel.name}</span>
                  <span className="sh-preview-count">
                    {filesLoading ? uiText("读取中…") : `${files.length} ${uiText("个文件")}`}
                  </span>
                </div>
                {/* custom 技能：三维标签展示 + 就地编辑（权限：自建租户可改、系统技能仅管理员） */}
                {selInstalled && sel.name.startsWith("custom-") ? (
                  <SkillTagEditor skill={selInstalled} isAdmin={isAdmin} onRefresh={setInstalled} />
                ) : null}
                {/* 视频示例（有维护才显示，只读播放）；#t=0.1 让未播放前也显示首帧 */}
                {selInstalled?.exampleUrl ? (
                  <video
                    className="sh-example"
                    src={`${withBase(selInstalled.exampleUrl)}#t=0.1`}
                    controls
                    muted
                    playsInline
                    preload="metadata"
                  />
                ) : null}
                {/* 技能常带多个文件（参考资料/子目录），逐个可看 */}
                {files.length > 1 ? (
                  <div className="sh-files">
                    {files.map((f) => (
                      <button
                        key={f.path}
                        className={`sh-file${f.path === filePath ? " on" : ""}`}
                        onClick={() => setFilePath(f.path)}
                        title={`${f.path} · ${fmtSize(f.size)}`}
                      >
                        {f.path}
                      </button>
                    ))}
                  </div>
                ) : null}
                {current?.content !== undefined ? (
                  current.path.endsWith(".md") ? (
                    <div className="markdown skill-body">
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
                        a: ({ href, children }) => {
                          const target = files.find(f => f.path === href);
                          return <a href={href} onClick={target ? e => { e.preventDefault(); setFilePath(target.path); } : undefined}>{children}</a>;
                        },
                      }}>{stripFrontmatter(current.content)}</ReactMarkdown>
                    </div>
                  ) : (
                    <pre className="pi-code">{current.content}</pre>
                  )
                ) : current ? (
                  <div className="wp-empty">
                    {current.path}（{fmtSize(current.size)}{uiText("，非文本文件，不预览）")}</div>
                ) : filesLoading ? null : (
                  <div className="wp-empty">{uiText("该技能目录下没有可预览的文件")}</div>
                )}
                {current?.truncated ? <div className="sh-trunc">{uiText("内容过长，已截断显示")}</div> : null}
              </>
            )}
          </div>
      </div>
    </>
  );
}

/** Hub 外壳：技能 / 工具 两个分区切换 */
export function HubPanel({ isAdmin, onClose }: { isAdmin: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<"skills" | "tools">("skills");
  return (
    <div className="wp-overlay" onClick={onClose}>
      <div className="wp-overlay-card sh-card" onClick={(e) => e.stopPropagation()}>
        <div className="wp-overlay-head">
          <div className="hub-tabs">
            <button className={tab === "skills" ? "on" : ""} onClick={() => setTab("skills")}>{uiText("技能")}</button>
            <button className={tab === "tools" ? "on" : ""} onClick={() => setTab("tools")}>{uiText("工具")}</button>
          </div>
          <button className="ws-btn" onClick={onClose}>{uiText("关闭")}</button>
        </div>
        {tab === "skills" ? <SkillsTab isAdmin={isAdmin} /> : <ToolsTab />}
      </div>
    </div>
  );
}
