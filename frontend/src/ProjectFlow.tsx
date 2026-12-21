type FlowConfig = {
  baselineBranch: string;
  verifyBranch: string;
  mergeMode: string;
  verifyCommands: string;
  startCommand: string;
  allowLocalStart: string;
  releasePath: string;
  featurePattern: string;
  commitFormat: string;
  remoteUrl: string;
  deployPipeline: string;
};

type NodeKind = "start" | "end" | "step" | "decision";

type FlowNode = {
  id: string;
  kind: NodeKind;
  title: string;
  detail?: string;
  /** 这一节点依赖的配置项，缺失时标红。 */
  field?: keyof FlowConfig;
  x: number;
  y: number;
  w: number;
  h: number;
};

const NODE_H = 62;
/** 主干列中心。 */
const CENTER = 200;
/** 右侧分支列中心。 */
const SIDE = 470;
/** 回流虚线共用的竖向通道。 */
const RETURN_X = 372;
const SIDE_W = 200;

function branchName(config: FlowConfig): string {
  return config.featurePattern.trim() || "feature/<需求id>";
}

function centered(id: string, y: number, w: number, h: number, center = CENTER) {
  return { id, x: center - w / 2, y, w, h };
}

/** 节点位置：主干竖直排列，右侧放修复分支，右侧框与对应菱形垂直居中。 */
function buildNodes(config: FlowConfig): FlowNode[] {
  const verifyY = 300;
  const confirmY = 540;
  const conflictY = 700;
  const liveY = 1010;
  const decisionH = 88;

  return [
    { ...centered("start", 12, 210, 46), kind: "start", title: "开始：基线分支（拉最新）", field: "baselineBranch" },
    {
      ...centered("cut", 92, 240, NODE_H),
      kind: "step",
      title: `从基线切出 ${branchName(config)}`,
      detail: "每个需求一次，建 .worktrees/<需求id>/",
      field: "featurePattern",
    },
    {
      ...centered("dev", 190, 240, NODE_H),
      kind: "step",
      title: `在 ${branchName(config)} 上开发/修复`,
      detail: "同一个 worktree，不新建分支",
    },
    {
      ...centered("verify", verifyY, 180, decisionH),
      kind: "decision",
      title: "本地验证通过？",
      detail: config.verifyCommands.trim() || undefined,
      field: "verifyCommands",
    },
    { ...centered("push", 424, 210, NODE_H), kind: "step", title: `推送 ${branchName(config)}` },
    { ...centered("confirm", confirmY, 180, decisionH), kind: "decision", title: "人工确认合入？" },
    {
      ...centered("conflict", conflictY, 180, decisionH),
      kind: "decision",
      title: "与验证分支有冲突？",
      field: "verifyBranch",
    },
    {
      ...centered("merge", 824, 240, NODE_H),
      kind: "step",
      title: "合入验证分支",
      detail: config.verifyBranch.trim() || undefined,
      field: "verifyBranch",
    },
    {
      ...centered("deploy", 922, 240, NODE_H),
      kind: "step",
      title: "部署 + 真机验证",
      detail: config.deployPipeline.trim() || undefined,
      field: "deployPipeline",
    },
    { ...centered("live", liveY, 180, decisionH), kind: "decision", title: "真机验证通过？" },
    {
      ...centered("release", 1134, 240, NODE_H),
      kind: "step",
      title: "发版路径",
      detail: config.releasePath.trim() || undefined,
      field: "releasePath",
    },
    { ...centered("done", 1230, 210, 46), kind: "end", title: "完成" },
    {
      ...centered("fix", verifyY + decisionH / 2 - NODE_H / 2, SIDE_W, NODE_H, SIDE),
      kind: "step",
      title: "同一个 AI 修复（最多 3 次）",
      detail: "修复后回到开发/修复",
    },
    {
      ...centered("wait", confirmY + decisionH / 2 - NODE_H / 2, SIDE_W, NODE_H, SIDE),
      kind: "step",
      title: "停在需求页等待确认",
      detail: "确认后才继续",
    },
    {
      ...centered("resolve", conflictY + decisionH / 2 - NODE_H / 2, SIDE_W, NODE_H, SIDE),
      kind: "step",
      title: "临时分支解冲突",
      detail: "临时分支先合回验证分支，feature 再合入",
    },
    {
      ...centered("otherfix", liveY + decisionH / 2 - NODE_H / 2, SIDE_W, NODE_H, SIDE),
      kind: "step",
      title: "换一个 AI 在同一 feature 修复",
      detail: "修复后回到开发/修复",
    },
  ];
}

