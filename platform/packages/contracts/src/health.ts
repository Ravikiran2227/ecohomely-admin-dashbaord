/**
 * Health and readiness. plan.md §3.4 module 14 (platform), §12 Phase 1 exit
 * criterion: "/v1/health green in all 3 envs".
 *
 * Health and readiness are deliberately separate. Health says the process is
 * alive; readiness says it can serve traffic. Cloud Run needs the distinction
 * so it does not route requests to an instance whose dependencies are not up.
 */

import { z } from 'zod';
import { strict } from './common.js';

export const HealthResponseSchema = strict({
  status: z.literal('ok'),
  version: z.string(),
  env: z.enum(['local', 'dev', 'staging', 'prod']),
  uptimeSeconds: z.number().nonnegative(),
});

export const DependencyStatusSchema = strict({
  name: z.string(),
  status: z.enum(['up', 'down', 'degraded', 'skipped']),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().optional(),
});

export const ReadinessResponseSchema = strict({
  status: z.enum(['ready', 'not_ready']),
  checks: z.array(DependencyStatusSchema),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type ReadinessResponse = z.infer<typeof ReadinessResponseSchema>;
