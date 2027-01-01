/** Write a warning through the host's current logger without making execution depend on it. */
export function warn(
  component: string,
  meta: { event: string; [key: string]: unknown },
  message = meta.event,
): void {
  void import('../../core/logging/loggerFactory.js')
    .then(({ createLogger }) => createLogger(component).warn(message, meta))
    .catch(() => undefined);
}
