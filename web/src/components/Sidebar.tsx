import { t as uiText } from "../locale";
import { useMemo } from "react";
import { listByAgent, listConvs } from "../store";
import type { AgentDef, Me } from "../api";
import type { AgentId } from "../types";

export function Sidebar({
  agents,
  currentAgent,
  currentConvId,
  version,
  onSelect,
  onSwitchAgent,
  onNew,
  onDelete,
  onEditAgent,
  me,
  onOpenAdmin,
  onOpenSkillHub,
}: {
  agents: AgentDef[];
  currentAgent: AgentId;
  currentConvId: string | undefined;
  version: number;
  onSelect: (agentId: AgentId, convId: string) => void;
  /** 顶部切换器换体：落到该体最近一条会话，没有则留空态 */
  onSwitchAgent: (agentId: AgentId) => void;
  onNew: (agentId: AgentId) => void;
  onDelete: (convId: string) => void;
  onEditAgent: (def: AgentDef) => void;
  me: Me | null;
  onOpenAdmin: () => void;
  onOpenSkillHub: () => void;
}) {
  // version 变化时重新读取索引
  const convsByAgent = useMemo(() => {
    const map: Record<string, ReturnType<typeof listByAgent>> = {};
    for (const a of agents) map[a.id] = listByAgent(a.id);
    // 定义已不存在的智能体（如历史上的购物智能体）的会话，挂到第一个智能体下，避免"消失"
    const known = new Set(agents.map((a) => a.id));
    const orphans = listConvs().filter((c) => !known.has(c.agentId));
    if (orphans.length && agents.length) map[agents[0].id] = [...(map[agents[0].id] ?? []), ...orphans];
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, agents]);

  const cur = agents.find((a) => a.id === currentAgent);
  const convs = convsByAgent[currentAgent] ?? [];

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">{uiText("天目 Agent")}</div>

      {/* 上半：智能体列表，**整块固定不滚**。下半：只属于当前体的会话列表，自己滚。
          会话不再嵌在各自的智能体行下面——那样选中体一多会话就把后面的体顶下去，
          智能体列表的位置会飘。 */}
      <div className="nav-agents">
        {agents.map((a) => {
          const active = a.id === currentAgent;
          const convs = convsByAgent[a.id] ?? [];
          return (
            <div
              key={a.id}
              className={"nav-agent" + (active ? " active" : "")}
              onClick={() => (active ? undefined : onSwitchAgent(a.id))}
            >
              <span className="nav-agent-title">{uiText(a.label)}</span>
              {!active && convs.length ? <span className="nav-agent-count">{convs.length}</span> : null}
              <button
                className="nav-cfg"
                title={uiText("配置智能体")}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditAgent(a);
                }}
              >
                ⚙
              </button>
              <button
                className="nav-new"
                title={uiText("新建会话")}
                onClick={(e) => {
                  e.stopPropagation();
                  onNew(a.id);
                }}
              >
                ＋
              </button>
            </div>
          );
        })}
      </div>

      {/* 小字标识：会话列表只列一个体的，这行说清是哪个体的，免得选错体后一头雾水 */}
      <div className="nav-conv-head">
        <span className="nav-conv-head-agent">{uiText(cur?.label ?? "会话")}</span>
        <span className="nav-conv-head-n">{convs.length ? `${convs.length} ${uiText(convs.length === 1 ? "条对话" : "条会话")}` : ""}</span>
      </div>

      <div className="nav-convs">
        {convs.length === 0 ? (
          <div className="nav-empty">{uiText("暂无会话")}</div>
        ) : (
          convs.map((c) => (
            <div
              key={c.id}
              className={"nav-conv" + (c.id === currentConvId ? " active" : "")}
              onClick={() => onSelect(currentAgent, c.id)}
            >
              <span className="nav-conv-title">{uiText(c.title)}</span>
              <button
                className="nav-del"
                title={uiText("删除")}
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(c.id);
                }}
              >
                ×
              </button>
            </div>
          ))
        )}
      </div>

      {/* 底部：工具和技能 Hub（管理向）+ 管理入口 + 当前登录租户（剧本库入口在对话框「🎬 剧本库」）*/}
      <div className="sidebar-foot">
        <button className="skillhub-entry" onClick={onOpenSkillHub}>{uiText("工具和技能 Hub")}</button>
        {me?.isAdmin ? (
          <button className="admin-entry" onClick={onOpenAdmin}>{uiText("管理者视图")}</button>
        ) : null}
        {me ? (
          <div className="tenant-badge" title={`${uiText("工作区：")}${me.tenantId}`}>
            {me.avatar ? (
              <img className="tenant-avatar" src={me.avatar} alt="" />
            ) : (
              <span className="tenant-avatar tenant-avatar-fallback">
                {(me.name || me.tenantId).slice(0, 1).toUpperCase()}
              </span>
            )}
            <span className="tenant-meta">
              <span className="tenant-name">{me.name}</span>
              <span className="tenant-id">{me.tenantId}</span>
            </span>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
