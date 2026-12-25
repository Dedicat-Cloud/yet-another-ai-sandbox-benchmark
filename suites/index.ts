import { agentTask } from './agent_task.ts';
import { pauseResume } from './pause_resume.ts';
import { startup } from './startup.ts';
import type { Suite } from './types.ts';

export const SUITES: ReadonlyMap<string, Suite> = new Map([startup, pauseResume, agentTask].map((s) => [s.id, s]));
