const MAX_DETAIL = 300;

/** A model error as a person wants to read it: the provider's own message, not its JSON. */
export function describeModelFailure(error: string): string {
  const match = error.match(/^API error \((\d+)\): ([\s\S]*)$/);
  if (!match) return error;
  const [, status, rest] = match;
  // OpenRouter errors have our own advice after the body; keep it as it is.
  const at = rest.indexOf('\n[OpenRouter]');
  const body = at < 0 ? rest : rest.slice(0, at);
  const advice = at < 0 ? '' : rest.slice(at);

  let detail = body;
  try {
    const json = JSON.parse(body);
    const message = json?.error?.message ?? json?.message ?? json?.error;
    if (typeof message === 'string' && message.trim()) detail = message;
  } catch {
    // Not JSON (an HTML error page, plain text): shown as it is.
  }
  detail = detail.replace(/\s+/g, ' ').trim();
  if (detail.length > MAX_DETAIL) detail = `${detail.slice(0, MAX_DETAIL)}...`;

  return `API error (${status}): ${detail || 'no details given'}${advice}`;
}

/** What to check, for the failures a wrong setting usually causes. */
export function modelFailureHint(error: string): string | undefined {
  if (/^API error \(403\).*EntitlementError/s.test(error)) {
    return 'This key has no OpenCode Go subscription: see https://opencode.ai/console/go';
  }
  if (/isn't included in OpenCode Go/.test(error)) return 'Pick an OpenCode Go model with `jiva setup`.';
  if (/^API error \(401\)|invalid_api_key/.test(error)) return 'The API key was rejected.';
  if (/^API error \(404\)/.test(error)) return 'Check the endpoint URL and the model name.';
  return undefined;
}