type Edge = {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
};

/**
 * 判断节点到右侧框用一条水平直线，其余按主干直连或走共享回流通道。
 * 「停在需求页等待确认」不需要回线。
 */
const EDGES: Edge[] = [
  { from: "start", to: "cut" },
  { from: "cut", to: "dev" },
  { from: "dev", to: "verify" },
  { from: "verify", to: "fix", label: "否" },
  { from: "fix", to: "dev", dashed: true },
  { from: "verify", to: "push", label: "是" },
  { from: "push", to: "confirm" },
  { from: "confirm", to: "wait", label: "否" },
  { from: "confirm", to: "conflict", label: "是" },
  { from: "conflict", to: "resolve", label: "是" },
  { from: "resolve", to: "merge", dashed: true },
  { from: "conflict", to: "merge", label: "否" },
  { from: "merge", to: "deploy" },
  { from: "deploy", to: "live" },
  { from: "live", to: "otherfix", label: "否" },
  { from: "otherfix", to: "dev", dashed: true },
  { from: "live", to: "release", label: "是" },
  { from: "release", to: "done" },
];

function nodeMap(nodes: FlowNode[]): Record<string, FlowNode> {
  const map: Record<string, FlowNode> = {};
  for (const node of nodes) map[node.id] = node;
  return map;
}

type Point = { x: number; y: number };

function top(node: FlowNode): Point {
  return { x: node.x + node.w / 2, y: node.y };
}
function bottom(node: FlowNode): Point {
  return { x: node.x + node.w / 2, y: node.y + node.h };
}
function left(node: FlowNode): Point {
  return { x: node.x, y: node.y + node.h / 2 };
}
function right(node: FlowNode): Point {
  return { x: node.x + node.w, y: node.y + node.h / 2 };
}

