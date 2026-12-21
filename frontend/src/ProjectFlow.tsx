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
const CENTER = 210;

function branchName(config: FlowConfig): string {
  return config.featurePattern.trim() || "feature/<需求id>";
}

/** 节点位置：主干竖直排列，右侧放修复分支。 */
function buildNodes(config: FlowConfig): FlowNode[] {
  return [
    { id: "start", kind: "start", title: "开始：基线分支（拉最新）", field: "baselineBranch", x: CENTER - 95, y: 12, w: 190, h: 46 },
    { id: "cut", kind: "step", title: `从基线切出 ${branchName(config)}`, detail: "每个需求一次，建 .worktrees/<需求id>/", field: "featurePattern", x: CENTER - 105, y: 90, w: 210, h: NODE_H },
    { id: "dev", kind: "step", title: `在 ${branchName(config)} 上开发/修复`, detail: "同一个 worktree，不新建分支", x: CENTER - 105, y: 186, w: 210, h: NODE_H },
    { id: "verify", kind: "decision", title: "本地验证通过？", detail: config.verifyCommands.trim() || undefined, field: "verifyCommands", x: CENTER - 85, y: 282, w: 170, h: 84 },
    { id: "push", kind: "step", title: `推送 ${branchName(config)}`, x: CENTER - 95, y: 400, w: 190, h: NODE_H },
    { id: "confirm", kind: "decision", title: "人工确认合入？", x: CENTER - 85, y: 496, w: 170, h: 84 },
    { id: "conflict", kind: "decision", title: "与验证分支有冲突？", field: "verifyBranch", x: CENTER - 85, y: 614, w: 170, h: 84 },
    { id: "merge", kind: "step", title: "合入验证分支", detail: config.verifyBranch.trim() || undefined, field: "verifyBranch", x: CENTER - 105, y: 732, w: 210, h: NODE_H },
    { id: "deploy", kind: "step", title: "部署 + 真机验证", detail: config.deployPipeline.trim() || undefined, field: "deployPipeline", x: CENTER - 105, y: 828, w: 210, h: NODE_H },
    { id: "live", kind: "decision", title: "真机验证通过？", x: CENTER - 85, y: 924, w: 170, h: 84 },
    { id: "release", kind: "step", title: "发版路径", detail: config.releasePath.trim() || undefined, field: "releasePath", x: CENTER - 105, y: 1042, w: 210, h: NODE_H },
    { id: "done", kind: "end", title: "完成", x: CENTER - 95, y: 1138, w: 190, h: 46 },
    { id: "fix", kind: "step", title: "同一个 AI 修复（最多 3 次）", x: 452, y: 282, w: 190, h: NODE_H },
    { id: "resolve", kind: "step", title: "临时分支解冲突", detail: "临时分支先合回验证分支，feature 再合入", x: 452, y: 614, w: 200, h: NODE_H },
    { id: "wait", kind: "step", title: "停在需求页等待确认", x: 452, y: 496, w: 190, h: NODE_H },
    { id: "otherfix", kind: "step", title: "换一个 AI 在同一 feature 修复", x: 452, y: 924, w: 200, h: NODE_H },
  ];
}

type Edge = { from: string; to: string; label?: string; dashed?: boolean };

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

function anchor(node: FlowNode, side: "top" | "bottom" | "left" | "right") {
  if (side === "top") return { x: node.x + node.w / 2, y: node.y };
  if (side === "bottom") return { x: node.x + node.w / 2, y: node.y + node.h };
  if (side === "left") return { x: node.x, y: node.y + node.h / 2 };
  return { x: node.x + node.w, y: node.y + node.h / 2 };
}

function edgePath(from: FlowNode, to: FlowNode, index: number) {
  const down = to.y > from.y + from.h - 1;
  const sameColumn = Math.abs(from.x + from.w / 2 - (to.x + to.w / 2)) < 40;

  if (down && sameColumn) {
    const start = anchor(from, "bottom");
    const end = anchor(to, "top");
    return { d: `M ${start.x} ${start.y} L ${end.x} ${end.y}`, labelX: start.x + 10, labelY: (start.y + end.y) / 2 };
  }
  if (down) {
    const start = anchor(from, "bottom");
    const end = anchor(to, "top");
    const midY = start.y + 22;
    return {
      d: `M ${start.x} ${start.y} L ${start.x} ${midY} L ${end.x} ${midY} L ${end.x} ${end.y}`,
      labelX: (start.x + end.x) / 2,
      labelY: midY - 6,
    };
  }
  // 往左上回到主干
  const start = anchor(from, "left");
  const end = anchor(to, "right");
  const midX = start.x - 26 - index * 4;
  return {
    d: `M ${start.x} ${start.y} L ${midX} ${start.y} L ${midX} ${end.y} L ${end.x} ${end.y}`,
    labelX: midX - 4,
    labelY: (start.y + end.y) / 2,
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
  const baseY = node.kind === "decision" ? node.y + node.h / 2 - (hasDetail ? 12 : 5) : node.y + (hasDetail ? 20 : node.h / 2 - 5);
  lines.push({ text: node.title, y: baseY, cls: "rdw-flow-text" });
  if (hasDetail) {
    lines.push({ text: node.detail!, y: baseY + 15, cls: "rdw-flow-detail" });
  }
  if (value) {
    lines.push({ text: value, y: (hasDetail ? baseY + 30 : baseY + 15), cls: "rdw-flow-value" });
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
  const width = 680;
  const height = 1200;

  return (
    <div className="rdw-flow-wrap">
      <svg className="rdw-flow" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="项目研发流程图">
        <defs>
          <marker id="rdw-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--rdw-text-muted)" />
          </marker>
        </defs>

        {EDGES.map((edge, index) => {
          const from = map[edge.from];
          const to = map[edge.to];
          if (!from || !to) return null;
          const path = edgePath(from, to, index);
          return (
            <g key={`${edge.from}-${edge.to}`}>
              <path
                d={path.d}
                fill="none"
                stroke="var(--rdw-text-muted)"
                strokeWidth="1.2"
                strokeDasharray={edge.dashed ? "4 3" : undefined}
                markerEnd="url(#rdw-arrow)"
              />
              {edge.label ? (
                <text x={path.labelX} y={path.labelY} className="rdw-flow-label" textAnchor="middle">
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
