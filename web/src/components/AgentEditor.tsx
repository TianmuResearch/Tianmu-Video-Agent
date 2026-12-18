import { t as uiText } from "../locale";
/**
 * 配置智能体：名称 + 角色提示词 + 从「已装技能/工具」里勾选。
 *
 * 两层模型：Hub 决定租户**有**什么（装/卸），这里决定这个智能体**用**其中哪些。
 * 不勾任何一项 = 跟随租户已装的全部（服务端存 null），这样 Hub 里新装的会自动对它生效。
 */
import { useEffect, useMemo, useState } from "react";
import {
  fetchModels,
  fetchSkillHub,
  fetchTools,
  saveAgent as apiSaveAgent,
  type AgentDef,
  type InstalledSkill,
  type ModelOption,
  type ToolInfo,
} from "../api";

/** 「自填规格串」在下拉里的哨兵值——不能用空串，那是"跟随全局默认" */
const CUSTOM = "__custom__";

const THINK_LABEL: Record<string, string> = {
  off: "关闭",
  minimal: "极简",
  low: "低",
  medium: "中（默认）",
  high: "高",
  xhigh: "极高",
};
const THINK_HINT: Record<string, string> = {
  off: "关闭模型的可选思考。",
  minimal: "使用最低的非零思考档位。",
  low: "少量思考，兼顾速度与推理。",
  medium: "默认档，推理与成本平衡。",
  high: "更充分的推理，耗时与 token 明显上升。",
  xhigh: "最大思考量。可用于较复杂的规划任务。",
};