function polyline(points: Point[]): string {
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`).join(" ");
}

type EdgeLayout = { d: string; label?: { x: number; y: number } };

function layoutEdge(edge: Edge, from: FlowNode, to: FlowNode): EdgeLayout {
  const toSideColumn = to.x > from.x + from.w - 1;
  const sameColumn = Math.abs(from.x + from.w / 2 - (to.x + to.w / 2)) < 2;

  // 菱形 → 右侧框：一条水平直线，标签紧贴菱形出口
  if (toSideColumn) {
    const start = right(from);
    const end = left(to);
    return {
      d: polyline([start, end]),
      label: edge.label ? { x: start.x + 14, y: start.y - 7 } : undefined,
    };
  }

  // 右侧框 → 主干：统一走同一条竖向通道，避免并排两条虚线
  if (from.x > to.x + to.w - 1) {
    const start = left(from);
    const end = right(to);
    return {
      d: polyline([start, { x: RETURN_X, y: start.y }, { x: RETURN_X, y: end.y }, end]),
    };
  }

  // 主干内部：同列直连
  if (sameColumn) {
    const start = bottom(from);
    const end = top(to);
    return {
      d: polyline([start, end]),
      label: edge.label ? { x: start.x + 16, y: start.y + 20 } : undefined,
    };
  }

  // 主干内部但需要错位（合入验证分支这种）：短折线，标签放在拐角旁
  const start = bottom(from);
  const end = top(to);
  const midY = start.y + (end.y - start.y) / 2;
  return {
    d: polyline([start, { x: start.x, y: midY }, { x: end.x, y: midY }, end]),
    label: edge.label ? { x: start.x + 16, y: start.y + 20 } : undefined,
  };
}

function shape(node: FlowNode, missing: boolean) {
  const stroke = missing ? "var(--rdw-danger-fg)" : "var(--rdw-border)";
  const fill = missing ? "var(--rdw-danger-bg)" : "var(--rdw-bg-elevated)";
  if (node.kind === "decision") {
    const cx = node.x + node.w / 2;
    const cy = node.y + node.h / 2;
    const points = `${cx},${node.y} ${node.x + node.w},${cy} ${cx},${node.y + node.h} ${node.x},${cy}`;
    return <polygon points={points} fill={fill} stroke={stroke} strokeWidth={missing ? 1.8 : 1.2} />;
  }
  const radius = node.kind === "start" || node.kind === "end" ? node.h / 2 : 8;
  return (
    <rect
      x={node.x}
      y={node.y}
      width={node.w}
      height={node.h}
      rx={radius}
      fill={fill}
      stroke={stroke}
      strokeWidth={missing ? 1.8 : 1.2}
    />
  );
}

function textLines(node: FlowNode, value: string) {
  const cx = node.x + node.w / 2;
  const lines: { text: string; y: number; cls: string }[] = [];
  const hasDetail = Boolean(node.detail);
  const baseY =
    node.kind === "decision"
      ? node.y + node.h / 2 - (hasDetail ? 12 : 5)
      : node.y + (hasDetail ? 22 : node.h / 2 - 5);
  lines.push({ text: node.title, y: baseY, cls: "rdw-flow-text" });
  if (hasDetail) {
    lines.push({ text: node.detail!, y: baseY + 15, cls: "rdw-flow-detail" });
  }
  if (value) {
    lines.push({ text: value, y: hasDetail ? baseY + 30 : baseY + 15, cls: "rdw-flow-value" });
  }
  return { cx, lines };
}

type Props = {
  config: FlowConfig;
  missing: string[];
  onPickField: (field: string) => void;
};

/** 标准流程图：圆角=开始/结束，矩形=操作，菱形=判断。 */
export function ProjectFlow({ config, missing, onPickField }: Props) {
  const nodes = buildNodes(config);
  const map = nodeMap(nodes);
  const width = 690;
  const height = 1290;

  return (
    <div className="rdw-flow-wrap">
      <svg className="rdw-flow" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="项目研发流程图">
        <defs>
          <marker
            id="rdw-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--rdw-text-muted)" />
          </marker>
        </defs>

        {EDGES.map((edge) => {
          const from = map[edge.from];
          const to = map[edge.to];
          if (!from || !to) return null;
          const layout = layoutEdge(edge, from, to);
          return (
            <g key={`${edge.from}-${edge.to}`}>
              <path
                d={layout.d}
                fill="none"
                stroke="var(--rdw-text-muted)"
                strokeWidth="1.2"
                strokeDasharray={edge.dashed ? "4 3" : undefined}
                markerEnd="url(#rdw-arrow)"
              />
              {layout.label ? (
                <text x={layout.label.x} y={layout.label.y} className="rdw-flow-label" textAnchor="start">
                  {edge.label}
                </text>
              ) : null}
            </g>
          );
        })}

        {nodes.map((node) => {
          const isMissing = Boolean(node.field && missing.includes(node.field));
          const value = node.field ? String(config[node.field] ?? "").trim() : "";
          const { cx, lines } = textLines(node, isMissing ? "" : value);
          return (
            <g
              key={node.id}
              className={isMissing ? "rdw-flow-node rdw-flow-node-missing" : "rdw-flow-node"}
              onClick={isMissing && node.field ? () => onPickField(node.field!) : undefined}
            >
              {shape(node, isMissing)}
              {lines.map((line) => (
                <text key={line.cls + line.y} x={cx} y={line.y} className={line.cls} textAnchor="middle">
                  {line.text}
                </text>
              ))}
              {isMissing ? (
                <text x={cx} y={node.y + node.h - 8} className="rdw-flow-missing" textAnchor="middle">
                  ⚠️ 缺失
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export type { FlowConfig };
