import { costOf, type Price } from './cost.ts';
import type { Capabilities, Size, Usage } from './types.ts';

export interface Scenarios {
  /** Each command in its own sandbox. Exposes minimum charges and rounding. */
  thousand_30s_commands: number;
  idle_8h_running: number;
  /** null when the provider has no pause. */
  idle_8h_paused: number | null;
  agent_8h_x_21_days: number;
  plan_usd_month: number;
  plan_per_task_at_1000: number;
  plan_per_task_at_100000: number;
}

/** Share of CPU assumed busy in the agent-month scenario. Only matters where CPU is billed on active time. */
export const ASSUMED_ACTIVE = 0.2;

export function scenarios(p: Price, size: Size, caps: Capabilities): Scenarios {
  const h = 3_600_000;
  const use = (state: 'running' | 'paused', ms: number, active: number, n = 1): Usage => ({
    segments: Array.from({ length: n }, () => ({ state, ms })), size, cpuActiveMs: ms * n * size.vcpus * active, creations: n, egressGiB: 0,
  });
  return {
    thousand_30s_commands: costOf(p, use('running', 30_000, 1, 1000)).usd,
    idle_8h_running: costOf(p, use('running', 8 * h, 0)).usd,
    idle_8h_paused: caps.pause === 'yes' ? costOf(p, { ...use('paused', 8 * h, 0), creations: 0 }).usd : null,
    agent_8h_x_21_days: costOf(p, use('running', 8 * h, ASSUMED_ACTIVE, 21)).usd,
    plan_usd_month: p.plan.usd_month,
    plan_per_task_at_1000: p.plan.usd_month / 1000,
    plan_per_task_at_100000: p.plan.usd_month / 100_000,
  };
}
