// The code stored on a failed turn: the error's message when it is a plain
// code (upper case and underscores), otherwise TURN_FAILED. Free text, which
// could carry a provider's message or a key, is never stored.
export function turnFailureCode(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z_]{1,60}$/.test(message) ? message : "TURN_FAILED";
}
