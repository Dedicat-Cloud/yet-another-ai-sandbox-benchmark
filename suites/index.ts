import { agentTask } from './agent_task.ts';
import { pauseResume } from './pause_resume.ts';
import { startup } from './startup.ts';
import { yabs } from './yabs.ts';
import type { Suite } from './types.ts';

export const SUITES: ReadonlyMap<string, Suite> = new Map([startup, pauseResume, agentTask, yabs].map((s) => [s.id, s]));
