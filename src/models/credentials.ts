/** Hosted providers that always need a key. Anything else (Ollama, LM Studio, a private server) may not. */
const HOSTED = /(^|\.)(sarvam\.ai|olakrutrim\.com|groq\.com|together\.xyz|together\.ai|openrouter\.ai|synthetic\.new|opencode\.ai|openai\.com|anthropic\.com|googleapis\.com)$/;

export function mayBeKeyless(endpoint: string | undefined): boolean {
  try {
    const { hostname } = new URL(endpoint ?? '');
    return hostname !== '' && !HOSTED.test(hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Whether a configured model can be called: a key, Google ADC, or a model on an endpoint that needs neither. */
export function hasCredentials(
  model: { endpoint?: string; apiKey?: string; useGoogleADC?: boolean; model?: string; defaultModel?: string } | undefined,
): boolean {
  if (!model) return false;
  if (model.apiKey || model.useGoogleADC) return true;
  return !!(model.defaultModel || model.model) && mayBeKeyless(model.endpoint);
}
