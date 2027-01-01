import { createLogger } from '../../core/logging/loggerFactory.js';

/** Writes a warning through the logger the host has set at this moment. A logger that fails stops nothing. */
export function warn(
  component: string,
  meta: { event: string; [key: string]: unknown },
  message = meta.event,
): void {
  try {
    createLogger(component).warn(message, meta);
  } catch {
    // The run goes on without the line.
  }
}
