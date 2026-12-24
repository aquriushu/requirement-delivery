import { FormEvent, useEffect, useRef, useState } from "react";
import { ProjectFlow, type FlowConfig } from "./ProjectFlow";

type Requirement = { id: number; title: string; status: string };
type StepRunItem = {
  id: number;
  step: string;
  attempt: number;
  status: "running" | "passed" | "failed" | "skipped" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
};

type RequirementDetail = {
  id: number;
  projectId?: number;
  projectName: string;
  title: string;
  status: string;
  prd: string;
  goal: string;
  reconState: string;
  reconDraft: string;
  reconError: string;
  clarifyState: string;
  clarifyError: string;
  decisionMode: string;
  developError: string;
  verifyError: string;
  deliveryError: string;
  autoState: string;
  autoStep: string;
  autoMessage: string;
  stepRuns: StepRunItem[];
  steps: string[];
};

const AUTO_STEP_LABELS: Record<string, string> = {
  recon: "摸底",
  clarify: "澄清",
  spec: "生成规格",
  plan: "生成方案",
  develop: "开发",
  compile: "编译",
  unit: "单元测试",
  integration: "集成测试",
  localstart: "本地启动验证",
  verify: "本地验证",
  push: "推送 feature",
  review: "检查",
  merge: "等待合入",
  deploy: "部署",
  live: "真机验证",
  done: "完成",
};

/** 人工参与的步骤，不显示系统耗时。 */
const MANUAL_STEPS = new Set(["立项", "检查", "等待合入", "部署", "真机验证", "完成"]);

/** 开发之后的验证步骤，各有独立结果卡。 */
const VERIFY_STEP_NAMES = ["编译", "单元测试", "集成测试", "本地启动验证"];

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

type StepAggregate = {
  status: "passed" | "failed" | "skipped" | "running" | "interrupted" | "none";
  attempts: number;
  totalMs: number;
};

/** 按步骤聚合 stepRuns：状态取最后一条，耗时累加。 */
function aggregateRuns(runs: StepRunItem[]): Record<string, StepAggregate> {
  const map: Record<string, StepAggregate> = {};
  for (const run of runs) {
    const current = map[run.step] ?? { status: "none", attempts: 0, totalMs: 0 };
    current.attempts += 1;
    current.totalMs += run.durationMs ?? 0;
    // 最后一条决定状态
    current.status = run.status;
    map[run.step] = current;
  }
  return map;
}

function autoStepLabel(step: string): string {
  return AUTO_STEP_LABELS[step] ?? (step || "执行");
}

type QuestionOption = { text: string; sub: string; recommended: boolean };

type QuestionItem = {
  id: number;
  seq: number;
  title: string;
  question: string;
  why: string;
  recommendation: string | null;
  answer: string | null;
  authority: string;
  status: string;
  options: QuestionOption[];
};

type ReviewItem = {
  id: number;
  result: string;
  note: string;
  createdAt: string;
};

type EvidenceItem = {
  id: number;
  kind: string;
  title: string;
  result: string;
  detail: string;
  createdAt: string;
};

type ExecutorOption = { id: string; label: string; installed: boolean };
type ProjectConfigView = {
  id: number;
  name: string;
  path: string;
  isGit: boolean;
  branches: string[];
  config: Record<string, string>;
  sources: Record<string, "saved" | "workflow" | "default" | "missing">;
  missing: string[];
  ready: boolean;
};
type ConfigFieldMeta = { key: string; label: string; kind: "text" | "branch" | "merge"; hint: string };

const CONFIG_FIELDS: ConfigFieldMeta[] = [
  { key: "baselineBranch", label: "基线分支", kind: "branch", hint: "从哪条分支切 feature，建工作目录只用它" },
  { key: "verifyBranch", label: "验证分支", kind: "branch", hint: "feature 合入到哪条分支做验收" },
  { key: "mergeMode", label: "合并方式", kind: "merge", hint: "直接 merge，还是必须提 MR" },
  { key: "remoteUrl", label: "远程仓库地址", kind: "text", hint: "推送 feature 用的 origin" },
  { key: "releasePath", label: "发版路径", kind: "text", hint: "哪条分支合到哪条分支，要不要打 tag" },
  { key: "featurePattern", label: "feature 命名规则", kind: "text", hint: "默认 feature/<需求id>" },
  { key: "commitTemplate", label: "提交信息模板", kind: "text", hint: "占位符：{author} {ticket} {type} {title} {id}" },
  { key: "commitAuthor", label: "提交人姓名", kind: "text", hint: "默认取项目 git config user.name" },
  { key: "commitTypeFeature", label: "需求开发类型", kind: "text", hint: "需求开发用的 type，默认 feat" },
  { key: "commitTypeFix", label: "Bug 修复类型", kind: "text", hint: "Bug 修复用的 type，默认 fix" },
  { key: "commitTypeNoPrd", label: "无 PRD 小改动类型", kind: "text", hint: "无 PRD 小改动用的 type，默认 chore" },
  { key: "commitAllowedTypes", label: "允许的提交类型", kind: "text", hint: "逗号分隔，校验时限定 type" },
  { key: "verifyTimeoutMinutes", label: "验证命令超时（分钟）", kind: "text", hint: "每条推送前必跑命令最多跑多久，默认 60" },
  { key: "agentTimeoutMinutes", label: "开发 AI 超时（分钟）", kind: "text", hint: "开发和修复 AI 单次最多跑多久，默认 60" },
  { key: "verifyCommands", label: "推送前必跑命令", kind: "text", hint: "一行一条，本地验证按顺序跑" },
  { key: "allowLocalStart", label: "能否本地启动", kind: "text", hint: "填「能」或「不能」" },
  { key: "startCommand", label: "启动命令", kind: "text", hint: "端口用 {port} 占位" },
  { key: "deployPipeline", label: "部署 pipeline", kind: "text", hint: "自动部署用的 pipeline 名" },
];
type UpdateCommit = { hash: string; subject: string };

type UpdateStatus = {
  supported: boolean;
  state: "idle" | "running" | "done" | "error";
  step: string;
  message: string;
  beforeCommit: string;
  afterCommit: string;
  currentCommit: string;
  completedAt: string;
  commits: UpdateCommit[];
  commitTotal: number;
  changedFiles: number;
  insertions: number;
  deletions: number;
};

type DecisionItem = {
  id: number;
  title: string;
  decision: string;
  reason: string;
  authority: string;
  source: string | null;
};

type DecisionModeOption = { id: string; label: string; rule: string };
type Project = { id: number; name: string; path: string; requirements: Requirement[] };
type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "rdw-theme";

function getInitialTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function getFolderName(pathText: string): string {
  const parts = pathText.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? pathText;
}

function getStatusTone(status: string): string {
  if (status === "立项") return "init";
  if (status === "澄清" || status === "澄清中") return "clarify";
  if (status === "完成") return "done";
  return "discover";
}

const BRANCH_HINT = "这里要填分支名，不是仓库地址。例如 test 或 master。";

/** 和前端输入框共用：像仓库地址、含空白或明显不是分支名都算非法。 */
function isInvalidBranchName(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (/\s/.test(text)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) return true;
  if (/^git@/i.test(text)) return true;
  if (/\.git$/i.test(text)) return true;
  if (text.includes("@") && text.includes(":")) return true;
  // 反斜杠不是分支名的一部分；斜杠是合法的（feature/xxx、release/1.0）
  if (text.includes("\\")) return true;
  return false;
}

const COMMIT_DEFAULTS: Record<string, string> = {
  commitTemplate: "[{author}] #{ticket} {type}: {title}",
  commitTypeFeature: "feat",
  commitTypeFix: "fix",
  commitTypeNoPrd: "chore",
  commitAllowedTypes: "feat,fix,refactor,chore,docs,test,style",
};

function resolvePreviewAuthor(config: Record<string, string> | undefined): string {
  const configured = (config?.commitAuthor ?? "").trim();
  return configured || "N/A";
}

function typeForKindPreview(kind: "feature" | "bugfix" | "no_prd", config: Record<string, string> | undefined): string {
  if (kind === "bugfix") return (config?.commitTypeFix ?? "").trim() || "fix";
  if (kind === "no_prd") return (config?.commitTypeNoPrd ?? "").trim() || "chore";
  return (config?.commitTypeFeature ?? "").trim() || "feat";
}

/** 前端预览：和后端 renderCommitMessage 保持一致的替换规则。 */
function previewCommitMessage(input: {
  config: Record<string, string> | undefined;
  kind: "feature" | "bugfix" | "no_prd";
  ticket: string;
  title: string;
  idLabel: string;
}): string {
  const template = (input.config?.commitTemplate ?? "").trim() || COMMIT_DEFAULTS.commitTemplate;
  const values: Record<string, string> = {
    author: resolvePreviewAuthor(input.config),
    ticket: input.ticket.trim() || "N/A",
    type: typeForKindPreview(input.kind, input.config),
    title: input.title.trim() || "需求标题",
    id: input.idLabel,
  };
  return template
    .replace(/\{(author|ticket|type|title|id)\}/g, (_m, key: string) => values[key] ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function updateStepLabel(step: string): string {
  if (step === "pull") return "拉取代码...";
  if (step === "install") return "安装依赖...";
  if (step === "build") return "构建前端...";
  if (step === "restart") return "重启服务...";
  return "更新中...";
}

const UPDATE_STEPS: { key: string; label: string }[] = [
  { key: "pull", label: "拉取代码" },
  { key: "install", label: "安装依赖" },
  { key: "build", label: "构建前端" },
  { key: "restart", label: "重启服务" },
];

const UPDATE_BANNER_KEY = "rdw-update-banner";

type UpdateBanner = { commit: string; count: number };

function stepState(current: string, key: string): "done" | "active" | "todo" {
  const currentIndex = UPDATE_STEPS.findIndex((item) => item.key === current);
  const index = UPDATE_STEPS.findIndex((item) => item.key === key);
  if (currentIndex < 0) return "todo";
  if (index < currentIndex) return "done";
  if (index === currentIndex) return "active";
  return "todo";
}

function shortCommit(value: string): string {
  return value ? value.slice(0, 7) : "";
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: string };
    return body.message ?? "请求失败";
  } catch {
    return "请求失败";
  }
}

/** 推送之后的交付/证据操作区，按步骤显示对应按钮。 */
function DeliveryPanel(props: {
  detail: RequirementDetail;
  evidences: EvidenceItem[];
  deliveryNote: string;
  setDeliveryNote: (value: string) => void;
  deliveryRunning: boolean;
  evidenceTitle: string;
  setEvidenceTitle: (value: string) => void;
  evidenceResult: "pass" | "fail" | "manual";
  setEvidenceResult: (value: "pass" | "fail" | "manual") => void;
  evidenceDetail: string;
  setEvidenceDetail: (value: string) => void;
  onAction: (action: string, body?: Record<string, unknown> | null) => void;
  onSubmitEvidence: () => void;
  shownStep: string;
}) {
  const { detail, shownStep } = props;
  const canPush = detail.status === "推送";
  const canMerge = detail.status === "等待合入";
  const canDeploy = detail.status === "部署";
  const canLive = detail.status === "真机验证";
  const canComplete = detail.status === "真机验证";

  return (
    <section className="rdw-doc" aria-label="交付与证据">
      <div className="rdw-doc-section-head">
        <span>{shownStep}</span>
        <span className="rdw-hint">推送、合入、部署和真机验证的证据都在这里</span>
      </div>

      <div className="rdw-doc-actions">
        <button
          type="button"
          className="rdw-btn-primary"
          disabled={props.deliveryRunning || !canPush}
          onClick={() => props.onAction("push")}
        >
          推送 feature 分支
        </button>
        <button
          type="button"
          className="rdw-btn-secondary"
          disabled={props.deliveryRunning || !canMerge}
          onClick={() => props.onAction("merge", {})}
        >
          合入验证分支
        </button>
        <button
          type="button"
          className="rdw-btn-secondary"
          disabled={props.deliveryRunning || !canDeploy}
          onClick={() => props.onAction("deploy", { deployed: true })}
        >
          确认已部署
        </button>
        <button
          type="button"
          className="rdw-btn-secondary"
          disabled={props.deliveryRunning || !canComplete}
          onClick={() => props.onAction("complete", {})}
        >
          完成需求
        </button>
        <button
          type="button"
          className="rdw-btn-secondary"
          disabled={props.deliveryRunning || !canLive}
          onClick={() => props.onAction("reopen", { note: props.deliveryNote || "真机验证未通过" })}
        >
          退回开发
        </button>
      </div>

      <label className="rdw-qmeta">
        <span className="rdw-qmeta-label">说明</span>
        <textarea
          className="rdw-textarea"
          value={props.deliveryNote}
          onChange={(event) => props.setDeliveryNote(event.target.value)}
          placeholder="确认部署或退回开发时可填写说明（退回必填）"
        />
      </label>

      <div className="rdw-doc-section-head">
        <span>真机验证证据（{props.evidences.length} 条）</span>
      </div>
      <div className="rdw-doc-actions">
        <input
          type="text"
          className="rdw-input"
          value={props.evidenceTitle}
          onChange={(event) => props.setEvidenceTitle(event.target.value)}
          placeholder="验收项，例如：登录接口返回 200"
        />
        <select
          className="rdw-select"
          value={props.evidenceResult}
          onChange={(event) => props.setEvidenceResult(event.target.value as "pass" | "fail" | "manual")}
        >
          <option value="pass">通过</option>
          <option value="fail">失败</option>
          <option value="manual">人工确认</option>
        </select>
        <button
          type="button"
          className="rdw-btn-secondary"
          disabled={props.deliveryRunning}
          onClick={props.onSubmitEvidence}
        >
          添加证据
        </button>
      </div>
      <textarea
        className="rdw-textarea"
        value={props.evidenceDetail}
        onChange={(event) => props.setEvidenceDetail(event.target.value)}
        placeholder="实际数据、截图路径等"
      />
      {props.evidences.length > 0 ? (
        <div className="rdw-qlist">
          {props.evidences.map((item) => (
            <article key={item.id} className="rdw-qcard">
              <div className="rdw-qhead">
                <span className="rdw-qtitle">{item.title}</span>
                <span className="rdw-badge">{item.result}</span>
              </div>
              {item.detail ? <div className="rdw-qbody">{item.detail}</div> : null}
            </article>
          ))}
        </div>
      ) : null}

      {detail.deliveryError ? (
        <span className="rdw-inline-error">交付提示：{detail.deliveryError}</span>
      ) : null}
    </section>
  );
}

