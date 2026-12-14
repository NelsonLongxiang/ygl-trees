/**
 * Workbench shell: header (wordmark · view nav · project · theme switch) over
 * one routed view. Hash history keeps api/* paths relative, so the static build
 * still works from any sub-path; webui serve needs no route table.
 */
import { HashRouter, Link, NavLink, Outlet, Route, Routes } from "react-router";
import { Alert, Card, Layout, Typography } from "antd";
import { useDashboard, DashboardProvider } from "./data";
import type { DashboardRequestError } from "./api";
import { ThemeProvider, ThemeToggle } from "./theme";
import { ToneTag } from "./ToneTag";
import { C } from "./tokens";
import {
  ArtifactsPage, GraphPage, OverviewPage, PipelinePage, TreePage, VerifyPage,
} from "./pages";

const { Header, Content } = Layout;
const { Text } = Typography;

/** View nav — terse nouns (DESIGN.md content fundamentals); path = route. */
export const VIEWS = [
  { path: "/", label: "概览" },
  { path: "/pipeline", label: "研究管线" },
  { path: "/tree", label: "科技树" },
  { path: "/graph", label: "知识图谱" },
  { path: "/verify", label: "验证器" },
  { path: "/artifacts", label: "产出工件" },
] as const;

function ProjectTag() {
  const { data } = useDashboard();
  if (data?.brief?.project) {
    return (
      <ToneTag color={C.success} style={{ marginInlineEnd: 0 }}>
        {data.brief.project.name}
        {data.brief.selection_source && (
          <span style={{ opacity: 0.65, marginLeft: 6 }}>· {data.brief.selection_source}</span>
        )}
      </ToneTag>
    );
  }
  if (data?.unselected) return <ToneTag color={C.warning} style={{ marginInlineEnd: 0 }}>未选择项目</ToneTag>;
  return null;
}

/** Plain links, not antd Menu: six fixed views need no overflow/submenu machinery
 *  (and Menu costs ~25 kB against the web_dist ratchet). Styles: app.css .yt-nav. */
function ViewNav() {
  return (
    <nav className="yt-nav" aria-label="视图">
      {VIEWS.map((v) => (
        <NavLink key={v.path} to={v.path} end={v.path === "/"}>
          {v.label}
        </NavLink>
      ))}
    </nav>
  );
}

function Shell() {
  const { data, error, failure } = useDashboard();

  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          borderBottom: `1px solid ${C.border}`,
          position: "sticky",
          top: 0,
          zIndex: 10,
        }}
      >
        <Link to="/" style={{ display: "flex", alignItems: "baseline", gap: 10, whiteSpace: "nowrap" }}>
          <Text style={{ fontSize: 20, fontWeight: 700, color: C.text }}>ygl-trees</Text>
          <Text type="secondary" style={{ fontSize: 13 }}>研究工作台</Text>
        </Link>
        <ViewNav />
        <ProjectTag />
        <ThemeToggle />
      </Header>

      <Content style={{ padding: 24, maxWidth: 1360, margin: "0 auto", width: "100%" }}>
        {/* Never hide an error behind loaded data: before the first payload it is
            "unreachable"; after it, the live channel broke and the view is stale. */}
        {error && !data && <FirstLoadError error={error} failure={failure ?? null} />}
        {error && data && (
          <Alert
            type="warning"
            title="实时更新中断——当前为最近一次数据"
            description={<Text type="secondary">{error}</Text>}
            showIcon
            style={{ marginBottom: 16 }}
          />
        )}
        {!data && !error && <Card loading style={{ marginBottom: 16 }} />}
        <Outlet />
      </Content>
    </Layout>
  );
}

/** Before the first payload there are two different faults and the user must be able to tell them apart:
 *  the WebUI is not running (nothing answered, or a proxy answered instead of it), or the WebUI is up and
 *  the workspace behind it cannot be read. A PG workspace answers 503 with a redacted reason. Only a reason
 *  the server put in its own response is shown; the server is what redacts it. */
export function FirstLoadError({ error, failure }: { error: string; failure: DashboardRequestError | null }) {
  if (failure?.reason) {
    return (
      <Alert
        type="error"
        title={`后端读取失败（HTTP ${failure.status}）`}
        description={
          <div>
            <div>WebUI 在运行，但读不到工作区的数据。服务端给出的原因（已脱敏）：</div>
            <Text code>{failure.reason}</Text>
          </div>
        }
        showIcon
        style={{ marginBottom: 16 }}
      />
    );
  }
  return (
    <Alert
      type="error"
      title="API 不可达"
      description={
        <div>
          <div>没有拿到 WebUI 的数据。确认它已启动：</div>
          <Text code>ygl-trees webui serve --port 8642</Text>
          <div>{error}</div>
        </div>
      }
      showIcon
      style={{ marginBottom: 16 }}
    />
  );
}

/** Route table — exported so tests can mount it under a MemoryRouter. */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Shell />}>
        <Route index element={<OverviewPage />} />
        <Route path="pipeline" element={<PipelinePage />} />
        <Route path="tree" element={<TreePage />} />
        <Route path="graph" element={<GraphPage />} />
        <Route path="verify" element={<VerifyPage />} />
        <Route path="artifacts" element={<ArtifactsPage />} />
        <Route path="*" element={<OverviewPage />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <DashboardProvider>
        <HashRouter>
          <AppRoutes />
        </HashRouter>
      </DashboardProvider>
    </ThemeProvider>
  );
}