export function AgentEditor({
  def,
  onClose,
  onSaved,
}: {
  def: AgentDef;
  onClose: () => void;
  onSaved: (agents: AgentDef[]) => void;
}) {
  const [label, setLabel] = useState(def.label ?? "");
  const [prompt, setPrompt] = useState(def.systemPrompt ?? "");
  // 视频后端：决定出片模型与自动推荐的剧本类型（advanced/budget）；空 = 跟随全局默认
  const [videoBackend, setVideoBackend] = useState(def.videoBackend ?? "");
  // agentic 模型：空 = 跟随全局 AGENT_MODEL。候选表之外的规格串走"自定义"输入框
  const [models, setModels] = useState<ModelOption[]>([]);
  const [defaultModel, setDefaultModel] = useState("");
  const [model, setModel] = useState(def.model ?? "");
  const [customModel, setCustomModel] = useState("");
  // 思考档位：空 = 跟随默认。分档而非开关——minimal 与 off 差别很大，压成两档会丢中间态
  const [thinkingLevels, setThinkingLevels] = useState<string[]>([]);
  const [defaultThinking, setDefaultThinking] = useState("medium");
  const [thinking, setThinking] = useState(def.thinkingLevel ?? "");
  /**
   * 采样温度。用**字符串**存而不是 number：空串才能表达「不设」这一档，
   * 用 number 的话 0 和「没填」在受控 input 里分不开（都会渲染成空或 0）。
   * 提交时再转成 number|null。
   */
  const [temp, setTemp] = useState(def.temperature === undefined ? "" : String(def.temperature));
  const [skills, setSkills] = useState<InstalledSkill[]>([]);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  // null = 跟随租户已装全部；[] = 一个不装。
  const [pickedSkills, setPickedSkills] = useState<string[] | null>(def.skills);
  const [pickedTools, setPickedTools] = useState<string[] | null>(def.tools);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    fetchSkillHub().then((r) => setSkills(r.installed));
    // read 是内置常驻（后端单独装配、始终激活），不进可选列表
    fetchTools().then((t) => setTools(t.filter((x) => x.installed && !x.builtin)));
    fetchModels().then((r) => {
      setModels(r.models);
      setDefaultModel(r.default);
      setThinkingLevels(r.thinkingLevels);
      setDefaultThinking(r.defaultThinking);
      // 已保存的模型不在候选表里（用户手填过）→ 下拉切到"自定义"并把值回填进输入框，
      // 否则 select 匹配不到值会静默显示成第一项，一保存就把人家的模型改掉了
      const saved = def.model ?? "";
      if (saved && !r.models.some((m) => m.id === saved)) {
        setModel(CUSTOM);
        setCustomModel(saved);
      }
    });
  }, [def.model]);

  const toolGroups = useMemo(() => {
    const m = new Map<string, ToolInfo[]>();
    for (const t of tools) (m.get(t.group) ?? m.set(t.group, []).get(t.group)!).push(t);
    return [...m.entries()];
  }, [tools]);

  /** 勾选：null（跟随全部）→ 第一次点击时展开成"全部减去这一个" */
  const toggle = (
    cur: string[] | null,
    all: string[],
    name: string,
    set: (v: string[] | null) => void,
  ) => {
    const base = cur ?? all;
    const next = base.includes(name) ? base.filter((n) => n !== name) : [...base, name];
    // 又回到全选 → 存回 null，之后 Hub 新装的会自动跟上
    set(next.length === all.length && all.every((n) => next.includes(n)) ? null : next);
  };

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await apiSaveAgent({
        id: def.id,
        label: label.trim(),
        systemPrompt: prompt.trim() || undefined,
        skills: pickedSkills,
        tools: pickedTools,
        videoBackend: videoBackend || undefined,
        model: (model === CUSTOM ? customModel.trim() : model) || undefined,
        thinkingLevel: thinking || undefined,
        // 空串 = 清空（后端落成「不设」）；填了就转数字。不能写 `Number(temp) || null`——0 会被吃掉
        temperature: temp.trim() === "" ? null : Number(temp),
      });
      onSaved(r.agents);
      // 模型名不在本地注册表里：pi 会按 custom id 原样透传，可能是真新模型、也可能是拼错了。
      // 已经存下了，所以不关弹窗、只把话说清楚让用户自己判断。
      if (r.modelWarning) {
        setErr(`${uiText("已保存，但模型有疑问：")}${r.modelWarning}${uiText("（若确认拼写无误可忽略——新模型常还没进本地列表）")}`);
        return;
      }
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const skillNames = skills.map((s) => s.name);
  const toolNames = tools.map((t) => t.name);

  return (
    <div className="wp-overlay" onClick={onClose}>
      <div className="wp-overlay-card ae-card" onClick={(e) => e.stopPropagation()}>
        <div className="wp-overlay-head">
          <span className="wp-overlay-path">{uiText("配置智能体 ·")} {def.builtin ? uiText(def.label) : def.label}</span>
          <button className="ws-btn" onClick={onClose}>{uiText("关闭")}</button>
        </div>
        {err ? <div className="sh-err">{err}</div> : null}

        <div className="ae-body">
          <label className="ae-field">
            <span className="ae-label">{uiText("名称")}</span>
            <input
              className="ae-input"
              value={def.builtin ? uiText(label) : label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={uiText("如：选品调研助手")}
              disabled={def.builtin}
            />
            {def.builtin ? <span className="ae-hint">{uiText("内置智能体的名称不可改")}</span> : null}
          </label>

          <label className="ae-field">
            <span className="ae-label">{uiText("角色提示词")}</span>
            <textarea
              className="ae-textarea"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={uiText("留空则用默认模板：说明它是谁、怎么工作、有什么红线")}
              rows={6}
            />
            {/* 这件事没有任何外在表现——照常显示、照常能用，只是改仓库不管用。不写出来没人会发现 */}
            {def.builtin && def.shadowed ? (
              <span className="ae-hint">{uiText("本租户已保存过自己的版本，仓库里改")} <code>.pi/agenthub/{def.id}/system.md</code> {uiText("对它不再生效；\n                想跟随仓库就删掉")} <code>{uiText("data/tenants/&lt;工作区 ID&gt;/agents/")}{def.id}.json</code>{uiText("（= 恢复出厂）")}</span>
            ) : null}
          </label>

          <label className="ae-field">
            <span className="ae-label">{uiText("对话模型")} <span className="ae-count">{uiText("驱动这个智能体思考与调用工具的模型")}</span>
            </span>
            <select className="ae-input" value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="">{uiText("跟随全局默认")}{defaultModel ? `（${defaultModel}）` : ""}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} · {m.id}
                </option>
              ))}
              <option value={CUSTOM}>{uiText("自定义…")}</option>
            </select>
            {model === CUSTOM ? (
              <input
                className="ae-input"
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                placeholder={uiText("规格串，如 openrouter/z-ai/glm-5.2")}
                style={{ marginTop: 6 }}
              />
            ) : null}
            <span className="ae-hint">
              {model === CUSTOM
                ? uiText("格式 <provider>/<模型 id>；OpenRouter 的 slug 自带斜杠，如 openrouter/deepseek/deepseek-v4-flash。认不出的 id 会照样透传，只提示不拦")
                : uiText(models.find((m) => m.id === model)?.note ??
                  "不选则跟随 AGENT_MODEL。保存后在线会话会立刻切过去，上下文照常延续")}
            </span>
          </label>

          <label className="ae-field">
            <span className="ae-label">{uiText("思考")} <span className="ae-count">{uiText("模型答前先想多久，直接影响耗时与成本")}</span>
            </span>
            <select className="ae-input" value={thinking} onChange={(e) => setThinking(e.target.value)}>
              <option value="">{uiText("跟随默认（")}{uiText(THINK_LABEL[defaultThinking] ?? defaultThinking)}{uiText("）")}</option>
              {thinkingLevels.map((lv) => (
                <option key={lv} value={lv}>
                  {uiText(THINK_LABEL[lv] ?? lv)}
                </option>
              ))}
            </select>
            <span className="ae-hint">
              {uiText(THINK_HINT[thinking] ??
                "关掉最省钱最快，但多步推理（比价换算单价、识破规格陷阱）会变差；不确定就留默认。")}
            </span>
          </label>

          <label className="ae-field">
            <span className="ae-label">{uiText("采样温度")} <span className="ae-count">{uiText("越低越稳、越高越发散")}</span>
            </span>
            <input
              className="ae-input"
              type="number"
              min={0}
              max={2}
              step={0.1}
              value={temp}
              placeholder={uiText("留空 = 不设，用服务端默认")}
              onChange={(e) => setTemp(e.target.value)}
            />
            <span className="ae-hint">
              {temp.trim() === ""
                ? uiText("留空时使用模型服务的默认温度。")
                : Number(temp) === 0
                  ? uiText("0 = 贪心解码，同样输入几乎总给同样输出；要严格守 GUI 卡片格式、或要评测可复现时用。")
                  : Number(temp) <= 0.5
                    ? uiText("偏稳。适合要守格式、少幻觉的场景。")
                    : Number(temp) >= 1.2
                      ? uiText("偏发散。文案更有变化，但格式和事实的出错率也会上去。")
                      : uiText("中间档。默认建议先不填，有具体问题再调。")}
            </span>
          </label>

          <label className="ae-field">
            <span className="ae-label">{uiText("视频后端")} <span className="ae-count">{uiText("决定出片模型与自动推荐的剧本类型")}</span>
            </span>
            <select
              className="ae-input"
              value={videoBackend}
              onChange={(e) => setVideoBackend(e.target.value)}
            >
              <option value="">{uiText("跟随全局默认")}</option>
              <option value="happyhorse">{uiText("happyhorse（高级 · 单次直出）")}</option>
              <option value="hailuo">{uiText("hailuo（海螺 3 · 高级 · 单次直出）")}</option>
              <option value="seedance">{uiText("seedance（高级 · 单次直出）")}</option>
              <option value="kling">{uiText("kling（高级 · 单次直出）")}</option>
              <option value="vidu">{uiText("vidu（单次直出）")}</option>
              <option value="tianmu-video">{uiText("tianmu-video（低成本 · 工作流分步）")}</option>
              <option value="ltx">{uiText("ltx（低成本 · 工作流分步）")}</option>
            </select>
            <span className="ae-hint">{uiText("剧本库展示全部剧本。自动推荐会按当前后端匹配单次直出或分步工作流。")}</span>
          </label>

          <div className="ae-field">
            <span className="ae-label">{uiText("技能")} <span className="ae-count">{pickedSkills ? `${uiText("已选")} ${pickedSkills.length}` : uiText("全部（跟随 Hub）")}</span>
            </span>
            <div className="ae-picks">
              {skills.map((s) => {
                const on = !pickedSkills || pickedSkills.includes(s.name);
                return (
                  <button
                    key={s.name}
                    className={`ae-pick${on ? " on" : ""}`}
                    title={s.description}
                    onClick={() => toggle(pickedSkills, skillNames, s.name, setPickedSkills)}
                  >
                    {s.name}
                  </button>
                );
              })}
              {!skills.length ? <span className="ae-hint">{uiText("还没装技能，先去「工具和技能 Hub」装")}</span> : null}
            </div>
          </div>

          <div className="ae-field">
            <span className="ae-label">{uiText("工具")} <span className="ae-count">{pickedTools ? `${uiText("已选")} ${pickedTools.length}` : uiText("全部（跟随 Hub）")}</span>
            </span>
            {toolGroups.map(([g, list]) => (
              <div key={uiText(g)} className="ae-group">
                <div className="ae-group-title">{uiText(g)}</div>
                <div className="ae-picks">
                  {list.map((t) => {
                    const on = !pickedTools || pickedTools.includes(t.name);
                    return (
                      <button
                        key={t.name}
                        className={`ae-pick${on ? " on" : ""}`}
                        title={t.description}
                        onClick={() => toggle(pickedTools, toolNames, t.name, setPickedTools)}
                      >
                        {uiText(t.label)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
            <span className="ae-hint">{uiText("read（读技能与素材）始终可用，不在此列")}</span>
          </div>
        </div>

        <div className="ae-foot">
          <div className="ae-foot-right">
            <button className="ws-btn" onClick={onClose}>{uiText("取消")}</button>
            <button className="ae-save" disabled={busy || !label.trim()} onClick={save}>
              {busy ? uiText("保存中…") : uiText("保存")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
