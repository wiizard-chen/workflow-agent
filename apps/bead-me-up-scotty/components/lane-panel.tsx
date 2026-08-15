"use client";

import * as React from "react";

/**
 * DSH 研发 lane 面板(模态弹窗):epic 行 Lane 按钮打开。
 * 展示 lane 状态/run 记录/bd children,提供 cockpit 步进按钮与
 * 角色模型配置(provider/model 下拉 + effort 下拉 + 固定模板)。
 * 后端契约见 DSH-workflow/docs/v2/DSH_COCKPIT_API.md。
 */

type Child = { id: string; title: string; status: string; issue_type: string };
type Run = {
  runId: string;
  role: string;
  taskId: string | null;
  status: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  roleResult?: Record<string, unknown> | null;
  audit?: { usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } } | null;
};
type Status = {
  epicId: string;
  projectPath: string;
  lane: { baseline?: string; createdAt?: string; roles?: Record<string, { provider: string; model: string; effort?: string }> } | null;
  activeRun: { runId: string; pid: number } | null;
  runs: Run[];
  children: Child[];
  splitCandidates?: { count: number; titles: string[] } | null;
};
type Catalog = {
  providers: { id: string; displayName: string; models: string[] }[];
  templates: Record<string, { label: string; roles: Record<string, { provider: string; model: string; effort?: string }> }>;
  effortLevels?: string[];
};

const ROLES = ["dev", "reviewer", "final-reviewer", "splitter"] as const;
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

async function api(path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(path, {
    headers: init?.body ? { "content-type": "application/json" } : undefined,
    ...init,
  });
  const data = await res.json();
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data;
}

function RoleEditor({ role, current, catalog, onSave, busy }: {
  role: string;
  current?: { provider: string; model: string; effort?: string };
  catalog: Catalog | null;
  onSave: (provider: string, model: string, effort: string) => void;
  busy: boolean;
}) {
  const efforts = catalog?.effortLevels?.length ? catalog.effortLevels : EFFORTS;
  const [provider, setProvider] = React.useState(current?.provider ?? "");
  const [model, setModel] = React.useState(current?.model ?? "");
  const [effort, setEffort] = React.useState(current?.effort ?? "");
  React.useEffect(() => { setProvider(current?.provider ?? ""); setModel(current?.model ?? ""); setEffort(current?.effort ?? ""); }, [current?.provider, current?.model, current?.effort]);

  const providers = catalog?.providers ?? [];
  const hasCatalog = providers.length > 0;
  const models = providers.find((p) => p.id === provider)?.models ?? [];
  const inputCls = "rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-[9px] py-[5px] font-mono text-[13px]";

  return (
    <div className="mb-[8px] flex flex-wrap items-center gap-[8px]">
      <span className="w-[150px] flex-shrink-0 font-mono text-[13px] font-[550] text-[var(--text-2)]">{role}</span>
      {hasCatalog ? (
        <select value={provider} onChange={(e) => { setProvider(e.target.value); setModel(""); }}
          className={`${inputCls} w-[240px]`}>
          <option value="">选择 provider</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>{p.displayName}({p.id})</option>
          ))}
        </select>
      ) : (
        <input value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="provider"
          className={`${inputCls} w-[200px]`} />
      )}
      {hasCatalog ? (
        <select value={model} onChange={(e) => setModel(e.target.value)} disabled={!provider}
          className={`${inputCls} w-[210px] disabled:opacity-40`}>
          <option value="">选择 model</option>
          {models.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
      ) : (
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="model"
          className={`${inputCls} w-[180px]`} />
      )}
      <select value={effort} onChange={(e) => setEffort(e.target.value)}
        className={`${inputCls} w-[140px]`}>
        <option value="">effort(默认)</option>
        {efforts.map((l) => (
          <option key={l} value={l}>{l}</option>
        ))}
      </select>
      {current && <span className="font-mono text-[12px] text-[var(--text-3)]">现:{current.provider}/{current.model}{current.effort ? `@${current.effort}` : ""}</span>}
      <button type="button" disabled={busy || !provider.trim() || !model.trim()}
        onClick={() => onSave(provider.trim(), model.trim(), effort)}
        className="rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] px-[10px] py-[5px] text-[13px] font-[550] hover:bg-[var(--surface-3)] disabled:opacity-40">
        保存
      </button>
    </div>
  );
}

