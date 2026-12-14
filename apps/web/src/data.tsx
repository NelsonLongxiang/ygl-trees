/**
 * One live dashboard subscription for the whole shell (SSE first, 10s poll
 * fallback — see api.ts subscribeDashboard). Routes read it via useDashboard();
 * switching routes never reconnects, and a refresh never resets view state
 * (DESIGN.md: selection state is sacred).
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { subscribeDashboard, type DashboardData, type DashboardRequestError } from "./api";

interface DashboardState {
  data: DashboardData | null;
  error: string | null;
  /** Set only when the WebUI itself answered with an error status: the WebUI is running and the problem
   *  is behind it. Absent when the request never reached it (not running) and for SSE-only problems. */
  failure?: DashboardRequestError | null;
}

export const DashboardContext = createContext<DashboardState>({ data: null, error: null });

export function useDashboard(): DashboardState {
  return useContext(DashboardContext);
}

export function DashboardProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DashboardState>({ data: null, error: null });

  useEffect(() => subscribeDashboard(
    (data) => setState({ data, error: null }),
    (error, failure) => setState((prev) => {
      // An HTTP reason can arrive after a generic EventSource error on first load.
      if (prev.error && (prev.failure?.reason || !failure?.reason)) return prev;
      return { ...prev, error, failure };
    })
  ), []);

  return <DashboardContext.Provider value={state}>{children}</DashboardContext.Provider>;
}
