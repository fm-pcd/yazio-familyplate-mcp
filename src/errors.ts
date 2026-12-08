/**
 * Tool errors: an upstream failure becomes a readable tool result instead of a
 * crash, and a session Yazio no longer accepts is reported to the Worker so it
 * can answer 401 and have the client renew.
 */

import { YazioApiError, YazioShapeError } from "./yazio/api";

/** Yazio refuses a write whose user agent it does not recognise. */
function isVersionBlocked(error: YazioApiError): boolean {
  return error.status === 403 && error.body.includes("version_blocked");
}

/** A session Yazio has invalidated; only a new token gets past it. */
function isSessionRejected(error: unknown): boolean {
  return error instanceof YazioApiError && error.status === 401;
}

function describe(error: unknown): string {
  if (error instanceof YazioApiError) {
    const detail = error.body ? ` It said: ${error.body}` : "";
    if (isSessionRejected(error)) return `Yazio no longer accepts this session.${detail}`;
    if (isVersionBlocked(error)) {
      return (
        "Yazio refused the write because it does not recognise this client. That is a bug in " +
        "the connector, not something the user can fix."
      );
    }
    return `Yazio answered ${error.status}.${detail}`;
  }

  if (error instanceof YazioShapeError) {
    return `Yazio answered in an unexpected shape; its API is unofficial and may have changed. ${error.message}`;
  }

  return error instanceof Error ? error.message : String(error);
}

/** Turn an upstream failure into a readable tool error instead of a crash. */
export function toolError(error: unknown, onSessionRejected?: () => void) {
  if (isSessionRejected(error)) onSessionRejected?.();
  return { content: [{ type: "text" as const, text: describe(error) }], isError: true };
}