export function LanePanel({ projectId, epicId, onClose }: { projectId: string; epicId: string; onClose: () => void }) {
  const [status, setStatus] = React.useState<Status | null>(null);
  const [catalog, setCatalog] = React.useState<Catalog | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [output, setOutput] = React.useState<string | null>(null);
  const [verifyCmd, setVerifyCmd] = React.useState("");
  const [customPrompt, setCustomPrompt] = React.useState("");

  const load = React.useCallback(async () => {
    try {
      const s = (await api(`/api/lanes/${projectId}/${epicId}`)) as Status;
      setStatus(s);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [projectId, epicId]);

  React.useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);

  React.useEffect(() => {
    api("/api/lanes/catalog")
      .then((c) => setCatalog(c as Catalog))
      .catch(() => setCatalog(null));
  }, []);

  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    setBusy(action);
    setOutput(null);
    try {
      const r = (await api(`/api/lanes/${projectId}/${epicId}`, {
        method: "POST",
        body: JSON.stringify({ action, ...extra }),
      })) as { done?: boolean; runId?: string; output?: string };
      setOutput(r.output ?? (r.done === false ? `已启动(runId=${r.runId ?? "unknown"}),轮询查看进度。` : "done"));
      await load();
    } catch (e) {
      setOutput(`错误:${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const openIn3080 = async () => {
    setBusy("open-3080");
    setOutput(null);
    try {
      const r = (await api(`/api/lanes/${projectId}/${epicId}`, {
        method: "POST",
        body: JSON.stringify({ action: "open-3080" }),
      })) as { sessionId?: string; url?: string };
      if (!r.url) throw new Error("后端未返回 3080 会话链接");
      window.open(r.url, "_blank", "noopener,noreferrer");
      setOutput(`已在 3080 打开 lane 会话:${r.sessionId ?? ""}`);
      await load();
    } catch (e) {
      setOutput(`错误:${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const btnCls = "rounded-[9px] border border-[var(--border)] bg-[var(--surface-2)] px-[12px] py-[6px] text-[13px] font-[550] text-[var(--text-2)] hover:bg-[var(--surface-3)] disabled:opacity-40";
  const btn = (label: string, action: string, extra?: Record<string, unknown>, disabled?: boolean) => (
    <button
      key={action}
      type="button"
      disabled={!!busy || disabled}
      onClick={() => act(action, extra)}
      className={btnCls}
    >
      {busy === action ? "…" : label}
    </button>
  );

  const openTasks = (status?.children ?? []).filter((c) => c.status !== "closed");
  const firstTask = openTasks[0];
  const templates = catalog ? Object.entries(catalog.templates) : [];
  const latestRun = status?.runs?.[0];
  const [liveOutput, setLiveOutput] = React.useState<string | null>(null);
  const liveRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!latestRun || latestRun.status !== "running") { setLiveOutput(null); return; }
    let alive = true;
    const tick = async () => {
      try {
        const r = (await api(`/api/lanes/${projectId}/${epicId}/runs/${latestRun.runId}/output`)) as { output: string };
        if (alive) setLiveOutput(r.output);
      } catch { /* 轮询失败忽略,下轮再试 */ }
    };
    tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, [projectId, epicId, latestRun?.runId, latestRun?.status]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-[24px]" onClick={onClose}>
      <div
        className="flex max-h-[88vh] w-full max-w-[1200px] flex-col overflow-hidden rounded-[16px] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-[10px] border-b border-[var(--border)] p-[14px_20px]">
          <span className="font-mono text-[13px] text-[var(--text-3)]">{epicId}</span>
          <span className="rounded-full bg-[var(--brand-weak)] px-[10px] py-[2px] text-[13px] font-[550] text-[var(--brand)]">DSH 研发 Lane</span>
          {status?.lane?.baseline && (
            <span className="font-mono text-[12px] text-[var(--text-3)]">baseline={status.lane.baseline.slice(0, 10)}</span>
          )}
          {status?.activeRun && (
            <button
              type="button"
              onClick={() => liveRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
              title="点击定位到实时输出"
              className="rounded-full bg-[#d29922]/20 px-[10px] py-[2px] text-[12px] font-[550] text-[#d29922] hover:bg-[#d29922]/30"
            >
              ● 运行中 {status.activeRun.runId.slice(0, 8)} ▾
            </button>
          )}
            <button
              type="button"
              disabled={busy === "open-3080"}
              onClick={openIn3080}
              title="在 3080 DSH web 中打开该 epic 的 lane 会话(wf-lane preset)"
              className="rounded-[9px] border border-[var(--brand)]/50 bg-[var(--brand-weak)] px-[12px] py-[5px] text-[13px] font-[600] text-[var(--brand)] hover:bg-[var(--surface-3)] disabled:opacity-40"
            >
              {busy === "open-3080" ? "…" : "在 3080 打开"}
            </button>
          <div className="flex-1" />
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-[30px] w-[30px] items-center justify-center rounded-[8px] text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-2)]"
          >
            ✕
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-[20px]">
          {error && <div className="mb-[12px] rounded-[8px] bg-[#f85149]/10 p-[10px] text-[13px] text-[#f85149]">{error}</div>}

          <div className="mb-[16px] flex flex-wrap items-center gap-[8px]">
            <input
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              placeholder="验证命令(init/execute 用)"
              className="w-[300px] rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-[10px] py-[6px] font-mono text-[13px]"
            />
            {btn("init", "init", { verifyCommand: verifyCmd })}
            {btn("拆分(候选)", "split", {}, !status?.lane)}
            {btn(`确认拆分(${status?.splitCandidates?.count ?? 0})`, "split-apply", {}, !status?.splitCandidates || (status?.children.length ?? 0) > 0)}
            {btn("启动 task", "execute", firstTask ? { taskId: firstTask.id, verify: verifyCmd } : {}, !firstTask || !status?.lane)}
            {btn("审查", "review", firstTask ? { taskId: firstTask.id } : {}, !firstTask || !status?.lane)}
            {btn("集成", "integrate", {}, !firstTask)}
            {btn("关闭", "close", {}, !firstTask)}
            {btn("验证", "verify", {}, !status?.lane)}
            {btn("最终审查", "final-review", {}, !status?.lane)}
            {btn("验收", "finalize", {}, !status?.lane)}
            {btn("停止", "stop", {}, !status?.activeRun)}
          </div>

          {liveOutput !== null && (
            <section ref={liveRef} className="mb-[16px] rounded-[10px] border border-[#d29922]/40 p-[12px]">
              <div className="mb-[8px] flex items-center gap-[8px] text-[13px] font-[600] text-[var(--text-2)]">
                实时输出(run {latestRun?.runId.slice(0, 8)})
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-[#d29922]" />
              </div>
              <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap rounded-[10px] bg-[var(--surface-2)] p-[12px] font-mono text-[12px] text-[var(--text-2)]">
                {liveOutput || "(等待输出…)"}
              </pre>
            </section>
          )}

          {output && (
            <pre className="mb-[16px] max-h-[220px] overflow-auto whitespace-pre-wrap rounded-[10px] bg-[var(--surface-2)] p-[12px] font-mono text-[12.5px] text-[var(--text-2)]">
              {output}
            </pre>
          )}

          {status?.splitCandidates && (
            <section className="mb-[16px] rounded-[10px] border border-dashed border-[var(--brand)]/50 bg-[var(--brand-weak)]/30 p-[14px]">
              <div className="mb-[6px] text-[13px] font-[600] text-[var(--text-2)]">
                拆分候选(待确认)——审阅后点「确认拆分」才物化为 bd task
              </div>
              {status.splitCandidates.titles.map((t) => (
                <div key={t} className="font-mono text-[12.5px] text-[var(--text-2)]">{t}</div>
              ))}
            </section>
          )}

          <section className="mb-[16px] rounded-[10px] border border-[var(--border)] p-[14px]">
            <div className="mb-[10px] flex flex-wrap items-center gap-[8px]">
              <span className="text-[13px] font-[600] text-[var(--text-2)]">角色模型(epic 级)</span>
              {templates.map(([key, tpl]) => (
                <button
                  key={key}
                  type="button"
                  disabled={!!busy}
                  onClick={() => act("roles-apply", { roles: tpl.roles })}
                  className="rounded-[8px] border border-[var(--brand)]/40 bg-[var(--brand-weak)] px-[10px] py-[3px] text-[12.5px] font-[550] text-[var(--brand)] hover:bg-[var(--surface-3)] disabled:opacity-40"
                  title={Object.entries(tpl.roles).map(([r, c]) => `${r}=${c.provider}/${c.model}${c.effort ? `@${c.effort}` : ""}`).join(" ")}
                >
                  {tpl.label}
                </button>
              ))}
            </div>
            {ROLES.map((role) => (
              <RoleEditor
                key={role}
                role={role}
                current={status?.lane?.roles?.[role]}
                catalog={catalog}
                onSave={(provider, model, effort) => act("roles-set", { role, provider, model, effort })}
                busy={!!busy}
              />
            ))}
          </section>

          {status && status.children.length > 0 && (
            <section className="mb-[16px]">
              <div className="mb-[8px] text-[13px] font-[600] text-[var(--text-2)]">bd children</div>
              <div className="flex flex-wrap gap-[6px]">
                {status.children.map((c) => (
                  <span
                    key={c.id}
                    className={`rounded-[8px] px-[10px] py-[3px] font-mono text-[12.5px] ${
                      c.status === "closed" ? "bg-[#16a34a]/15 text-[#16a34a]" : "bg-[var(--surface-3)] text-[var(--text-2)]"
                    }`}
                    title={`${c.issue_type} ${c.title}`}
                  >
                    {c.id} {c.status}
                  </span>
                ))}
              </div>
            </section>
          )}

          {status && status.runs.length > 0 && (
            <section className="mb-[16px]">
              <div className="mb-[8px] text-[13px] font-[600] text-[var(--text-2)]">runs</div>
              <div className="max-h-[240px] overflow-auto rounded-[10px] border border-[var(--border)]">
                <table className="w-full text-[12.5px]">
                  <thead className="bg-[var(--surface-2)] text-[var(--text-3)]">
                    <tr>
                      <th className="p-[8px] text-left font-[550]">run</th>
                      <th className="p-[8px] text-left font-[550]">role</th>
                      <th className="p-[8px] text-left font-[550]">状态</th>
                      <th className="p-[8px] text-left font-[550]">cacheRead</th>
                      <th className="p-[8px] text-left font-[550]">结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.runs.map((r) => (
                      <tr key={r.runId} className="border-t border-[var(--border)]">
                        <td className="p-[8px] font-mono">{r.runId.slice(0, 8)}</td>
                        <td className="p-[8px]">{r.role}</td>
                        <td className="p-[8px]">{r.status}</td>
                        <td className="p-[8px] font-mono">{r.audit?.usage?.cacheReadTokens ?? "-"}</td>
                        <td className="p-[8px]">
                          {r.roleResult
                            ? Object.entries(r.roleResult).slice(0, 2).map(([k, v]) => (
                                <span key={k} className="mr-[6px] text-[var(--text-3)]">
                                  {k}={typeof v === "string" ? v.slice(0, 28) : JSON.stringify(v)}
                                </span>
                              ))
                            : "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="flex items-center gap-[8px]">
            <input
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
              placeholder="自定义 prompt(run custom)"
              className="flex-1 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-[10px] py-[6px] text-[13px]"
            />
            {btn("自定义运行", "custom", { prompt: customPrompt }, !customPrompt.trim())}
          </div>
        </div>
      </div>
    </div>
  );
}
