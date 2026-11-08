const DEFAULT_MAX_ERROR_DETAILS_LENGTH = 1500;

function clipText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function formatErrorDetails(
  error: unknown,
  maxLength = DEFAULT_MAX_ERROR_DETAILS_LENGTH,
): string {
  let details = "";

  if (error instanceof Error) {
    details = error.stack ?? `${error.name}: ${error.message}`;
  } else if (typeof error === "string") {
    details = error;
  } else {
    try {
      details = JSON.stringify(error, null, 2);
    } catch {
      details = String(error);
    }
  }

  const normalized = details.trim();
  if (!normalized || normalized === "{}" || normalized === "[object Object]") {
    return "unknown error";
  }

  return clipText(normalized, maxLength);
}

/**
 * Short, user-facing error summary: the message/description rather than a
 * stack trace, so a Telegram reply can state what actually failed.
 */
export function formatErrorSummary(
  error: unknown,
  maxLength = DEFAULT_MAX_ERROR_DETAILS_LENGTH,
): string {
  let summary = "";

  if (error instanceof Error) {
    summary = error.message || error.name;
  } else if (typeof error === "string") {
    summary = error;
  } else if (error && typeof error === "object") {
    const description = Reflect.get(error, "description");
    const message = Reflect.get(error, "message");
    const nested = Reflect.get(error, "error");
    if (typeof description === "string" && description.trim()) {
      summary = description;
    } else if (typeof message === "string" && message.trim()) {
      summary = message;
    } else if (typeof nested === "string" && nested.trim()) {
      summary = nested;
    }
  }

  const normalized = summary.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return formatErrorDetails(error, maxLength);
  }

  return clipText(normalized, maxLength);
}
