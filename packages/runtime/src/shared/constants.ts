/**
 * Scheduler-only compile-time constants.
 *
 * All workflow values are sourced from WorkflowConfig via getWorkflowConfig().
 * Import config functions from '../infrastructure/config/manager.js' instead.
 *
 * This file is kept minimal: only values that are truly scheduler/isolator
 * internal and have no counterpart in any Config interface.
 */

/**
 * Scheduler retry / delay constants.
 */
export const TIMEOUTS = {
  /** Default tmux session wait timeout (2 hours) — used by TmuxClient methods */
  TMUX_SESSION_TIMEOUT: 2 * 60 * 60 * 1000,
} as const;