export function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme);
  const [projects, setProjects] = useState<Project[]>([]);
  const [collapsedIds, setCollapsedIds] = useState<Record<number, boolean>>({});
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(null);
  const [selectedReqId, setSelectedReqId] = useState<number | null>(null);
  const [detail, setDetail] = useState<RequirementDetail | null>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);

  // Open Project modal state
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [projectModalError, setProjectModalError] = useState("");
  const [projectSubmitting, setProjectSubmitting] = useState(false);

  // Create Requirement modal state
  const [reqModalOpen, setReqModalOpen] = useState(false);
  const [reqProjectId, setReqProjectId] = useState<number | "">("");
  const [reqTitle, setReqTitle] = useState("");
  const [reqMode, setReqMode] = useState<"prd" | "goal">("prd");
  const [reqPrd, setReqPrd] = useState("");
  const [reqGoal, setReqGoal] = useState("");
  const [reqKind, setReqKind] = useState<"feature" | "bugfix" | "no_prd">("feature");
  const [reqTicket, setReqTicket] = useState("");
  const [reqConfig, setReqConfig] = useState<ProjectConfigView | null>(null);
  const [reqModalError, setReqModalError] = useState("");
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reconRunning, setReconRunning] = useState(false);
  const [clarifyRunning, setClarifyRunning] = useState(false);
  const [questions, setQuestions] = useState<QuestionItem[]>([]);
  const [decisions, setDecisions] = useState<DecisionItem[]>([]);
  const [answerDrafts, setAnswerDrafts] = useState<Record<number, string>>({});
  const [pendingChoices, setPendingChoices] = useState<Record<number, string>>({});
  const [otherTexts, setOtherTexts] = useState<Record<number, string>>({});
  const [modes, setModes] = useState<DecisionModeOption[]>([]);
  const [activeTab, setActiveTab] = useState<"doc" | "questions" | "decisions" | "spec" | "plan" | "review" | "evidence">("doc");
  // 顶部 16 步流程条：当前查看的步骤
  const [viewStep, setViewStep] = useState("");
  const [statsOpen, setStatsOpen] = useState(false);
  const [stats, setStats] = useState<{ step: string; runs: number; avgMs: number; maxMs: number }[]>([]);
  const [suggestions, setSuggestions] = useState<
    { field: string; label: string; value: string; source: string }[]
  >([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestDraft, setSuggestDraft] = useState<Record<string, string>>({});
  const [spec, setSpec] = useState<{ content: string; revision: number } | null>(null);
  const [specRunning, setSpecRunning] = useState(false);
  const [plan, setPlan] = useState<{ content: string; revision: number } | null>(null);
  const [planRunning, setPlanRunning] = useState(false);
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [reviewNote, setReviewNote] = useState("");
  const [reviewRunning, setReviewRunning] = useState(false);
  const [developRunning, setDevelopRunning] = useState(false);
  const [verifyRunning, setVerifyRunning] = useState(false);
  const [deliveryRunning, setDeliveryRunning] = useState(false);
  const [deleteRunning, setDeleteRunning] = useState(false);
  const [evidences, setEvidences] = useState<EvidenceItem[]>([]);
  const [evidenceTitle, setEvidenceTitle] = useState("");
  const [evidenceResult, setEvidenceResult] = useState<"pass" | "fail" | "manual">("pass");
  const [evidenceDetail, setEvidenceDetail] = useState("");
  const [deliveryNote, setDeliveryNote] = useState("");
  const [executors, setExecutors] = useState<ExecutorOption[]>([]);
  const [executorId, setExecutorId] = useState("cursor");
  const [updateSupported, setUpdateSupported] = useState(false);
  const [projectConfigView, setProjectConfigView] = useState<ProjectConfigView | null>(null);
  const [editingField, setEditingField] = useState("");
  const [editValue, setEditValue] = useState("");
  const [configError, setConfigError] = useState("");
  const [configSaving, setConfigSaving] = useState(false);
  const [optionalOpen, setOptionalOpen] = useState(false);
  // 项目接入弹窗
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupProjectId, setSetupProjectId] = useState<number | null>(null);
  const [setupView, setSetupView] = useState<ProjectConfigView | null>(null);
  const [setupBaseline, setSetupBaseline] = useState("");
  const [setupVerify, setSetupVerify] = useState("");
  const [setupRelease, setSetupRelease] = useState("");
  const [setupError, setSetupError] = useState("");
  const [setupSaving, setSetupSaving] = useState(false);
  const configRequestRef = useRef(0);
  const setupDismissedRef = useRef<Set<number>>(new Set());
  const baselineInputRef = useRef<HTMLInputElement | null>(null);
  const verifyInputRef = useRef<HTMLInputElement | null>(null);
  const [updating, setUpdating] = useState(false);
  const [updateStep, setUpdateStep] = useState("");
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateStatus | null>(null);
  /** 本页面会话内更新到新版本、还没点「刷新页面」的结果。 */
  const [pendingRefresh, setPendingRefresh] = useState<UpdateStatus | null>(null);
  const [currentCommit, setCurrentCommit] = useState("");
  const [updateBanner, setUpdateBanner] = useState<UpdateBanner | null>(null);
  const [updateErrorText, setUpdateErrorText] = useState("");
  const updateLockRef = useRef(false);
  const updateTimerRef = useRef<number | null>(null);
  const updatePanelRef = useRef<HTMLDivElement | null>(null);

  function showToast(message: string) {
    setToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast("");
    }, 2400);
  }

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setProjectModalOpen(false);
        setReqModalOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 自动执行中每 1.5 秒刷新详情和相关面板
  useEffect(() => {
    if (!detail || detail.autoState !== "running" || selectedReqId === null) return;
    const timer = window.setInterval(() => {
      const id = selectedReqId;
      void (async () => {
        try {
          const response = await fetch(`/api/requirements/${id}`);
          if (response.ok) setDetail((await response.json()) as RequirementDetail);
          await loadQuestions(id);
          await loadSpec(id);
          await loadPlan(id);
          await loadReviews(id);
          await loadEvidences(id);
          await fetchBoard();
        } catch {
          // 轮询失败下次再试
        }
      })();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [detail?.autoState, selectedReqId]);

  async function runAuto(id: number, projId?: number) {
    setError("");
    try {
      const response = await fetch(`/api/requirements/${id}/auto`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
    } catch {
      setError("网络错误，无法继续自动执行。");
    }
  }

  async function handleDeleteRequirement() {
    if (!detail || deleteRunning) return;
    const confirmed = window.confirm(
      `确定删除需求「${detail.title}」吗？\n会删除需求记录、本地工作目录和过程文件，以及远程 feature/${detail.id} 分支（若存在），不可恢复。`,
    );
    if (!confirmed) return;
    const target = detail;
    setError("");
    setDeleteRunning(true);
    try {
      const response = await fetch(`/api/requirements/${target.id}`, { method: "DELETE" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      // 立即清空详情并刷新列表，不等手动刷新
      setDetail(null);
      setSelectedReqId(null);
      setQuestions([]);
      setDecisions([]);
      setSpec(null);
      setPlan(null);
      setReviews([]);
      setEvidences([]);
      setAnswerDrafts({});
      setPendingChoices({});
      setOtherTexts({});
      await fetchBoard();
      if (target.projectId) {
        setSelectedProjectId(target.projectId);
        void loadProjectConfig(target.projectId);
      }
      showToast(`已删除需求「${target.title}」`);
    } catch {
      setError("网络错误，删除失败。");
    } finally {
      setDeleteRunning(false);
    }
  }

  async function fetchBoard(): Promise<Project[]> {
    const response = await fetch("/api/board");
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    const data = (await response.json()) as Project[];
    setProjects(data);
    return data;
  }

  async function openRequirement(id: number, projId?: number) {
    setError("");
    setSelectedReqId(id);
    if (projId !== undefined) {
      setSelectedProjectId(projId);
    }
    const response = await fetch(`/api/requirements/${id}`);
    if (!response.ok) {
      setError(await readError(response));
      return;
    }
    setDetail((await response.json()) as RequirementDetail);
    await loadQuestions(id);
    await loadSpec(id);
    await loadPlan(id);
    await loadReviews(id);
    await loadEvidences(id);
  }

  async function loadSpec(id: number) {
    const response = await fetch(`/api/requirements/${id}/documents/spec`);
    if (!response.ok) return;
    const data = (await response.json()) as {
      document: { content: string; revision: number } | null;
    };
    setSpec(data.document);
  }

  async function runSpec(id: number, projId?: number) {
    setError("");
    setSpecRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/spec`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      setActiveTab("spec");
      showToast("规格已生成");
    } catch {
      setError("网络错误，生成规格失败。");
    } finally {
      setSpecRunning(false);
    }
  }

  async function loadPlan(id: number) {
    const response = await fetch(`/api/requirements/${id}/documents/plan`);
    if (!response.ok) return;
    const data = (await response.json()) as {
      document: { content: string; revision: number } | null;
    };
    setPlan(data.document);
  }

  async function runPlan(id: number, projId?: number) {
    setError("");
    setPlanRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/plan`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      setActiveTab("plan");
      showToast("方案已生成");
    } catch {
      setError("网络错误，生成方案失败。");
    } finally {
      setPlanRunning(false);
    }
  }

  async function loadReviews(id: number) {
    const response = await fetch(`/api/requirements/${id}/reviews`);
    if (!response.ok) return;
    const data = (await response.json()) as { reviews: ReviewItem[] };
    setReviews(data.reviews);
  }

  async function submitReview(id: number, result: "pass" | "reject_spec" | "reject_plan", projId?: number) {
    setError("");
    setReviewRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result, note: reviewNote }),
      });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      setReviewNote("");
      await openRequirement(id, projId);
      await fetchBoard();
      showToast(result === "pass" ? "检查通过，已自动继续执行" : "已打回");
    } catch {
      setError("网络错误，检查没有提交。");
    } finally {
      setReviewRunning(false);
    }
  }

  async function runDevelop(id: number, projId?: number) {
    setError("");
    setDevelopRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/develop`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      showToast("开发改在工作目录里，还没提交");
    } catch {
      setError("网络错误，开发失败。");
    } finally {
      setDevelopRunning(false);
    }
  }

  async function runVerify(id: number, projId?: number) {
    setError("");
    setVerifyRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/verify`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        await openRequirement(id, projId);
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      showToast("本地验证通过。还没推送");
    } catch {
      setError("网络错误，本地验证失败。");
    } finally {
      setVerifyRunning(false);
    }
  }

  async function loadEvidences(id: number) {
    const response = await fetch(`/api/requirements/${id}/evidences`);
    if (!response.ok) return;
    const data = (await response.json()) as { evidences: EvidenceItem[] };
    setEvidences(data.evidences);
  }

  async function runDeliveryAction(
    id: number,
    path: string,
    body: Record<string, unknown> | null,
    toastMessage: string,
    projId?: number,
  ) {
    setError("");
    setDeliveryRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/${path}`, {
        method: "POST",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        setError(await readError(response));
        await openRequirement(id, projId);
        return;
      }
      setDeliveryNote("");
      await openRequirement(id, projId);
      await fetchBoard();
      showToast(toastMessage);
    } catch {
      setError("网络错误，操作失败。");
    } finally {
      setDeliveryRunning(false);
    }
  }

  async function submitEvidence(id: number, projId?: number) {
    if (!evidenceTitle.trim()) {
      setError("请填写验收项标题");
      return;
    }
    await runDeliveryAction(
      id,
      "evidences",
      { title: evidenceTitle, result: evidenceResult, detail: evidenceDetail },
      "证据已记录",
      projId,
    );
    setEvidenceTitle("");
    setEvidenceDetail("");
  }

  async function loadQuestions(id: number) {
    const response = await fetch(`/api/requirements/${id}/questions`);
    if (!response.ok) return;
    const data = (await response.json()) as { questions: QuestionItem[]; decisions: DecisionItem[] };
    setQuestions(data.questions);
    setDecisions(data.decisions);
    setAnswerDrafts((prev) => {
      const next = { ...prev };
      for (const item of data.questions) {
        if (next[item.id] === undefined) next[item.id] = item.answer ?? item.recommendation ?? "";
      }
      return next;
    });
  }

  async function runClarify(id: number, projId?: number) {
    setError("");
    setClarifyRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/clarify`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      setActiveTab("questions");
      showToast("澄清完成，请回答问题");
    } catch {
      setError("网络错误，澄清失败。");
    } finally {
      setClarifyRunning(false);
    }
  }

  /** 每题当前的答案：已选的选项文案，或“其他”里自己填的内容。 */
  function answerFor(item: QuestionItem): string {
    const choice = pendingChoices[item.id];
    if (choice === "__other__") return (otherTexts[item.id] ?? "").trim();
    if (choice) return choice;
    return (item.answer ?? "").trim();
  }

  /** 选项列表：旧问题没有 options 时用 recommendation 兜底，最后固定加「其他」。 */
  function optionsFor(item: QuestionItem): QuestionOption[] {
    if (item.options && item.options.length > 0) return item.options;
    const rec = (item.recommendation ?? "").trim();
    if (!rec) return [];
    return [{ text: rec, sub: "AI 建议", recommended: true }];
  }

  async function submitAllAnswers() {
    if (!detail) return;
    const answers: { id: number; answer: string }[] = [];
    const missing: number[] = [];
    for (const item of questions) {
      const value = answerFor(item);
      if (!value) {
        missing.push(item.id);
        continue;
      }
      if (value !== (item.answer ?? "").trim()) answers.push({ id: item.id, answer: value });
    }
    if (missing.length > 0) {
      setError(`还有 ${missing.length} 个问题没有回答。`);
      return;
    }
    if (answers.length === 0) {
      showToast("没有新的回答需要提交");
      return;
    }
    setError("");
    try {
      const response = await fetch("/api/questions/answers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      setPendingChoices({});
      setOtherTexts({});
      await openRequirement(detail.id, detail.projectId);
      await fetchBoard();
      showToast("已提交全部回答");
    } catch {
      setError("网络错误，提交回答失败。");
    }
  }

  async function changeDecisionMode(requirementId: number, mode: string) {
    const response = await fetch(`/api/requirements/${requirementId}/decision-mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    if (!response.ok) {
      setError(await readError(response));
      return;
    }
    setDetail((prev) => (prev ? { ...prev, decisionMode: mode } : prev));
  }

  async function runRecon(id: number, projId?: number) {
    setError("");
    setReconRunning(true);
    try {
      const response = await fetch(`/api/requirements/${id}/recon`, { method: "POST" });
      if (!response.ok) {
        setError(await readError(response));
        return;
      }
      await openRequirement(id, projId);
      await fetchBoard();
      showToast("摸底完成，已生成 PRD 草稿");
    } catch {
      setError("网络错误，摸底失败。");
    } finally {
      setReconRunning(false);
    }
  }

  useEffect(() => {
    fetch("/api/decision-modes")
      .then(async (response) => {
        if (response.ok) setModes((await response.json()) as DecisionModeOption[]);
      })
      .catch(() => undefined);

    fetch("/api/executors")
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as { selected: string; executors: ExecutorOption[] };
        setExecutors(data.executors);
        setExecutorId(data.selected);
      })
      .catch(() => undefined);

    fetch("/api/update/status", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as UpdateStatus;
        setUpdateSupported(Boolean(data.supported));
        setCurrentCommit(shortCommit(data.currentCommit || data.afterCommit));
        // 只恢复「更新中」；done/error 属于历史记录，不当作本页面的结果
        if (data.supported && data.state === "running") {
          updateLockRef.current = true;
          setUpdating(true);
          setUpdateStep(data.step || "pull");
          setUpdateOpen(true);
          scheduleUpdatePoll();
        }
      })
      .catch(() => undefined);

    try {
      const saved = sessionStorage.getItem(UPDATE_BANNER_KEY);
      if (saved) {
        sessionStorage.removeItem(UPDATE_BANNER_KEY);
        setUpdateBanner(JSON.parse(saved) as UpdateBanner);
      }
    } catch {
      // 忽略存储异常
    }

    fetchBoard()
      .then((data) => {
        for (const project of data) {
          if (project.requirements.length > 0) {
            void openRequirement(project.requirements[0].id, project.id);
            return;
          }
        }
        if (data.length > 0) {
          setSelectedProjectId(data[0].id);
          void loadProjectConfig(data[0].id, { openSetupIfNotReady: true });
        }
      })
      .catch((reason: Error) => setError(reason.message));

    return () => {
      if (updateTimerRef.current !== null) {
        window.clearTimeout(updateTimerRef.current);
      }
    };
  }, []);

  function scheduleUpdatePoll() {
    if (updateTimerRef.current !== null) {
      window.clearTimeout(updateTimerRef.current);
    }
    updateTimerRef.current = window.setTimeout(() => {
      void pollUpdateOnce();
    }, 800);
  }

  async function pollUpdateOnce() {
    try {
      const response = await fetch("/api/update/status", { cache: "no-store" });
      if (!response.ok) {
        setUpdateStep("restart");
        scheduleUpdatePoll();
        return;
      }
      const data = (await response.json()) as UpdateStatus;
      setCurrentCommit(shortCommit(data.currentCommit || data.afterCommit || currentCommit));
      if (data.state === "running") {
        setUpdateStep(data.step || "pull");
        scheduleUpdatePoll();
        return;
      }
      updateLockRef.current = false;
      setUpdating(false);
      setUpdateStep("");
      setUpdateResult(data);
      if (data.state === "done" && data.beforeCommit && data.afterCommit && data.beforeCommit !== data.afterCommit) {
        // 只有真的更新到了新版本才留「待刷新」结果
        setPendingRefresh(data);
        setUpdateOpen(true);
        return;
      }
      if (data.state === "done") {
        setPendingRefresh(null);
        setUpdateOpen(true);
        return;
      }
      if (data.state === "error") {
        setUpdateOpen(true);
      }
    } catch {
      // 服务重启期间接口连不上是正常的，继续等恢复
      setUpdateStep("restart");
      try {
        await fetch("/api/runtime", { cache: "no-store" });
      } catch {
        // 还没起来
      }
      scheduleUpdatePoll();
    }
  }

  function rememberBanner(status: UpdateStatus) {
    const banner: UpdateBanner = {
      commit: shortCommit(status.afterCommit || status.currentCommit),
      count: status.commitTotal || status.commits.length,
    };
    try {
      sessionStorage.setItem(UPDATE_BANNER_KEY, JSON.stringify(banner));
    } catch {
      // 忽略存储异常
    }
  }

  function reloadToNewVersion() {
    const target = pendingRefresh ?? updateResult;
    if (target) rememberBanner(target);
    window.location.reload();
  }

  function reopenResult() {
    if (!pendingRefresh) return;
    setUpdateResult(pendingRefresh);
    setUpdateOpen(true);
  }

  function closeUpdatePanel() {
    setUpdateOpen(false);
    // 已是最新或失败关掉后，下次点更新要重新检查，不保留旧结果
    if (!pendingRefresh) setUpdateResult(null);
  }

  async function handleUpdate() {
    if (updateLockRef.current || updating) return;
    updateLockRef.current = true;
    setUpdating(true);
    setUpdateStep("pull");
    setUpdateOpen(true);
    setUpdateResult(null);
    setPendingRefresh(null);
    setUpdateErrorText("");
    try {
      const response = await fetch("/api/update", { method: "POST" });
      if (!response.ok) {
        const message = await readError(response);
        updateLockRef.current = false;
        setUpdating(false);
        setUpdateStep("");
        setUpdateErrorText(message);
        setUpdateResult({
          supported: true,
          state: "error",
          step: "check",
          message,
          beforeCommit: "",
          afterCommit: "",
          currentCommit,
          completedAt: "",
          commits: [],
          commitTotal: 0,
          changedFiles: 0,
          insertions: 0,
          deletions: 0,
        });
        return;
      }
      scheduleUpdatePoll();
    } catch {
      updateLockRef.current = false;
      setUpdating(false);
      setUpdateStep("");
      setUpdateErrorText("网络错误，无法启动更新。");
      setUpdateResult({
        supported: true,
        state: "error",
        step: "check",
        message: "网络错误，无法启动更新。",
        beforeCommit: "",
        afterCommit: "",
        currentCommit,
        completedAt: "",
        commits: [],
        commitTotal: 0,
        changedFiles: 0,
        insertions: 0,
        deletions: 0,
      });
    }
  }

  function toggleUpdatePanel() {
    if (!updateSupported) return;
    if (updateOpen) {
      closeUpdatePanel();
      return;
    }
    if (updating) {
      setUpdateOpen(true);
      return;
    }
    if (pendingRefresh) {
      // 本页面还有待刷新的新版本，重新展开它
      setUpdateResult(pendingRefresh);
      setUpdateOpen(true);
      return;
    }
    // 其他情况一律发起一次新检查
    setUpdateResult(null);
    void handleUpdate();
  }

  const latestDone = updateResult?.state === "done" ? updateResult : null;
  // 只有本页面会话里真的更新到新版本、还没刷新，才算有「待刷新结果」
  const hasNewVersion = Boolean(
    pendingRefresh &&
      latestDone &&
      pendingRefresh.beforeCommit &&
      pendingRefresh.afterCommit &&
      pendingRefresh.beforeCommit !== pendingRefresh.afterCommit &&
      latestDone.afterCommit === pendingRefresh.afterCommit,
  );
  const updateFailed = updateResult?.state === "error";

  async function chooseExecutor(id: string) {
    const previous = executorId;
    setExecutorId(id);
    try {
      const response = await fetch("/api/executors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        setExecutorId(previous);
        setError(await readError(response));
        return;
      }
      const data = (await response.json()) as { selected: string; executors: ExecutorOption[] };
      setExecutors(data.executors);
      setExecutorId(data.selected);
    } catch {
      setExecutorId(previous);
      setError("网络错误，切换执行器失败。");
    }
  }

  function openProjectModal() {
    setError("");
    setProjectModalError("");
    setProjectName("");
    setProjectPath("");
    setProjectModalOpen(true);
  }

  async function pickLocalFolder() {
    setProjectModalError("");
    const response = await fetch("/api/projects/pick", { method: "POST" });
    if (!response.ok) {
      setProjectModalError(await readError(response));
      return;
    }
    const body = (await response.json()) as { path: string };
    setProjectPath(body.path);
    if (!projectName.trim()) {
      setProjectName(getFolderName(body.path));
    }
  }

  async function handleAddProject(event: FormEvent) {
    event.preventDefault();
    setProjectModalError("");
    const targetPath = projectPath.trim();
    const targetName = projectName.trim() || getFolderName(targetPath);

    if (!targetPath) {
      setProjectModalError("请输入或选择本地目录路径。");
      return;
    }
    if (!targetName) {
      setProjectModalError("请输入项目名称。");
      return;
    }

    setProjectSubmitting(true);
    try {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: targetName, path: targetPath })
      });
      if (!response.ok) {
        setProjectModalError(await readError(response));
        return;
      }
      const created = (await response.json()) as { id: number; name: string; path: string };
      await fetchBoard();
      setProjectModalOpen(false);
      setSelectedProjectId(created.id);
      setSelectedReqId(null);
      setDetail(null);
      showToast(`已打开项目「${created.name}」`);
      // 新项目一律强制确认接入流程，同时清掉上一个项目的配置视图
      setProjectConfigView(null);
      setSetupOpen(false);
      setSetupView(null);
      setSetupProjectId(null);
      setupDismissedRef.current.delete(created.id);
      await loadProjectConfig(created.id, { forceSetup: true });
    } catch {
      setProjectModalError("网络错误，打开项目失败。");
    } finally {
      setProjectSubmitting(false);
    }
  }

  async function handleDeleteProject(project: Project) {
    if (!window.confirm(`确定从工作区移除项目「${project.name}」吗？（不会删除本地文件）`)) {
      return;
    }
    setError("");
    const response = await fetch(`/api/projects/${project.id}`, { method: "DELETE" });
    if (!response.ok) {
      setError(await readError(response));
      return;
    }
    const nextProjects = await fetchBoard();
    const stillHasSelectedReq =
      selectedReqId !== null &&
      nextProjects.some((p) => p.requirements.some((r) => r.id === selectedReqId));

    if (!stillHasSelectedReq) {
      setSelectedReqId(null);
      setDetail(null);
      if (selectedProjectId === project.id) {
        setSelectedProjectId(nextProjects[0]?.id ?? null);
      }
    }
    showToast(`已移除项目「${project.name}」`);
  }

  async function openReqModal(targetProjectId?: number) {
    setError("");
    setReqModalError("");
    const fallbackId: number | null = targetProjectId ?? selectedProjectId ?? projects[0]?.id ?? null;
    // 先确认这个项目的配置，未确认就去接入弹窗
    if (fallbackId !== null) {
      const id = fallbackId;
      let view = projectConfigView && projectConfigView.id === id ? projectConfigView : null;
      if (!view) {
        try {
          const response = await fetch(`/api/projects/${id}/config`);
          if (response.ok) view = (await response.json()) as ProjectConfigView;
        } catch {
          view = null;
        }
      }
      if (view) {
        setProjectConfigView(view);
        if (!view.ready) {
          openSetupModal(view);
          return;
        }
      }
    }
    setReqTitle("");
    setReqMode("prd");
    setReqPrd("");
    setReqGoal("");
    // 每次打开重置类型与卡号
    setReqKind("feature");
    setReqTicket("");
    setReqProjectId(fallbackId ?? "");
    if (fallbackId !== null) void loadReqConfig(fallbackId);
    setReqModalOpen(true);
  }

  /** 新建需求弹窗里切换项目时，重新加载该项目配置用于预览。 */
  async function loadReqConfig(id: number) {
    try {
      const response = await fetch(`/api/projects/${id}/config`);
      if (!response.ok) {
        setReqConfig(null);
        return;
      }
      setReqConfig((await response.json()) as ProjectConfigView);
    } catch {
      setReqConfig(null);
    }
  }

  async function handleAddRequirement(event: FormEvent) {
    event.preventDefault();
    setReqModalError("");
    if (reqProjectId === "") {
      setReqModalError("请选择所属项目。");
      return;
    }
    if (!reqTitle.trim()) {
      setReqModalError("请输入需求标题。");
      return;
    }
    // 无 PRD 的小改动只要求标题
    if (reqKind !== "no_prd") {
      if (reqMode === "prd" && !reqPrd.trim()) {
        setReqModalError("请输入 PRD 内容。");
        return;
      }
      if (reqMode === "goal" && !reqGoal.trim()) {
        setReqModalError("请填写一句话目标。");
        return;
      }
    }

    setReqSubmitting(true);
    try {
      const response = await fetch("/api/requirements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: reqProjectId,
          title: reqTitle.trim(),
          prd: reqMode === "prd" ? reqPrd.trim() : "",
          goal: reqMode === "goal" ? reqGoal.trim() : "",
          kind: reqKind,
          ticket: reqTicket.trim(),
        }),
      });
      if (!response.ok) {
        setReqModalError(await readError(response));
        return;
      }
      const created = (await response.json()) as { id: number; title: string; status: string };
      await fetchBoard();
      setCollapsedIds((prev) => ({ ...prev, [reqProjectId]: false }));
      setReqModalOpen(false);
      await openRequirement(created.id, Number(reqProjectId));
      showToast(`已创建需求「${created.title}」，自动开始执行`);
    } catch {
      setReqModalError("网络错误，创建需求失败。");
    } finally {
      setReqSubmitting(false);
    }
  }

  function toggleProjectCollapse(id: number) {
    setCollapsedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function selectProjectOverview(id: number) {
    setSelectedProjectId(id);
    setSelectedReqId(null);
    setDetail(null);
    // 切项目时先清掉上一个项目的配置和弹窗，避免串项目
    setProjectConfigView(null);
    setSetupOpen(false);
    setSetupView(null);
    setSetupProjectId(null);
    setEditingField("");
    setEditValue("");
    setConfigError("");
    void loadProjectConfig(id, { openSetupIfNotReady: true });
  }

  /** 只认最后一次请求，切换项目时旧响应直接丢弃。 */
  async function loadProjectConfig(
    id: number,
    options?: { openSetupIfNotReady?: boolean; forceSetup?: boolean },
  ) {
    const token = ++configRequestRef.current;
    try {
      const response = await fetch(`/api/projects/${id}/config`);
      if (token !== configRequestRef.current) return;
      if (!response.ok) {
        setProjectConfigView(null);
        return;
      }
      const data = (await response.json()) as ProjectConfigView;
      if (token !== configRequestRef.current) return;
      setProjectConfigView(data);
      if (options?.forceSetup) {
        openSetupModal(data);
        return;
      }
      if (options?.openSetupIfNotReady && !data.ready && !setupDismissedRef.current.has(id)) {
        openSetupModal(data);
      }
    } catch {
      if (token === configRequestRef.current) setProjectConfigView(null);
    }
  }

  function openSetupModal(view: ProjectConfigView) {
    setSetupView(view);
    setSetupProjectId(view.id);
    setSetupBaseline(view.config.baselineBranch ?? "");
    setSetupVerify(view.config.verifyBranch ?? "");
    setSetupRelease(view.config.releasePath ?? "");
    setSetupError("");
    setSetupOpen(true);
    setReqModalOpen(false);
  }

  function closeSetupModal(dismiss: boolean) {
    if (dismiss && setupProjectId !== null) {
      setupDismissedRef.current.add(setupProjectId);
    }
    setSetupOpen(false);
    setSetupError("");
  }

  async function submitSetup() {
    if (setupProjectId === null) return;
    if (baselineInvalid || verifyInvalid || !setupBaseline.trim() || !setupVerify.trim()) return;
    setSetupSaving(true);
    setSetupError("");
    try {
      const response = await fetch(`/api/projects/${setupProjectId}/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baselineBranch: setupBaseline.trim(),
          verifyBranch: setupVerify.trim(),
          releasePath: setupRelease.trim(),
        }),
      });
      if (!response.ok) {
        setSetupError(await readError(response));
        return;
      }
      const data = (await response.json()) as ProjectConfigView;
      setProjectConfigView(data);
      setSetupOpen(false);
      setSetupError("");
      showToast("项目接入完成");
    } catch {
      setSetupError("网络错误，保存失败。");
    } finally {
      setSetupSaving(false);
    }
  }

  function openConfigField(field: string) {
    setEditingField(field);
    setEditValue(String(projectConfigView?.config[field as keyof ProjectConfigView["config"]] ?? ""));
    setConfigError("");
  }

  async function saveConfigField(field: string, value: string) {
    if (!projectConfigView) return;
    setConfigSaving(true);
    setConfigError("");
    try {
      const response = await fetch(`/api/projects/${projectConfigView.id}/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: value }),
      });
      if (!response.ok) {
        setConfigError(await readError(response));
        return;
      }
      setProjectConfigView((await response.json()) as ProjectConfigView);
      setEditingField("");
      setEditValue("");
    } catch {
      setConfigError("网络错误，保存配置失败。");
    } finally {
      setConfigSaving(false);
    }
  }

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const detailProject = detail
    ? projects.find((p) => (detail.projectId ? p.id === detail.projectId : p.name === detail.projectName)) ?? null
    : null;

  const currentStepIndex = detail ? detail.steps.indexOf(detail.status) : -1;
  const pendingCount = questions.filter((item) => item.status !== "answered").length;
  const autoRunning = detail?.autoState === "running";
  const stepAggregates = aggregateRuns(detail?.stepRuns ?? []);
  const shownStep = viewStep || detail?.status || "";

  // 详情状态变化时自动跳到当前步骤
  useEffect(() => {
    if (detail?.status) setViewStep(detail.status);
  }, [detail?.status]);

  async function openStats(target: RequirementDetail) {
    setStatsOpen(true);
    setStats([]);
    if (!target.projectId) return;
    try {
      const response = await fetch(`/api/projects/${target.projectId}/step-stats?limit=5`);
      if (response.ok) {
        setStats((await response.json()) as { step: string; runs: number; avgMs: number; maxMs: number }[]);
      }
    } catch {
      setStats([]);
    }
  }

  async function loadSuggestions(projectId: number) {
    setSuggestOpen(true);
    setSuggestions([]);
    setSuggestDraft({});
    try {
      const response = await fetch(`/api/projects/${projectId}/check-suggestions`);
      if (!response.ok) {
        setSuggestions([]);
        return;
      }
      const list = (await response.json()) as { field: string; label: string; value: string; source: string }[];
      setSuggestions(list);
      const draft: Record<string, string> = {};
      for (const item of list) draft[item.field] = item.value;
      setSuggestDraft(draft);
    } catch {
      setSuggestions([]);
    }
  }

  async function confirmSuggestions(fields: string[]) {
    if (!projectConfigView) return;
    const payload: Record<string, string> = {};
    for (const field of fields) {
      const value = suggestDraft[field];
      if (typeof value === "string" && value.trim()) payload[field] = value.trim();
    }
    if (Object.keys(payload).length === 0) {
      setSuggestOpen(false);
      return;
    }
    setConfigSaving(true);
    try {
      const response = await fetch(`/api/projects/${projectConfigView.id}/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        setConfigError(await readError(response));
        return;
      }
      setProjectConfigView((await response.json()) as ProjectConfigView);
      setSuggestOpen(false);
      setSuggestions([]);
      showToast("已保存检查命令");
    } catch {
      setConfigError("网络错误，保存失败。");
    } finally {
      setConfigSaving(false);
    }
  }

  // 接入弹窗的实时校验与流程图预览
  const baselineInvalid = isInvalidBranchName(setupBaseline);
  const verifyInvalid = isInvalidBranchName(setupVerify);
  const setupCanSubmit =
    Boolean(setupBaseline.trim()) &&
    Boolean(setupVerify.trim()) &&
    !baselineInvalid &&
    !verifyInvalid &&
    !setupSaving;
  const setupFlowConfig: FlowConfig = {
    baselineBranch: setupBaseline.trim(),
    verifyBranch: setupVerify.trim(),
    releasePath: setupRelease.trim(),
    featurePattern: setupView?.config.featurePattern ?? "",
    mergeMode: setupView?.config.mergeMode ?? "",
    verifyCommands: setupView?.config.verifyCommands ?? "",
    startCommand: setupView?.config.startCommand ?? "",
    allowLocalStart: setupView?.config.allowLocalStart ?? "",
    commitFormat: setupView?.config.commitFormat ?? "",
    remoteUrl: setupView?.config.remoteUrl ?? "",
    deployPipeline: setupView?.config.deployPipeline ?? "",
  };
  const setupMissing = [
    ...(setupBaseline.trim() && !baselineInvalid ? [] : ["baselineBranch"]),
    ...(setupVerify.trim() && !verifyInvalid ? [] : ["verifyBranch"]),
  ];

  return (
    <div className="rdw-shell">
      <header className="rdw-header">
        <div className="rdw-brand">
          <span className="rdw-brand-icon" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <line x1="6" y1="2.5" x2="6" y2="13.5" />
            </svg>
          </span>
          <span>需求交付</span>
        </div>

        <div className="rdw-header-actions">
          {executors.length > 0 ? (
            <label className="rdw-executor">
              <span>执行器</span>
              <select aria-label="执行器" value={executorId} onChange={(event) => void chooseExecutor(event.target.value)}>
                {executors.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                    {item.installed ? "" : "（未安装）"}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="rdw-theme-switch" role="group" aria-label="界面主题">
            <button
              type="button"
              className="rdw-theme-btn"
              aria-pressed={theme === "light"}
              onClick={() => setTheme("light")}
            >
              浅色
            </button>
            <button
              type="button"
              className="rdw-theme-btn"
              aria-pressed={theme === "dark"}
              onClick={() => setTheme("dark")}
            >
              深色
            </button>
          </div>

          {updateSupported ? (
            <div className="rdw-update-wrap" ref={updatePanelRef}>
              <button
                type="button"
                className="rdw-btn-secondary rdw-update-btn"
                aria-expanded={updateOpen}
                onClick={toggleUpdatePanel}
              >
                {updating ? (
                  <>
                    <span className="rdw-spinner" aria-hidden="true" />
                    <span>{updateStepLabel(updateStep)}</span>
                  </>
                ) : (
                  <>
                    <span>更新</span>
                    {currentCommit ? <span className="rdw-update-version">{currentCommit}</span> : null}
                  </>
                )}
              </button>

              {updateOpen ? (
                <div className="rdw-update-popover" role="dialog" aria-label="更新状态">
                  <div className="rdw-update-arrow" aria-hidden="true" />
                  <div className="rdw-update-head">
                    <span className="rdw-update-title">
                      {updating
                        ? "正在更新"
                        : updateFailed
                          ? "更新失败"
                          : hasNewVersion
                            ? "更新完成"
                            : latestDone
                              ? "已是最新版本"
                              : "更新"}
                    </span>
                    <button
                      type="button"
                      className="rdw-icon-btn"
                      aria-label="关闭浮层"
                      onClick={closeUpdatePanel}
                    >
                      ✕
                    </button>
                  </div>

                  {updating ? (
                    <>
                      <ol className="rdw-update-steps">
                        {UPDATE_STEPS.map((item) => {
                          const state = stepState(updateStep, item.key);
                          return (
                            <li key={item.key} className={`rdw-update-step rdw-update-step-${state}`}>
                              <span className="rdw-update-step-mark">
                                {state === "done" ? "✓" : state === "active" ? <span className="rdw-spinner" /> : ""}
                              </span>
                              <span>{item.label}</span>
                            </li>
                          );
                        })}
                      </ol>
                      {updateStep === "restart" ? (
                        <div className="rdw-update-hint">重启服务中，等待恢复…</div>
                      ) : null}
                    </>
                  ) : updateFailed ? (
                    <>
                      <div className="rdw-update-fail-step">
                        失败步骤：
                        {UPDATE_STEPS.find((item) => item.key === updateResult?.step)?.label ??
                          (updateResult?.step === "check" ? "更新前校验" : updateResult?.step || "未知")}
                      </div>
                      <pre className="rdw-update-reason">{updateErrorText || updateResult?.message}</pre>
                      <div className="rdw-update-hint">旧版本仍在运行，页面可以继续使用。</div>
                      <div className="rdw-update-actions">
                        <button type="button" className="rdw-btn-primary" onClick={() => void handleUpdate()}>
                          重试
                        </button>
                        <button type="button" className="rdw-btn-secondary" onClick={closeUpdatePanel}>
                          关闭
                        </button>
                      </div>
                    </>
                  ) : hasNewVersion && latestDone ? (
                    <>
                      <div className="rdw-update-version-row">
                        <code>{shortCommit(latestDone.beforeCommit)}</code>
                        <span>→</span>
                        <code className="rdw-update-new">{shortCommit(latestDone.afterCommit)}</code>
                      </div>
                      {latestDone.commits.length > 0 ? (
                        <ul className="rdw-update-commits">
                          {latestDone.commits.map((item) => (
                            <li key={item.hash}>
                              <code>{item.hash}</code>
                              <span>{item.subject}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {latestDone.commitTotal > latestDone.commits.length ? (
                        <div className="rdw-update-hint">
                          共 {latestDone.commitTotal} 个提交，只显示最近 {latestDone.commits.length} 个
                        </div>
                      ) : null}
                      <div className="rdw-update-stat">
                        {latestDone.changedFiles} 个文件，+{latestDone.insertions} -{latestDone.deletions}
                      </div>
                      <div className="rdw-update-actions">
                        <button type="button" className="rdw-btn-primary" onClick={reloadToNewVersion}>
                          刷新页面
                        </button>
                        <button type="button" className="rdw-btn-secondary" onClick={closeUpdatePanel}>
                          稍后
                        </button>
                      </div>
                    </>
                  ) : latestDone ? (
                    <>
                      <div className="rdw-update-version-row">
                        <span>当前版本</span>
                        <code>{shortCommit(latestDone.currentCommit || latestDone.afterCommit)}</code>
                      </div>
                      <div className="rdw-update-actions">
                        <button type="button" className="rdw-btn-primary" onClick={closeUpdatePanel}>
                          知道了
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="rdw-update-hint">点「更新」从远端拉取最新代码。</div>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <button type="button" className="rdw-btn-primary" onClick={openProjectModal}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="8" y1="3" x2="8" y2="13" />
              <line x1="3" y1="8" x2="13" y2="8" />
            </svg>
            <span>打开项目</span>
          </button>
        </div>
      </header>

      {updateBanner ? (
        <div className="rdw-success-banner" role="status">
          <span>
            已更新到 <code>{updateBanner.commit}</code>
            {updateBanner.count > 0 ? `（${updateBanner.count} 个提交）` : ""}
          </span>
          <button
            type="button"
            className="rdw-error-close"
            onClick={() => setUpdateBanner(null)}
            aria-label="关闭更新提示"
          >
            ✕
          </button>
        </div>
      ) : null}

      {!updateOpen && pendingRefresh && !updateBanner ? (
        <div className="rdw-update-tip">
          <button type="button" className="rdw-update-tip-btn" onClick={reopenResult}>
            已更新到 {shortCommit(pendingRefresh.afterCommit)}，点此查看更新内容
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="rdw-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="rdw-error-close" onClick={() => setError("")} aria-label="关闭错误提示">
            ✕
          </button>
        </div>
      ) : null}

      <div className="rdw-body">
        <aside className="rdw-sidebar" aria-label="工作区项目与需求树">
          <div className="rdw-sidebar-head">
            <span>工作区</span>
          </div>

          <div className="rdw-tree" role="tree" aria-label="项目列表">
            {projects.length === 0 ? (
              <div className="rdw-empty-tree">
                工作区暂无项目，请点击右上角「+ 打开项目」添加本地代码目录。
              </div>
            ) : (
              projects.map((project) => {
                const expanded = !collapsedIds[project.id];
                const isProjectActive = selectedReqId === null && selectedProjectId === project.id;

                return (
                  <div
                    key={project.id}
                    className="rdw-project-group"
                    role="treeitem"
                    aria-expanded={expanded}
                  >
                    <div className={`rdw-project-row${isProjectActive ? " is-active" : ""}`}>
                      <button
                        type="button"
                        className="rdw-chevron-btn"
                        aria-expanded={expanded}
                        aria-label={expanded ? `折叠 ${project.name}` : `展开 ${project.name}`}
                        onClick={() => toggleProjectCollapse(project.id)}
                      >
                        <span className="rdw-chevron">
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M4.5 6.5 L8 10 L11.5 6.5" />
                          </svg>
                        </span>
                      </button>

                      <button
                        type="button"
                        className="rdw-project-select"
                        onClick={() => selectProjectOverview(project.id)}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2 4.5 C2 3.7 2.7 3 3.5 3 H6.5 L8 4.5 H12.5 C13.3 4.5 14 5.2 14 6 V11.5 C14 12.3 13.3 13 12.5 13 H3.5 C2.7 13 2 12.3 2 11.5 Z" />
                        </svg>
                        <span className="rdw-project-name" title={project.name}>
                          {project.name}
                        </span>
                      </button>

                      <div className="rdw-row-actions">
                        <button
                          type="button"
                          className="rdw-icon-btn"
                          title="新建需求"
                          aria-label={`在 ${project.name} 下新建需求`}
                          onClick={() => void openReqModal(project.id)}
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                            <path d="M8 3.5 V12.5" />
                            <path d="M3.5 8 H12.5" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="rdw-icon-btn rdw-remove-btn"
                          title="移除"
                          aria-label={`移除 ${project.name}`}
                          onClick={() => void handleDeleteProject(project)}
                        >
                          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                            <path d="M4.5 4.5 L11.5 11.5" />
                            <path d="M11.5 4.5 L4.5 11.5" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    <div className="rdw-project-path" title={project.path}>
                      {project.path}
                    </div>

                    {expanded ? (
                      <div className="rdw-req-list" role="group">
                        {project.requirements.length === 0 ? (
                          <div className="rdw-project-path">暂无需求，点击右侧 + 新建</div>
                        ) : (
                          project.requirements.map((req) => (
                            <button
                              key={req.id}
                              type="button"
                              className="rdw-req-item"
                              role="treeitem"
                              aria-current={selectedReqId === req.id ? "true" : undefined}
                              onClick={() => void openRequirement(req.id, project.id)}
                            >
                              <span className="rdw-req-title" title={req.title}>
                                {req.title}
                              </span>
                              <span className={`rdw-badge rdw-badge-${getStatusTone(req.status)}`}>
                                {req.status}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <main className="rdw-main" aria-label="主工作面板">
          {detail ? (
            <div className="rdw-main-content">
              <div className="rdw-main-head">
                <div className="rdw-breadcrumb">
                  <span>{detail.projectName}</span>
                  {detailProject ? (
                    <>
                      <span aria-hidden="true">/</span>
                      <span className="rdw-breadcrumb-path">{detailProject.path}</span>
                    </>
                  ) : null}
                </div>
                <div className="rdw-title-row">
                  <h1 className="rdw-detail-title">{detail.title}</h1>
                  <span className={`rdw-badge rdw-badge-${getStatusTone(detail.status)}`}>
                    {detail.status}
                  </span>
                  <button
                    type="button"
                    className="rdw-btn-secondary"
                    onClick={() => void openStats(detail)}
                  >
                    耗时统计
                  </button>
                  <button
                    type="button"
                    className="rdw-btn-secondary"
                    disabled={deleteRunning}
                    onClick={() => void handleDeleteRequirement()}
                  >
                    {deleteRunning ? "正在删除..." : "删除需求"}
                  </button>
                </div>
              </div>

              <nav className="rdw-stepper" aria-label="需求交付阶段进度">
                {detail.steps.map((step, index) => {
                  const agg = stepAggregates[step];
                  const isCurrent = index === currentStepIndex;
                  const isViewing = viewStep === step;
                  const isFailed = agg?.status === "failed";
                  const isSkipped = agg?.status === "skipped";
                  const isDone = currentStepIndex > -1 && index < currentStepIndex;
                  const isManual = MANUAL_STEPS.has(step);
                  let caption = "";
                  if (isManual) {
                    caption = step === "立项" || step === "检查" ? "人工" : "等待";
                  } else if (agg?.status === "running") {
                    caption = "进行中";
                  } else if (agg?.status === "interrupted") {
                    caption = "中断";
                  } else if (isSkipped) {
                    caption = "跳过";
                  } else if (agg && agg.attempts > 0) {
                    const dur = formatDuration(agg.totalMs);
                    caption = agg.attempts > 1 ? `${dur}·${agg.attempts}次` : dur;
                  } else {
                    caption = "等待";
                  }
                  return (
                    <button
                      key={step}
                      type="button"
                      className={[
                        "rdw-stepbtn",
                        isDone ? "rdw-stepbtn-done" : "",
                        isCurrent ? "rdw-stepbtn-current" : "",
                        isFailed ? "rdw-stepbtn-failed" : "",
                        isSkipped ? "rdw-stepbtn-skipped" : "",
                        isViewing ? "rdw-stepbtn-viewing" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      aria-current={isCurrent ? "step" : undefined}
                      aria-pressed={isViewing}
                      onClick={() => setViewStep(step)}
                    >
                      <span className="rdw-stepbtn-name">{step}</span>
                      <span className="rdw-stepbtn-time">{caption}</span>
                    </button>
                  );
                })}
              </nav>

              {detail.autoState ? (
                <div
                  className={`rdw-auto-banner${
                    detail.autoState === "error"
                      ? " rdw-auto-banner-error"
                      : detail.autoState === "waiting"
                        ? " rdw-auto-banner-waiting"
                        : ""
                  }`}
                >
                  {detail.autoState === "running" ? (
                    <>
                      <span className="rdw-spinner" aria-hidden="true" />
                      <span>自动执行中：{autoStepLabel(detail.autoStep)}…</span>
                    </>
                  ) : detail.autoState === "error" ? (
                    <>
                      <span>❌ 自动执行失败（{autoStepLabel(detail.autoStep)}）：{detail.autoMessage}</span>
                      <button
                        type="button"
                        className="rdw-btn-secondary"
                        onClick={() => void runAuto(detail.id, detail.projectId)}
                      >
                        继续自动执行
                      </button>
                    </>
                  ) : (
                    <>
                      <span aria-hidden="true">⏸</span>
                      <span>{detail.autoMessage}</span>
                    </>
                  )}
                </div>
              ) : null}

              {shownStep === "开发" ? (
                <section className="rdw-doc" aria-label="开发步骤">
                  <div className="rdw-doc-section-head">
                    <span>开发</span>
                    <span className="rdw-hint">
                      开发步骤只包含 AI 改代码；编译和测试在后续步骤单独执行、单独计时。
                    </span>
                  </div>
                  <div className="rdw-doc-actions">
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={developRunning || detail.status !== "开发" || !plan || autoRunning}
                      title={detail.status === "开发" ? "在 .worktrees 里改，不改当前目录" : "先通过检查"}
                      onClick={() => void runDevelop(detail.id, detail.projectId)}
                    >
                      {developRunning ? "开发中..." : "开始开发"}
                    </button>
                  </div>
                  {detail.developError ? (
                    <span className="rdw-inline-error">开发失败：{detail.developError}</span>
                  ) : null}
                </section>
              ) : VERIFY_STEP_NAMES.includes(shownStep) ? (
                (() => {
                  const agg = stepAggregates[shownStep];
                  const runs = (detail.stepRuns ?? []).filter((run) => run.step === shownStep);
                  const lastFailed = agg?.status === "failed";
                  const statusText =
                    agg?.status === "passed"
                      ? "通过"
                      : lastFailed
                        ? "失败"
                        : agg?.status === "skipped"
                          ? "跳过"
                          : agg?.status === "running"
                            ? "进行中"
                            : agg?.status === "interrupted"
                              ? "中断"
                              : "等待";
                  const skipRun = runs.find((run) => run.status === "skipped");
                  const failedRun = [...runs].reverse().find((run) => run.status === "failed");
                  const cmd =
                    shownStep === "本地启动验证"
                      ? `能否本地启动：${String(projectConfigView?.config.allowLocalStart ?? "") || "未配置"}${
                          projectConfigView?.config.startCommand
                            ? ` · 启动命令：${projectConfigView.config.startCommand}`
                            : ""
                        }`
                      : shownStep === "编译"
                        ? String(projectConfigView?.config.compileCommand ?? "") ||
                          String(projectConfigView?.config.verifyCommands ?? "")
                        : shownStep === "单元测试"
                          ? String(projectConfigView?.config.unitTestCommand ?? "")
                          : String(projectConfigView?.config.integrationTestCommand ?? "");
                  return (
                    <section className="rdw-doc" aria-label={`${shownStep}结果`}>
                      <div className="rdw-doc-section-head">
                        <span>{shownStep}</span>
                        <span
                          className={`rdw-badge rdw-badge-${
                            agg?.status === "passed"
                              ? "done"
                              : lastFailed
                                ? "clarify"
                                : "init"
                          }`}
                        >
                          {statusText}
                        </span>
                      </div>
                      <div className="rdw-stepcard">
                        <div className="rdw-stepcard-row">
                          <span>尝试次数</span>
                          <span>{agg?.attempts ?? 0}</span>
                        </div>
                        <div className="rdw-stepcard-row">
                          <span>累计耗时</span>
                          <span>{formatDuration(agg?.totalMs ?? 0) || "—"}</span>
                        </div>
                        <div className="rdw-stepcard-row">
                          <span>该步命令</span>
                          <code>{cmd || "未配置"}</code>
                        </div>
                        {skipRun ? (
                          <div className="rdw-stepcard-row">
                            <span>跳过原因</span>
                            <span>{skipRun.error}</span>
                          </div>
                        ) : null}
                      </div>
                      {failedRun?.error ? <pre className="rdw-step-error">{failedRun.error}</pre> : null}
                      <div className="rdw-doc-actions">
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          disabled={autoRunning || detail.status !== shownStep}
                          title={detail.status === shownStep ? "只重跑这一步" : "当前状态不在这一步"}
                          onClick={() => void runAuto(detail.id, detail.projectId)}
                        >
                          只重试这一步
                        </button>
                      </div>
                      {detail.verifyError ? (
                        <span className="rdw-inline-error">验证提示：{detail.verifyError}</span>
                      ) : null}
                    </section>
                  );
                })()
              ) : shownStep === "规格" ? (
                <section className="rdw-doc" aria-label="需求规格说明书">
                  <div className="rdw-doc-section-head">
                    <span>需求规格说明书{spec ? `（v${spec.revision}）` : ""}</span>
                    <span className="rdw-hint">只讲业务，不写技术实现</span>
                  </div>
                  {spec ? (
                    <pre className="rdw-prd-content">{spec.content}</pre>
                  ) : (
                    <div className="rdw-hint">还没有规格。答完澄清问题后点「生成规格」。</div>
                  )}
                  <div className="rdw-doc-actions">
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={specRunning || pendingCount > 0 || autoRunning}
                      title={pendingCount > 0 ? "还有未回答的问题" : undefined}
                      onClick={() => void runSpec(detail.id, detail.projectId)}
                    >
                      {specRunning ? "生成中..." : spec ? "重新生成规格" : "生成规格"}
                    </button>
                  </div>
                </section>
              ) : shownStep === "方案" ? (
                <section className="rdw-doc" aria-label="技术方案">
                  <div className="rdw-doc-section-head">
                    <span>技术方案{plan ? `（v${plan.revision}）` : ""}</span>
                    <span className="rdw-hint">只写怎么实现，不重写规格</span>
                  </div>
                  {plan ? (
                    <pre className="rdw-prd-content">{plan.content}</pre>
                  ) : (
                    <div className="rdw-hint">还没有方案。规格生成后点「生成方案」。</div>
                  )}
                  <div className="rdw-doc-actions">
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={planRunning || specRunning || !spec || autoRunning}
                      title={spec ? undefined : "先生成规格"}
                      onClick={() => void runPlan(detail.id, detail.projectId)}
                    >
                      {planRunning ? "生成中..." : plan ? "重新生成方案" : "生成方案"}
                    </button>
                  </div>
                </section>
              ) : shownStep === "澄清" ? (
                <section className="rdw-doc" aria-label="待回答问题">
                  <div className="rdw-doc-section-head">
                    <span>需要你回答（{pendingCount} 条待答 / 共 {questions.length} 条）</span>
                    <span className="rdw-hint">点选项（带推荐）或点「其他」自己填写；全部答完后一次提交</span>
                  </div>
                  <div className="rdw-doc-actions">
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={clarifyRunning || detail.clarifyState === "running" || !detail.reconDraft || autoRunning}
                      onClick={() => void runClarify(detail.id, detail.projectId)}
                    >
                      {clarifyRunning || detail.clarifyState === "running"
                        ? "澄清中..."
                        : questions.length > 0
                          ? "重新澄清"
                          : "开始澄清"}
                    </button>
                    <label className="rdw-mode-select">
                      <span>决策强度</span>
                      <select
                        value={detail.decisionMode}
                        onChange={(event) => void changeDecisionMode(detail.id, event.target.value)}
                      >
                        {modes.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {pendingCount > 0 ? (
                      <span className="rdw-hint">还有 {pendingCount} 个问题未回答</span>
                    ) : null}
                  </div>
                  {detail.clarifyState === "failed" && detail.clarifyError ? (
                    <span className="rdw-inline-error">澄清失败：{detail.clarifyError}</span>
                  ) : null}
                  {questions.length === 0 ? (
                    <div className="rdw-hint">还没有问题。先摸底，再点「开始澄清」。</div>
                  ) : (
                    <>
                      <div className="rdw-qlist">
                        {questions.map((item) => {
                          const options = optionsFor(item);
                          const chosen = pendingChoices[item.id];
                          const saved = (item.answer ?? "").trim();
                          const activeChoice =
                            chosen ?? (saved && !options.some((option) => option.text === saved) ? "__other__" : saved);
                          const isOther = activeChoice === "__other__";
                          return (
                            <article key={item.id} className={`rdw-qcard${item.status === "answered" ? " rdw-qcard-done" : ""}`}>
                              <div className="rdw-qhead">
                                <span className="rdw-qseq">Q{item.seq}</span>
                                <span className="rdw-qtitle">{item.title}</span>
                                {item.status === "answered" ? <span className="rdw-qdone">已答</span> : null}
                              </div>
                              <div className="rdw-qbody">{item.question}</div>
                              {item.why ? (
                                <div className="rdw-qmeta">
                                  <span className="rdw-qmeta-label">为什么问</span>
                                  {item.why}
                                </div>
                              ) : null}
                              <div className="rdw-options">
                                {options.map((option) => {
                                  const selected = activeChoice === option.text;
                                  return (
                                    <button
                                      key={option.text}
                                      type="button"
                                      className={`rdw-option${selected ? " rdw-option-selected" : ""}`}
                                      aria-pressed={selected}
                                      onClick={() => {
                                        setPendingChoices((prev) => ({ ...prev, [item.id]: option.text }));
                                        setOtherTexts((prev) => ({ ...prev, [item.id]: "" }));
                                      }}
                                    >
                                      <span className="rdw-option-radio" aria-hidden="true">
                                        {selected ? <span className="rdw-option-dot" /> : null}
                                      </span>
                                      <span className="rdw-option-text">
                                        <span className="rdw-option-main">
                                          {option.text}
                                          {option.recommended ? <span className="rdw-option-tag">推荐</span> : null}
                                        </span>
                                        {option.sub ? <span className="rdw-option-sub">{option.sub}</span> : null}
                                      </span>
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className={`rdw-option${isOther ? " rdw-option-selected" : ""}`}
                                  aria-pressed={isOther}
                                  onClick={() => setPendingChoices((prev) => ({ ...prev, [item.id]: "__other__" }))}
                                >
                                  <span className="rdw-option-radio" aria-hidden="true">
                                    {isOther ? <span className="rdw-option-dot" /> : null}
                                  </span>
                                  <span className="rdw-option-text">
                                    <span className="rdw-option-main">其他（自己填写）</span>
                                    <span className="rdw-option-sub">上面都不合适时点这里，自己写</span>
                                  </span>
                                </button>
                              </div>
                              {isOther ? (
                                <textarea
                                  className="rdw-textarea rdw-qanswer"
                                  rows={3}
                                  value={otherTexts[item.id] ?? (chosen === "__other__" ? "" : saved)}
                                  onChange={(event) =>
                                    setOtherTexts((prev) => ({ ...prev, [item.id]: event.target.value }))
                                  }
                                  placeholder="填写你自己的回答…"
                                />
                              ) : null}
                            </article>
                          );
                        })}
                      </div>
                      <div className="rdw-qbulk">
                        <button
                          type="button"
                          className="rdw-btn-primary"
                          disabled={autoRunning}
                          onClick={() => void submitAllAnswers()}
                        >
                          提交全部回答
                        </button>
                        <span className="rdw-qbulk-hint">
                          {pendingCount > 0
                            ? `还有 ${pendingCount} 个问题未回答；提交后系统会自动继续。`
                            : "已提交的回答可以修改后重新提交。"}
                        </span>
                      </div>
                    </>
                  )}
                </section>
              ) : shownStep === "检查" ? (
                <section className="rdw-doc" aria-label="检查规格和方案">
                  <div className="rdw-doc-section-head">
                    <span>检查</span>
                    <span className="rdw-hint">看完再决定。通过之后才进入开发，现在不会改代码。</span>
                  </div>
                  {!spec || !plan ? (
                    <div className="rdw-hint">先生成规格和方案，才能检查。</div>
                  ) : (
                    <>
                      <div className="rdw-doc-section-head">
                        <span>规格 v{spec.revision}</span>
                      </div>
                      <pre className="rdw-prd-content">{spec.content}</pre>
                      <div className="rdw-doc-section-head">
                        <span>方案 v{plan.revision}</span>
                      </div>
                      <pre className="rdw-prd-content">{plan.content}</pre>
                      <label className="rdw-qmeta">
                        <span className="rdw-qmeta-label">备注</span>
                        <textarea
                          className="rdw-textarea"
                          value={reviewNote}
                          onChange={(event) => setReviewNote(event.target.value)}
                          placeholder="打回时写下原因。通过可以不写。"
                        />
                      </label>
                      <div className="rdw-doc-actions">
                        <button
                          type="button"
                          className="rdw-btn-primary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "pass", detail.projectId)}
                        >
                          通过检查
                        </button>
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "reject_spec", detail.projectId)}
                        >
                          打回规格
                        </button>
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "reject_plan", detail.projectId)}
                        >
                          打回方案
                        </button>
                      </div>
                    </>
                  )}
                  {reviews.length > 0 ? (
                    <div className="rdw-doc-section-head">
                      <span>历史检查记录</span>
                    </div>
                  ) : null}
                </section>
              ) : shownStep === "推送" || shownStep === "等待合入" || shownStep === "部署" || shownStep === "真机验证" || shownStep === "完成" ? (
                <DeliveryPanel
                  detail={detail}
                  evidences={evidences}
                  deliveryNote={deliveryNote}
                  setDeliveryNote={setDeliveryNote}
                  deliveryRunning={deliveryRunning}
                  evidenceTitle={evidenceTitle}
                  setEvidenceTitle={setEvidenceTitle}
                  evidenceResult={evidenceResult}
                  setEvidenceResult={setEvidenceResult}
                  evidenceDetail={evidenceDetail}
                  setEvidenceDetail={setEvidenceDetail}
                  onAction={(action, body) =>
                    void runDeliveryAction(detail.id, action, body ?? null, "", detail.projectId)
                  }
                  onSubmitEvidence={() => void submitEvidence(detail.id, detail.projectId)}
                  shownStep={shownStep}
                />
              ) : (
                <>
                  <section className="rdw-doc" aria-label={detail.prd ? "PRD 内容" : "目标内容"}>
                    <div className="rdw-doc-section-head">
                      <span>{detail.prd ? "原始 PRD" : "一句话目标"}</span>
                    </div>
                    <pre className="rdw-prd-content">
                      {detail.prd || detail.goal || "这条需求还没有 PRD 或目标。"}
                    </pre>
                    <div className="rdw-doc-actions">
                      <button
                        type="button"
                        className="rdw-btn-primary"
                        disabled={reconRunning || detail.reconState === "running" || autoRunning}
                        onClick={() => void runRecon(detail.id, detail.projectId)}
                      >
                        {reconRunning || detail.reconState === "running"
                          ? "摸底中..."
                          : detail.reconDraft
                            ? "重新摸底"
                            : "开始摸底"}
                      </button>
                      {detail.reconState === "running" ? (
                        <span className="rdw-hint">正在读代码生成 PRD 草稿，通常需要 1 分钟。</span>
                      ) : null}
                      {detail.reconState === "failed" && detail.reconError ? (
                        <span className="rdw-inline-error">摸底失败：{detail.reconError}</span>
                      ) : null}
                    </div>
                  </section>
                  {detail.reconDraft ? (
                    <section className="rdw-doc" aria-label="PRD 草稿">
                      <div className="rdw-doc-section-head">
                        <span>PRD 草稿</span>
                        <span className="rdw-hint">由摸底读代码生成</span>
                      </div>
                      <pre className="rdw-prd-content">{detail.reconDraft}</pre>
                    </section>
                  ) : null}
                </>
              )}
              {activeTab === "spec" ? (
                <section className="rdw-doc" aria-label="需求规格说明书">
                  <div className="rdw-doc-section-head">
                    <span>需求规格说明书{spec ? `（v${spec.revision}）` : ""}</span>
                    <span className="rdw-hint">只讲业务，不写技术实现</span>
                  </div>
                  {spec ? (
                    <pre className="rdw-prd-content">{spec.content}</pre>
                  ) : (
                    <div className="rdw-hint">
                      还没有规格。答完澄清问题后点「生成规格」。
                    </div>
                  )}
                </section>
              ) : activeTab === "plan" ? (
                <section className="rdw-doc" aria-label="技术方案">
                  <div className="rdw-doc-section-head">
                    <span>技术方案{plan ? `（v${plan.revision}）` : ""}</span>
                    <span className="rdw-hint">只写怎么实现，不重写规格</span>
                  </div>
                  {plan ? (
                    <pre className="rdw-prd-content">{plan.content}</pre>
                  ) : (
                    <div className="rdw-hint">还没有方案。规格生成后点「生成方案」。</div>
                  )}
                </section>
              ) : activeTab === "review" ? (
                <section className="rdw-doc" aria-label="检查规格和方案">
                  <div className="rdw-doc-section-head">
                    <span>检查</span>
                    <span className="rdw-hint">看完再决定。通过之后才进入开发，现在不会改代码。</span>
                  </div>
                  {!spec || !plan ? (
                    <div className="rdw-hint">先生成规格和方案，才能检查。</div>
                  ) : (
                    <>
                      <div className="rdw-doc-section-head">
                        <span>规格 v{spec.revision}</span>
                      </div>
                      <pre className="rdw-prd-content">{spec.content}</pre>
                      <div className="rdw-doc-section-head">
                        <span>方案 v{plan.revision}</span>
                      </div>
                      <pre className="rdw-prd-content">{plan.content}</pre>
                      <label className="rdw-qmeta">
                        <span className="rdw-qmeta-label">备注</span>
                        <textarea
                          className="rdw-textarea"
                          value={reviewNote}
                          onChange={(event) => setReviewNote(event.target.value)}
                          placeholder="打回时写下原因。通过可以不写。"
                        />
                      </label>
                      <div className="rdw-doc-actions">
                        <button
                          type="button"
                          className="rdw-btn-primary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "pass", detail.projectId)}
                        >
                          通过检查
                        </button>
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "reject_spec", detail.projectId)}
                        >
                          打回规格
                        </button>
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          disabled={reviewRunning}
                          onClick={() => void submitReview(detail.id, "reject_plan", detail.projectId)}
                        >
                          打回方案
                        </button>
                      </div>
                    </>
                  )}
                  {reviews.length > 0 ? (
                    <div className="rdw-qlist">
                      {reviews.map((item) => (
                        <article key={item.id} className="rdw-qcard">
                          <div className="rdw-qhead">
                            <span className="rdw-qtitle">
                              {item.result === "pass" ? "通过" : item.result === "reject_spec" ? "打回规格" : "打回方案"}
                            </span>
                            <span className="rdw-hint">{item.createdAt}</span>
                          </div>
                          {item.note ? <div className="rdw-qbody">{item.note}</div> : null}
                        </article>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : activeTab === "evidence" ? (
                <section className="rdw-doc" aria-label="交付与真机验证证据">
                  <div className="rdw-doc-section-head">
                    <span>交付与证据</span>
                    <span className="rdw-hint">推送、合入、部署、真机验证和归档都在这里操作</span>
                  </div>
                  <div className="rdw-doc-actions">
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={deliveryRunning || detail.status !== "推送"}
                      onClick={() => void runDeliveryAction(detail.id, "push", null, "feature 分支已推送", detail.projectId)}
                    >
                      推送 feature
                    </button>
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={deliveryRunning || detail.status !== "等待合入"}
                      onClick={() => void runDeliveryAction(detail.id, "merge", {}, "已合入验证分支", detail.projectId)}
                    >
                      确认合入验证分支
                    </button>
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={deliveryRunning || detail.status !== "部署"}
                      onClick={() =>
                        void runDeliveryAction(detail.id, "deploy", { deployed: true, note: deliveryNote }, "已确认部署，进入真机验证", detail.projectId)
                      }
                    >
                      确认已部署
                    </button>
                    <button
                      type="button"
                      className="rdw-btn-primary"
                      disabled={deliveryRunning || detail.status !== "真机验证"}
                      onClick={() => void runDeliveryAction(detail.id, "complete", null, "需求已完成", detail.projectId)}
                    >
                      完成需求
                    </button>
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={deliveryRunning || !["部署", "真机验证"].includes(detail.status)}
                      onClick={() =>
                        void runDeliveryAction(detail.id, "reopen", { note: deliveryNote }, "已退回开发", detail.projectId)
                      }
                    >
                      退回开发
                    </button>
                    <button
                      type="button"
                      className="rdw-btn-secondary"
                      disabled={deliveryRunning || detail.status !== "完成"}
                      onClick={() => void runDeliveryAction(detail.id, "archive", null, "已归档并清理工作目录与过程文件", detail.projectId)}
                    >
                      归档并清理
                    </button>
                  </div>
                  <label className="rdw-qmeta">
                    <span className="rdw-qmeta-label">部署 / 退回说明</span>
                    <input
                      className="rdw-input"
                      value={deliveryNote}
                      onChange={(event) => setDeliveryNote(event.target.value)}
                      placeholder="确认部署或退回开发时可填写说明（退回必填）"
                    />
                  </label>
                  <div className="rdw-doc-section-head">
                    <span>记录真机验证证据</span>
                  </div>
                  <div className="rdw-qlist">
                    <input
                      className="rdw-input"
                      value={evidenceTitle}
                      onChange={(event) => setEvidenceTitle(event.target.value)}
                      placeholder="验收项标题，例如：AC-1 详情页展示草稿"
                    />
                    <select
                      className="rdw-input"
                      value={evidenceResult}
                      onChange={(event) => setEvidenceResult(event.target.value as "pass" | "fail" | "manual")}
                    >
                      <option value="pass">通过</option>
                      <option value="manual">人工确认</option>
                      <option value="fail">失败</option>
                    </select>
                    <textarea
                      className="rdw-textarea"
                      value={evidenceDetail}
                      onChange={(event) => setEvidenceDetail(event.target.value)}
                      placeholder="实际观察结果、接口返回或截图路径"
                    />
                    <div>
                      <button
                        type="button"
                        className="rdw-btn-secondary"
                        disabled={deliveryRunning}
                        onClick={() => void submitEvidence(detail.id, detail.projectId)}
                      >
                        添加证据
                      </button>
                    </div>
                  </div>
                  {evidences.length === 0 ? (
                    <div className="rdw-hint">还没有部署或真机验证证据。</div>
                  ) : (
                    <div className="rdw-qlist">
                      {evidences.map((item) => (
                        <article key={item.id} className="rdw-qcard">
                          <div className="rdw-qhead">
                            <span className="rdw-qtitle">
                              [{item.kind === "deploy" ? "部署" : "真机"}] {item.title}
                            </span>
                            <span className="rdw-hint">
                              {item.result === "pass" ? "通过" : item.result === "manual" ? "人工确认" : "失败"} · {item.createdAt}
                            </span>
                          </div>
                          {item.detail ? <div className="rdw-qbody">{item.detail}</div> : null}
                        </article>
                      ))}
                    </div>
                  )}
                </section>
              ) : activeTab === "questions" ? (
                <section className="rdw-doc" aria-label="待回答问题">
                  <div className="rdw-doc-section-head">
                    <span>需要你回答（{pendingCount} 条待答 / 共 {questions.length} 条）</span>
                    <span className="rdw-hint">点选项（带推荐）或点「其他」自己填写；全部答完后一次提交</span>
                  </div>
                  {questions.length === 0 ? (
                    <div className="rdw-hint">还没有问题。先摸底，再点「开始澄清」。</div>
                  ) : (
                    <>
                      <div className="rdw-qlist">
                        {questions.map((item) => {
                          const options = optionsFor(item);
                          const chosen = pendingChoices[item.id];
                          const saved = (item.answer ?? "").trim();
                          // 没有显式选择时，用已保存的答案回填（不预填 recommendation）
                          const activeChoice =
                            chosen ?? (saved && !options.some((option) => option.text === saved) ? "__other__" : saved);
                          const isOther = activeChoice === "__other__";
                          return (
                            <article key={item.id} className={`rdw-qcard${item.status === "answered" ? " rdw-qcard-done" : ""}`}>
                              <div className="rdw-qhead">
                                <span className="rdw-qseq">Q{item.seq}</span>
                                <span className="rdw-qtitle">{item.title}</span>
                                {item.status === "answered" ? <span className="rdw-qdone">已答</span> : null}
                              </div>
                              <div className="rdw-qbody">{item.question}</div>
                              {item.why ? (
                                <div className="rdw-qmeta">
                                  <span className="rdw-qmeta-label">为什么问</span>
                                  {item.why}
                                </div>
                              ) : null}

                              <div className="rdw-options">
                                {options.map((option) => {
                                  const selected = activeChoice === option.text;
                                  return (
                                    <button
                                      key={option.text}
                                      type="button"
                                      className={`rdw-option${selected ? " rdw-option-selected" : ""}`}
                                      aria-pressed={selected}
                                      onClick={() => {
                                        setPendingChoices((prev) => ({ ...prev, [item.id]: option.text }));
                                        setOtherTexts((prev) => ({ ...prev, [item.id]: "" }));
                                      }}
                                    >
                                      <span className="rdw-option-radio" aria-hidden="true">
                                        {selected ? <span className="rdw-option-dot" /> : null}
                                      </span>
                                      <span className="rdw-option-text">
                                        <span className="rdw-option-main">
                                          {option.text}
                                          {option.recommended ? <span className="rdw-option-tag">推荐</span> : null}
                                        </span>
                                        {option.sub ? <span className="rdw-option-sub">{option.sub}</span> : null}
                                      </span>
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className={`rdw-option${isOther ? " rdw-option-selected" : ""}`}
                                  aria-pressed={isOther}
                                  onClick={() => setPendingChoices((prev) => ({ ...prev, [item.id]: "__other__" }))}
                                >
                                  <span className="rdw-option-radio" aria-hidden="true">
                                    {isOther ? <span className="rdw-option-dot" /> : null}
                                  </span>
                                  <span className="rdw-option-text">
                                    <span className="rdw-option-main">其他（自己填写）</span>
                                    <span className="rdw-option-sub">上面都不合适时点这里，自己写</span>
                                  </span>
                                </button>
                              </div>

                              {isOther ? (
                                <textarea
                                  className="rdw-textarea rdw-qanswer"
                                  rows={3}
                                  value={otherTexts[item.id] ?? (chosen === "__other__" ? "" : saved)}
                                  onChange={(event) =>
                                    setOtherTexts((prev) => ({ ...prev, [item.id]: event.target.value }))
                                  }
                                  placeholder="填写你自己的回答…"
                                />
                              ) : null}
                            </article>
                          );
                        })}
                      </div>

                      <div className="rdw-qbulk">
                        <button
                          type="button"
                          className="rdw-btn-primary"
                          disabled={autoRunning}
                          onClick={() => void submitAllAnswers()}
                        >
                          提交全部回答
                        </button>
                        <span className="rdw-qbulk-hint">
                          {pendingCount > 0
                            ? `还有 ${pendingCount} 个问题未回答；提交后系统会自动继续。`
                            : "已提交的回答可以修改后重新提交。"}
                        </span>
                      </div>
                    </>
                  )}
                </section>
              ) : activeTab === "decisions" ? (
                <section className="rdw-doc" aria-label="系统自决项">
                  <div className="rdw-doc-section-head">
                    <span>系统自己定的（{decisions.length} 条）</span>
                    <span className="rdw-hint">有异议就在问答里提出来</span>
                  </div>
                  {decisions.length === 0 ? (
                    <div className="rdw-hint">还没有自决项。</div>
                  ) : (
                    <div className="rdw-qlist">
                      {decisions.map((item) => (
                        <article key={item.id} className="rdw-qcard">
                          <div className="rdw-qhead">
                            <span className={`rdw-authority rdw-authority-${item.authority}`}>
                              {item.authority === "project_evidence" ? "代码可确定" : item.authority === "upstream" ? "上游已定" : "技术选择"}
                            </span>
                            <span className="rdw-qtitle">{item.title}</span>
                          </div>
                          <div className="rdw-qbody">{item.decision}</div>
                          <div className="rdw-qmeta">
                            <span className="rdw-qmeta-label">依据</span>
                            {item.reason}
                          </div>
                          {item.source ? (
                            <div className="rdw-qmeta">
                              <span className="rdw-qmeta-label">出处</span>
                              <code>{item.source}</code>
                            </div>
                          ) : null}
                        </article>
                      ))}
                    </div>
                  )}
                </section>
              ) : (
                <>
                  {detail.reconDraft ? (
                    <section className="rdw-doc" aria-label="PRD 草稿">
                      <div className="rdw-doc-section-head">
                        <span>PRD 草稿</span>
                        <span className="rdw-hint">由摸底读代码生成</span>
                      </div>
                      <pre className="rdw-prd-content">{detail.reconDraft}</pre>
                    </section>
                  ) : null}

                  <section className="rdw-doc" aria-label={detail.prd ? "PRD 内容" : "目标内容"}>
                    <div className="rdw-doc-section-head">
                      <span>{detail.prd ? "原始 PRD" : "一句话目标"}</span>
                    </div>
                    <pre className="rdw-prd-content">
                      {detail.prd || detail.goal || "这条需求还没有 PRD 或目标。"}
                    </pre>
                    {!detail.prd && detail.goal && !detail.reconDraft ? (
                      <div className="rdw-hint rdw-doc-hint">
                        下一步：点「开始摸底」，系统会读代码生成 PRD 草稿。
                      </div>
                    ) : null}
                  </section>
                </>
              )}
            </div>
          ) : selectedProject ? (
            <div className="rdw-overview">
              <div className="rdw-overview-card">
                <div className="rdw-overview-meta">
                  <h1 className="rdw-overview-title">{selectedProject.name}</h1>
                  <div className="rdw-breadcrumb-path">{selectedProject.path}</div>
                  <div className="rdw-overview-stats">
                    共 {selectedProject.requirements.length} 条需求
                  </div>
                </div>
                <button
                  type="button"
                  className="rdw-btn-primary"
                  disabled={!projectConfigView || !projectConfigView.ready}
                  title={
                    !projectConfigView
                      ? "正在读取项目配置"
                      : !projectConfigView.ready
                        ? "请先确认基线分支和验证分支"
                        : undefined
                  }
                  onClick={() => void openReqModal(selectedProject.id)}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <line x1="8" y1="3" x2="8" y2="13" />
                    <line x1="3" y1="8" x2="13" y2="8" />
                  </svg>
                  <span>新建需求</span>
                </button>
              </div>

              {projectConfigView ? (
                <section className="rdw-config" aria-label="项目研发流程与配置">
                  <div className="rdw-config-head">
                    <div>
                      <div className="rdw-config-title">这个项目自己的研发流程</div>
                      <div className="rdw-config-hint">
                        基线分支以项目配置为准，原始目录当前分支不影响。缺失项点击即可补。
                      </div>
                    </div>
                    <div className="rdw-config-head-actions">
                      {projectConfigView.ready ? (
                        <span className="rdw-config-ok">配置已确认</span>
                      ) : (
                        <span className="rdw-config-missing-tag">⚠️ 基线/验证分支未确认，不能开工</span>
                      )}
                      <button
                        type="button"
                        className="rdw-btn-secondary"
                        onClick={() => void loadSuggestions(projectConfigView.id)}
                      >
                        自动识别检查命令
                      </button>
                      <button
                        type="button"
                        className="rdw-btn-secondary"
                        onClick={() => openSetupModal(projectConfigView)}
                      >
                        编辑接入流程
                      </button>
                    </div>
                  </div>

                  <div className="rdw-config-table">
                    {(() => {
                      const requiredKeys = ["baselineBranch", "verifyBranch"];
                      const requiredFields = CONFIG_FIELDS.filter((field) => requiredKeys.includes(field.key));
                      const optionalFields = CONFIG_FIELDS.filter((field) => !requiredKeys.includes(field.key));

                      const renderRow = (field: ConfigFieldMeta, required: boolean) => {
                        const value = String(projectConfigView.config[field.key] ?? "").trim();
                        const isMissing = !value;
                        const isEditing = editingField === field.key;
                        const rowMissing = required && isMissing;
                        return (
                          <div
                            key={field.key}
                            className={`rdw-config-row${rowMissing ? " rdw-config-row-missing" : ""}`}
                          >
                            <div className="rdw-config-label">
                              <span>
                                {field.label}
                                {required ? "" : "（可选）"}
                              </span>
                              <span className="rdw-config-hint-text">{field.hint}</span>
                            </div>
                            <div className="rdw-config-value">
                              {isEditing ? (
                                field.kind === "branch" ? (
                                  <>
                                    <input
                                      type="text"
                                      className="rdw-input"
                                      value={editValue}
                                      onChange={(event) => setEditValue(event.target.value)}
                                      placeholder="填分支名，例如 master、test、stag（不要填仓库地址）"
                                    />
                                    {isInvalidBranchName(editValue) ? (
                                      <div className="rdw-field-error">{BRANCH_HINT}</div>
                                    ) : null}
                                  </>
                                ) : field.kind === "merge" ? (
                                  <div className="rdw-seg" role="group" aria-label={field.label}>
                                    <button
                                      type="button"
                                      className="rdw-seg-btn"
                                      aria-pressed={editValue === "直接 merge"}
                                      onClick={() => setEditValue("直接 merge")}
                                    >
                                      直接 merge
                                    </button>
                                    <button
                                      type="button"
                                      className="rdw-seg-btn"
                                      aria-pressed={editValue === "提 MR"}
                                      onClick={() => setEditValue("提 MR")}
                                    >
                                      提 MR
                                    </button>
                                  </div>
                                ) : field.key === "verifyCommands" ? (
                                  <textarea
                                    className="rdw-textarea"
                                    rows={4}
                                    value={editValue}
                                    onChange={(event) => setEditValue(event.target.value)}
                                    placeholder={"一行一条，例如：\nnpm run lint\nnpm test"}
                                  />
                                ) : (
                                  <input
                                    type="text"
                                    className="rdw-input"
                                    value={editValue}
                                    onChange={(event) => setEditValue(event.target.value)}
                                    placeholder={field.hint}
                                  />
                                )
                              ) : (
                                <button
                                  type="button"
                                  className={`rdw-config-pick${!required && isMissing ? " rdw-config-pick-optional" : ""}`}
                                  onClick={() => openConfigField(field.key)}
                                >
                                  {rowMissing ? "⚠️ 缺失" : isMissing ? "未配置（可选）" : value}
                                </button>
                              )}
                            </div>
                            <div className="rdw-config-actions">
                              {isEditing ? (
                                <>
                                  <button
                                    type="button"
                                    className="rdw-btn-primary"
                                    disabled={configSaving || (field.kind === "branch" && isInvalidBranchName(editValue))}
                                    onClick={() => void saveConfigField(field.key, editValue)}
                                  >
                                    {configSaving ? "保存中..." : "保存"}
                                  </button>
                                  <button
                                    type="button"
                                    className="rdw-btn-secondary"
                                    onClick={() => {
                                      setEditingField("");
                                      setEditValue("");
                                    }}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <span className="rdw-config-source">
                                  {projectConfigView.sources[field.key] === "saved"
                                    ? "页面已确认"
                                    : projectConfigView.sources[field.key] === "workflow"
                                      ? "来自 workflow.md"
                                      : projectConfigView.sources[field.key] === "default"
                                        ? "默认值"
                                        : ""}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      };

                      const editingOptional = optionalFields.some((field) => field.key === editingField);
                      const showOptional = optionalOpen || editingOptional;

                      return (
                        <>
                          {requiredFields.map((field) => renderRow(field, true))}
                          <div className="rdw-config-toggle-row">
                            <button
                              type="button"
                              className="rdw-config-toggle"
                              aria-expanded={showOptional}
                              onClick={() => setOptionalOpen((prev) => !prev)}
                            >
                              {showOptional
                                ? "收起可选配置"
                                : `展开可选配置（${optionalFields.length} 项）`}
                            </button>
                          </div>
                          {showOptional ? optionalFields.map((field) => renderRow(field, false)) : null}
                        </>
                      );
                    })()}
                  </div>
                  {configError ? <div className="rdw-inline-error">{configError}</div> : null}

                  <div className="rdw-config-flow">
                    <div className="rdw-config-flow-title">项目研发流程图（按上方配置实时更新）</div>
                    <ProjectFlow
                      config={projectConfigView.config as never}
                      missing={projectConfigView.missing.filter(
                        (key) => key === "baselineBranch" || key === "verifyBranch",
                      )}
                      onPickField={openConfigField}
                    />
                  </div>
                </section>
              ) : null}

              {selectedProject.requirements.length > 0 ? (
                <div className="rdw-overview-list">
                  <div className="rdw-overview-list-head">项目需求</div>
                  {selectedProject.requirements.map((req) => (
                    <button
                      key={req.id}
                      type="button"
                      className="rdw-overview-req-row"
                      onClick={() => void openRequirement(req.id, selectedProject.id)}
                    >
                      <span>{req.title}</span>
                      <span className={`rdw-badge rdw-badge-${getStatusTone(req.status)}`}>
                        {req.status}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="rdw-main-empty">
              <h1 className="rdw-main-empty-title">欢迎使用需求交付工作区</h1>
              <p className="rdw-main-empty-desc">
                {projects.length === 0
                  ? "工作区中还没有打开任何项目。先打开一个本地项目目录，然后新建需求并贴入 PRD。"
                  : "请在左侧工作区选择一个项目或需求。"}
              </p>
              <button type="button" className="rdw-btn-primary" onClick={openProjectModal}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <line x1="8" y1="3" x2="8" y2="13" />
                  <line x1="3" y1="8" x2="13" y2="8" />
                </svg>
                <span>打开项目</span>
              </button>
            </div>
          )}
        </main>
      </div>

      {/* 耗时统计 */}
      {statsOpen ? (
        <div
          className="rdw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="耗时统计"
          onClick={(event) => {
            if (event.target === event.currentTarget) setStatsOpen(false);
          }}
        >
          <div className="rdw-modal rdw-stats-modal">
            <div className="rdw-modal-head">
              <span className="rdw-modal-title">耗时统计</span>
              <button type="button" className="rdw-icon-btn" aria-label="关闭" onClick={() => setStatsOpen(false)}>
                ✕
              </button>
            </div>
            <div className="rdw-modal-body">
              <div className="rdw-config-hint">只统计系统执行耗时；等待用户回答/人工确认的时间不计入。</div>

              <div className="rdw-doc-section-head">
                <span>本次步骤耗时明细</span>
              </div>
              <table className="rdw-stats-table">
                <thead>
                  <tr>
                    <th>步骤</th>
                    <th>状态</th>
                    <th>尝试次数</th>
                    <th>累计耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {(detail?.steps ?? []).map((step) => {
                    const agg = stepAggregates[step];
                    const statusText =
                      agg?.status === "passed"
                        ? "通过"
                        : agg?.status === "failed"
                          ? "失败"
                          : agg?.status === "skipped"
                            ? "跳过"
                            : agg?.status === "running"
                              ? "进行中"
                              : agg?.status === "interrupted"
                                ? "中断"
                                : "—";
                    return (
                      <tr key={step}>
                        <td>{step}</td>
                        <td>{statusText}</td>
                        <td>{agg?.attempts ?? 0}</td>
                        <td>{formatDuration(agg?.totalMs ?? 0) || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <div className="rdw-doc-section-head">
                <span>项目平均耗时（最近5个需求）</span>
              </div>
              {stats.length === 0 ? (
                <div className="rdw-hint">还没有可统计的执行记录。</div>
              ) : (
                <div className="rdw-stat-cards">
                  {stats.map((item, index) => (
                    <div key={item.step} className="rdw-stat-card">
                      <span className="rdw-stat-rank">{index + 1}</span>
                      <span className="rdw-stat-step">{item.step}</span>
                      <span className="rdw-stat-avg">{formatDuration(item.avgMs)}</span>
                      <span className="rdw-stat-runs">平均·{item.runs}次执行</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* 自动识别检查命令 */}
      {suggestOpen ? (
        <div
          className="rdw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="自动识别检查命令"
          onClick={(event) => {
            if (event.target === event.currentTarget) setSuggestOpen(false);
          }}
        >
          <div className="rdw-modal rdw-suggest-modal">
            <div className="rdw-modal-head">
              <span className="rdw-modal-title">自动识别检查命令</span>
              <button type="button" className="rdw-icon-btn" aria-label="关闭" onClick={() => setSuggestOpen(false)}>
                ✕
              </button>
            </div>
            <div className="rdw-modal-body">
              {suggestions.length === 0 ? (
                <div className="rdw-hint">没有自动识别到检查命令，可手动填写或跳过。</div>
              ) : (
                <div className="rdw-suggest-list">
                  {suggestions.map((item) => (
                    <div key={item.field} className="rdw-suggest-row">
                      <div className="rdw-suggest-label">
                        <span>{item.label}</span>
                        <span className="rdw-config-hint-text">{item.source}</span>
                      </div>
                      <input
                        type="text"
                        className="rdw-input"
                        value={suggestDraft[item.field] ?? ""}
                        onChange={(event) =>
                          setSuggestDraft((prev) => ({ ...prev, [item.field]: event.target.value }))
                        }
                      />
                      <div className="rdw-suggest-actions">
                        <button
                          type="button"
                          className="rdw-btn-primary"
                          disabled={configSaving}
                          onClick={() => void confirmSuggestions([item.field])}
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          className="rdw-btn-secondary"
                          onClick={() =>
                            setSuggestions((prev) => prev.filter((entry) => entry.field !== item.field))
                          }
                        >
                          跳过
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="rdw-modal-foot">
              <button
                type="button"
                className="rdw-btn-primary"
                disabled={configSaving || suggestions.length === 0}
                onClick={() => void confirmSuggestions(suggestions.map((item) => item.field))}
              >
                确认全部
              </button>
              <button type="button" className="rdw-btn-secondary" onClick={() => setSuggestOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Project Setup Modal */}
      {setupOpen && setupView ? (
        <div
          className="rdw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rdw-setup-modal-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeSetupModal(false);
          }}
        >
          <div className="rdw-modal rdw-setup-modal">
            <div className="rdw-modal-head">
              <span className="rdw-modal-title" id="rdw-setup-modal-title">
                项目接入：{setupView.name}
              </span>
              <button
                type="button"
                className="rdw-icon-btn"
                aria-label="关闭窗口"
                onClick={() => closeSetupModal(false)}
              >
                ✕
              </button>
            </div>

            <div className="rdw-modal-body">
              <div className="rdw-setup-project">
                项目：{setupView.name}（{setupView.path}）
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-setup-baseline">
                  基线分支名称（必填）
                </label>
                <input
                  id="rdw-setup-baseline"
                  ref={baselineInputRef}
                  type="text"
                  className={`rdw-input${baselineInvalid ? " rdw-input-invalid" : ""}`}
                  value={setupBaseline}
                  onChange={(event) => setSetupBaseline(event.target.value)}
                  placeholder="填分支名，例如 master、test、stag（不要填仓库地址）"
                />
                {baselineInvalid ? (
                  <div className="rdw-field-error">{BRANCH_HINT}</div>
                ) : (
                  <div className="rdw-field-hint">
                    从哪条分支切 feature，开发时会自动 fetch 远端最新基线并校验分支存在；不确定可以问开发。
                  </div>
                )}
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-setup-verify">
                  验证分支名称（必填）
                </label>
                <input
                  id="rdw-setup-verify"
                  ref={verifyInputRef}
                  type="text"
                  className={`rdw-input${verifyInvalid ? " rdw-input-invalid" : ""}`}
                  value={setupVerify}
                  onChange={(event) => setSetupVerify(event.target.value)}
                  placeholder="填分支名，例如 test（不要填仓库地址）"
                />
                {verifyInvalid ? (
                  <div className="rdw-field-error">{BRANCH_HINT}</div>
                ) : (
                  <div className="rdw-field-hint">需求验收通过后，feature 合入这条分支。</div>
                )}
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-setup-release">
                  发版路径（可选，可稍后补）
                </label>
                <input
                  id="rdw-setup-release"
                  type="text"
                  className="rdw-input"
                  value={setupRelease}
                  onChange={(event) => setSetupRelease(event.target.value)}
                  placeholder="例如 stag → version → master"
                />
              </div>

              <div className="rdw-setup-preview">
                <div className="rdw-config-hint">流程预览（按当前输入实时更新）</div>
                <ProjectFlow
                  config={setupFlowConfig}
                  missing={setupMissing}
                  onPickField={(field) => {
                    if (field === "baselineBranch") baselineInputRef.current?.focus();
                    else if (field === "verifyBranch") verifyInputRef.current?.focus();
                  }}
                />
              </div>

              {setupError ? <div className="rdw-inline-error">{setupError}</div> : null}
            </div>

            <div className="rdw-modal-foot">
              <button type="button" className="rdw-btn-secondary" onClick={() => closeSetupModal(true)}>
                稍后再说
              </button>
              <button
                type="button"
                className="rdw-btn-primary"
                disabled={!setupCanSubmit}
                onClick={() => void submitSetup()}
              >
                {setupSaving ? "正在保存..." : "确认流程并完成接入"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Open Project Modal */}
      {projectModalOpen ? (
        <div
          className="rdw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rdw-project-modal-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) setProjectModalOpen(false);
          }}
        >
          <form className="rdw-modal" onSubmit={handleAddProject}>
            <div className="rdw-modal-head">
              <span className="rdw-modal-title" id="rdw-project-modal-title">
                打开本地项目
              </span>
              <button
                type="button"
                className="rdw-icon-btn"
                aria-label="关闭窗口"
                onClick={() => setProjectModalOpen(false)}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <line x1="4" y1="4" x2="12" y2="12" />
                  <line x1="12" y1="4" x2="4" y2="12" />
                </svg>
              </button>
            </div>

            <div className="rdw-modal-body">
              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-local-project-path">
                  本地目录
                </label>
                <div className="rdw-input-row">
                  <input
                    id="rdw-local-project-path"
                    type="text"
                    className="rdw-input"
                    value={projectPath}
                    onChange={(event) => {
                      const next = event.target.value;
                      setProjectPath(next);
                      if (!projectName.trim() && next.trim()) {
                        setProjectName(getFolderName(next.trim()));
                      }
                    }}
                    placeholder="/Users/..."
                  />
                  <button type="button" className="rdw-btn-secondary" onClick={() => void pickLocalFolder()}>
                    浏览本机目录
                  </button>
                </div>
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-local-project-name">
                  项目名称
                </label>
                <input
                  id="rdw-local-project-name"
                  type="text"
                  className="rdw-input"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="例如：order-center"
                />
              </div>

              {projectModalError ? <div className="rdw-inline-error">{projectModalError}</div> : null}
            </div>

            <div className="rdw-modal-foot">
              <button
                type="button"
                className="rdw-btn-secondary"
                onClick={() => setProjectModalOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="rdw-btn-primary"
                disabled={projectSubmitting}
              >
                {projectSubmitting ? "正在打开..." : "打开项目"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Create Requirement Modal */}
      {reqModalOpen ? (
        <div
          className="rdw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rdw-create-modal-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) setReqModalOpen(false);
          }}
        >
          <form className="rdw-modal" onSubmit={handleAddRequirement}>
            <div className="rdw-modal-head">
              <span className="rdw-modal-title" id="rdw-create-modal-title">
                新建需求
              </span>
              <button
                type="button"
                className="rdw-icon-btn"
                aria-label="关闭窗口"
                onClick={() => setReqModalOpen(false)}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <line x1="4" y1="4" x2="12" y2="12" />
                  <line x1="12" y1="4" x2="4" y2="12" />
                </svg>
              </button>
            </div>

            <div className="rdw-modal-body">
              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-req-project-select">
                  所属项目
                </label>
                <select
                  id="rdw-req-project-select"
                  className="rdw-select"
                  value={reqProjectId}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setReqProjectId(next);
                    void loadReqConfig(next);
                  }}
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-req-kind-select">
                  需求类型
                </label>
                <select
                  id="rdw-req-kind-select"
                  className="rdw-select"
                  value={reqKind}
                  onChange={(event) => setReqKind(event.target.value as "feature" | "bugfix" | "no_prd")}
                >
                  <option value="feature">需求开发（feature）</option>
                  <option value="bugfix">Bug 修复（bugfix）</option>
                  <option value="no_prd">无 PRD 小改动（no_prd）</option>
                </select>
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-req-ticket-input">
                  卡号 / Story 号（可选）
                </label>
                <input
                  id="rdw-req-ticket-input"
                  type="text"
                  className="rdw-input"
                  value={reqTicket}
                  onChange={(event) => setReqTicket(event.target.value)}
                  placeholder="例如 VAQRU-117；不填用 N/A"
                />
              </div>

              <div className="rdw-field">
                <span className="rdw-label">提交信息预览</span>
                <pre className="rdw-commit-preview">
                  {previewCommitMessage({
                    config: reqConfig?.config as unknown as Record<string, string> | undefined,
                    kind: reqKind,
                    ticket: reqTicket,
                    title: reqTitle,
                    idLabel: "<需求id>",
                  })}
                </pre>
              </div>

              <div className="rdw-field">
                <label className="rdw-label" htmlFor="rdw-req-title-input">
                  需求标题
                </label>
                <input
                  id="rdw-req-title-input"
                  type="text"
                  className="rdw-input"
                  value={reqTitle}
                  onChange={(event) => setReqTitle(event.target.value)}
                  placeholder="例如：订单列表支持导出筛选结果"
                  autoFocus
                />
              </div>

              <div className="rdw-field">
                <span className="rdw-label">需求来源</span>
                <div className="rdw-seg" role="group" aria-label="需求来源">
                  <button
                    type="button"
                    className="rdw-seg-btn"
                    aria-pressed={reqMode === "prd"}
                    onClick={() => setReqMode("prd")}
                  >
                    有 PRD
                  </button>
                  <button
                    type="button"
                    className="rdw-seg-btn"
                    aria-pressed={reqMode === "goal"}
                    onClick={() => setReqMode("goal")}
                  >
                    只有目标
                  </button>
                </div>
              </div>

              {reqKind === "no_prd" ? (
                <div className="rdw-hint">无 PRD 的小改动只填标题即可，系统按类型生成提交信息。</div>
              ) : reqMode === "prd" ? (
                <div className="rdw-field">
                  <label className="rdw-label" htmlFor="rdw-req-prd-input">
                    PRD 描述
                  </label>
                  <textarea
                    id="rdw-req-prd-input"
                    className="rdw-textarea"
                    value={reqPrd}
                    onChange={(event) => setReqPrd(event.target.value)}
                    placeholder="说明业务背景、核心改动范围与验收标准"
                    rows={7}
                  />
                </div>
              ) : (
                <div className="rdw-field">
                  <label className="rdw-label" htmlFor="rdw-req-goal-input">
                    一句话目标
                  </label>
                  <input
                    id="rdw-req-goal-input"
                    type="text"
                    className="rdw-input"
                    value={reqGoal}
                    onChange={(event) => setReqGoal(event.target.value)}
                    placeholder="例如：登录接口太慢，优化到 500ms 内"
                  />
                  <div className="rdw-hint">
                    没有 PRD 也行。系统会先摸底读代码，再反过来生成一份 PRD 草稿给你确认。
                  </div>
                </div>
              )}

              {reqModalError ? <div className="rdw-inline-error">{reqModalError}</div> : null}
            </div>

            <div className="rdw-modal-foot">
              <button
                type="button"
                className="rdw-btn-secondary"
                onClick={() => setReqModalOpen(false)}
              >
                取消
              </button>
              <button type="submit" className="rdw-btn-primary" disabled={reqSubmitting}>
                {reqSubmitting ? "正在创建..." : "创建需求"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {toast ? (
        <div className="rdw-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
