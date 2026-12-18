import { LanguageSelect } from "./components/LanguageSelect";
import { t as uiText, useLanguage } from "./locale";
/**
 * 管理者页面：技能市场（按租户装/卸中心库技能）+ 跨租户查看 skill 配置与 session 轨迹。
 * 通过 URL hash #/admin 进入；仅 me.isAdmin 时头部显示入口。
 */
import { useEffect, useMemo, useState } from "react";
import {
  adminApi,
  type AdminSessionDetail,
  type AdminSessionMeta,
  type AdminSkill,
  type AdminTenant,
  type HubSkill,
  type InstalledSkill,
} from "./api";

type Tab = "hub" | "skills" | "sessions";

function fmtTime(ms: number): string {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 技能市场：左选租户，右侧列中心库技能，勾选即装/卸（install = 服务端在租户目录建软链）。
 * 租户自建的 custom-* 也列出来（标「自建」、不可从库卸载）。
 */
function SkillHub({ tenants }: { tenants: AdminTenant[] }) {
  const locale = useLanguage();
  const [tenant, setTenant] = useState("");
  const [hub, setHub] = useState<HubSkill[]>([]);
  const [installed, setInstalled] = useState<InstalledSkill[]>([]);
  const [busy, setBusy] = useState<string>("");
  const [err, setErr] = useState("");

  // 租户列表到位后默认选中第一个
  useEffect(() => {
    if (!tenant && tenants.length) setTenant(tenants[0].tenantId);
  }, [tenants, tenant]);
  useEffect(() => {
    if (!tenant) return;
    adminApi.skillhub(tenant).then((r) => {
      setHub(r.hub);
      setInstalled(r.installed);
    });
  }, [tenant, locale]);

  const byName = useMemo(() => new Map(installed.map((s) => [s.name, s])), [installed]);
  // 自建技能不在库里，单独列在下面
  const customOnly = installed.filter((s) => s.kind !== "linked" && !hub.some((h) => h.name === s.name));

  const toggle = async (name: string, install: boolean) => {
    setBusy(name);
    setErr("");
    try {
      setInstalled(await adminApi.setInstalled(tenant, name, install));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="admin-body">
      <div className="admin-filter">
        <select value={tenant} onChange={(e) => setTenant(e.target.value)}>
          {tenants.map((t) => (
            <option key={t.tenantId} value={t.tenantId}>
              {t.tenantId}{uiText("（已装")} {t.skillCount}）
            </option>
          ))}
        </select>
        <span className="admin-hub-hint">{uiText("安装 = 在该租户技能目录建一个指向技能库的软链接；库里改了内容，已安装租户立即生效")}</span>
      </div>
      {err ? <div className="admin-hub-err">{err}</div> : null}

      <table className="admin-table">
        <thead>
          <tr>
            <th style={{ width: 200 }}>{uiText("技能")}</th>
            <th>{uiText("描述")}</th>
            <th style={{ width: 110 }}>{uiText("状态")}</th>
          </tr>
        </thead>
        <tbody>
          {hub.map((s) => {
            const cur = byName.get(s.name);
            const on = cur?.kind === "linked" || cur?.kind === "broken";
            return (
              <tr key={s.name}>
                <td className="admin-skill-name">{s.name}</td>
                <td className="admin-skill-desc">
                  {s.description}
                  {cur?.kind === "broken" ? <span className="admin-hub-broken"> {uiText("⚠ 软链已失效")}</span> : null}
                  {cur?.kind === "custom" ? <span className="admin-hub-broken"> {uiText("⚠ 与租户自建技能同名")}</span> : null}
                </td>
                <td>
                  <button
                    className={`admin-hub-btn${on ? " on" : ""}`}
                    disabled={busy === s.name || cur?.kind === "custom"}
                    onClick={() => toggle(s.name, !on)}
                  >
                    {busy === s.name ? "…" : on ? uiText("已安装 ✓") : uiText("安装")}
                  </button>
                </td>
              </tr>
            );
          })}
          {!hub.length ? (
            <tr>
              <td colSpan={3} className="admin-empty">{uiText("技能库为空（把技能目录放进 .pi/skillhub/ 即可）")}</td>
            </tr>
          ) : null}
          {customOnly.map((s) => (
            <tr key={s.name}>
              <td className="admin-skill-name">{s.name}</td>
              <td className="admin-skill-desc">{s.description ?? ""}</td>
              <td>
                <span className="admin-hub-tag">{uiText("租户自建")}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Admin() {
  const locale = useLanguage();
  const [tab, setTab] = useState<Tab>("hub");
  const [tenants, setTenants] = useState<AdminTenant[]>([]);
  const [skills, setSkills] = useState<AdminSkill[]>([]);
  const [sessions, setSessions] = useState<AdminSessionMeta[]>([]);
  const [tenantFilter, setTenantFilter] = useState<string>("");
  const [detail, setDetail] = useState<AdminSessionDetail | null>(null);
  const [sysOpen, setSysOpen] = useState(false);

  useEffect(() => {
    adminApi.overview().then(setTenants);
    adminApi.skills().then(setSkills);
  }, [locale]);
  useEffect(() => {
    adminApi.sessions(tenantFilter || undefined).then(setSessions);
  }, [tenantFilter]);

  const skillsByTenant = useMemo(() => {
    const m = new Map<string, AdminSkill[]>();
    for (const s of skills) (m.get(s.tenant) ?? m.set(s.tenant, []).get(s.tenant)!).push(s);
    return [...m.entries()];
  }, [skills]);

  const openSession = (s: AdminSessionMeta) => {
    setDetail(null);
    setSysOpen(false);
    adminApi.session(s.tenant, s.file).then(setDetail);
  };

  /**
   * 生成一次性分享链接、新标签打开——把分享页当轨迹查看器用。
   * 每次点都新建一个 token（分享记录是一份小 json，不去做去重缓存：
   * 复用旧 token 会让"重跑后再看"拿到过期快照，反而更糟）。
   */
  const openPreview = async (s: AdminSessionMeta) => {
    try {
      const token = await adminApi.share(s.tenant, s.sessionId, `${s.tenant} · ${s.sessionId}`);
      window.open(`${window.location.origin}${window.location.pathname}#/s/${token}`, "_blank");
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="admin">
      <header className="admin-header">
            <LanguageSelect />
        <button className="admin-back" onClick={() => (window.location.hash = "")}>{uiText("← 返回")}</button>
        <div className="admin-title">{uiText("管理者视图")}</div>
        <div className="admin-stat">
          {tenants.length} {uiText("租户 ·")} {tenants.reduce((a, t) => a + t.sessionCount, 0)} {uiText("会话 ·")} {skills.length} {uiText("技能")}</div>
      </header>

      <div className="admin-tabs">
        <button className={tab === "hub" ? "on" : ""} onClick={() => setTab("hub")}>{uiText("技能市场")}</button>
        <button className={tab === "skills" ? "on" : ""} onClick={() => setTab("skills")}>{uiText("技能配置")}</button>
        <button className={tab === "sessions" ? "on" : ""} onClick={() => setTab("sessions")}>{uiText("会话轨迹")}</button>
      </div>

      {tab === "hub" ? (
        <SkillHub tenants={tenants} />
      ) : tab === "skills" ? (
        <div className="admin-body">
          <table className="admin-table">
            <thead>
              <tr>
                <th style={{ width: 140 }}>{uiText("租户")}</th>
                <th style={{ width: 200 }}>{uiText("技能")}</th>
                <th>{uiText("描述")}</th>
              </tr>
            </thead>
            <tbody>
              {skillsByTenant.map(([tenant, list]) =>
                list.map((s, i) => (
                  <tr key={`${tenant}-${s.name}`}>
                    {i === 0 ? (
                      <td rowSpan={list.length} className="admin-tenant-cell">
                        {tenant}
                      </td>
                    ) : null}
                    <td className="admin-skill-name">{s.name}</td>
                    <td className="admin-skill-desc">{s.description}</td>
                  </tr>
                )),
              )}
              {!skills.length ? (
                <tr>
                  <td colSpan={3} className="admin-empty">{uiText("暂无技能")}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="admin-sessions">
          <div className="admin-session-list">
            <div className="admin-filter">
              <select value={tenantFilter} onChange={(e) => setTenantFilter(e.target.value)}>
                <option value="">{uiText("全部租户")}</option>
                {tenants.map((t) => (
                  <option key={t.tenantId} value={t.tenantId}>
                    {t.tenantId}（{t.sessionCount}）
                  </option>
                ))}
              </select>
            </div>
            {sessions.map((s) => (
              <div
                key={`${s.tenant}/${s.file}`}
                className={`admin-session-item${detail && detail.tenant === s.tenant && detail.sessionId === s.sessionId ? " on" : ""}`}
                onClick={() => openSession(s)}
              >
                <div className="admin-session-top">
                  <span className="admin-session-tenant">{s.tenant}</span>
                  <span className="admin-session-time">{fmtTime(s.mtime)}</span>
                </div>
                <div className="admin-session-preview">{s.preview || uiText("(无预览)")}</div>
                <div className="admin-session-meta">
                  {s.model} · {s.msgCount} {uiText("条")}{/* 用分享页看富渲染轨迹（商品卡/工具组/耗时条）。stopPropagation：
                      别让点按钮同时触发外层的"选中会话" */}
                  <button
                    className="admin-preview-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      void openPreview(s);
                    }}
                    title={uiText("用分享页打开（富渲染：商品卡 / 工具组 / 耗时）")}
                  >{uiText("预览")}</button>
                </div>
              </div>
            ))}
            {!sessions.length ? <div className="admin-empty">{uiText("暂无会话")}</div> : null}
          </div>

          <div className="admin-trace">
            {!detail ? (
              <div className="admin-empty">{uiText("选择左侧会话查看完整轨迹")}</div>
            ) : (
              <>
                <div className="admin-trace-head">
                  <b>{detail.tenant}</b> · {detail.sessionId} · {detail.model}
                </div>
                {detail.systemPrompt ? (
                  <div className="admin-sys">
                    <button onClick={() => setSysOpen((v) => !v)}>
                      {sysOpen ? "▼" : "▶"} {uiText("系统提示（")}{detail.systemPrompt.length} {uiText("字）")}</button>
                    {sysOpen ? <pre>{detail.systemPrompt}</pre> : null}
                  </div>
                ) : null}
                {detail.messages.map((m, i) => (
                  <div key={i} className={`admin-msg admin-msg-${m.role}`}>
                    <div className="admin-msg-role">{m.role}</div>
                    {m.text ? <div className="admin-msg-text">{m.text}</div> : null}
                    {m.tools.length ? <div className="admin-msg-tools">🔧 {m.tools.join(", ")}</div> : null}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
