# Sarvam

Jiva works with [Sarvam](https://www.sarvam.ai/)'s own models and with the open models served through Sarvam Token Factory. All of them use one OpenAI-compatible endpoint:

```
https://api.sarvam.ai/v2/chat/completions
```

A config that still points at `/v1` is moved to `/v2` when the model client is created.

## Setup

Run `jiva setup`, choose **Sarvam**, and paste your API key. Or write the config yourself:

```json
{
  "models": {
    "reasoning": {
      "endpoint": "https://api.sarvam.ai/v2/chat/completions",
      "apiKey": "<your-sarvam-api-key>",
      "model": "sarvam-105b",
      "type": "reasoning",
      "reasoningEffortStrategy": "api_param"
    }
  }
}
```

To use another model, change `model`. Leave the limits out: Jiva fills them in per model.

## What Jiva sets per model

| Model | Context | Images | Reply budget | Requests/min | ₹ per 1M tokens: input / cached / output |
|---|---|---|---|---|---|
| `sarvam-105b` | 128K | no | 16384 | 60 | 10 / 0.25 / 25 |
| `sarvam-105b-conversations` | 32K | no | 2048 | 60 | 10 / 0.25 / 25 |
| `glm5.3` | 1M | no | 32768 | 50 | 126 / 20 / 390 |
| `glm5.3-flash` | 1M | yes | 32768 | 50 | 13.5 / 2.5 / 45 |
| `gemma4` | 256K | yes | 16384 | 50 | 35 / 10 / 90 |
| `deepseekv4.1-flash-1017` | 1M | yes | 32768 | 50 | 14 / 0.25 / 55 |
| `deepseekv4.1-flash-1017-interactive` | 1M | yes | 32768 | 50 | 25 / 0.5 / 105 |
| `qwen38-27b` | 256K | yes | 16384 | 50 | 18 / 5 / 230 |
| `deepseekv4-pro` * | 1M | no | 32768 | 50 | 115 / 4 / 350 |
| `kimi-k3.1-pro` * | 1M | yes | 32768 | 50 | 200 / 20 / 950 |
| `kimi-k3`, `mimo-v2.6-flash`, `mimo-v2.6-pro` * | 1M | yes | 32768 | 50 | not published |

\* Provisioned throughput: the API refuses these unless Sarvam has enabled them for your organisation.

- **Reply budget** is the default `max_tokens`. Sarvam has no lower cap than the context window, so raise it with `defaultMaxTokens` if you need longer replies.
- **Requests per minute** is the pay-as-you-go limit. Higher plans allow more: set `maxRequestsPerMinute`.
- **Images** go to the models that accept them. `"hasVision": false` turns that off.
- A model that is not in this table gets none of these defaults.

The 4096-token reply cap and 40 requests a minute that earlier versions of Jiva wrote into Sarvam configs no longer apply. They are removed when a `/v1` config is moved to `/v2`. If your config already points at `/v2` and still has them, delete both lines.

## Requests Jiva corrects and retries

- **Reasoning effort.** Some models accept only some values (the GLM models take `low`, `high` and `max`). Jiva reads the accepted values from the rejection, uses the nearest, and keeps using it.
- **Reply budget larger than the room left.** The prompt plus `max_tokens` must fit the context window. Jiva retries with a reply budget that fits, and condenses history earlier for models with small windows.

A rejected key (403 `invalid_api_key_error`) or an empty balance (402) is not retried.

## Usage and cost

Each response reports token counts, including cached and reasoning tokens, but no cost. Jiva prices them from the table above, in **rupees, excluding GST**, and keeps rupees apart from dollars in its totals.

- The prices were checked on 2026-12-05. The `sarvam-105b` and `deepseekv4.1-flash` prices are introductory, until the end of 2026.
- To use your own price, add `"pricing": { "promptPerM": 10, "completionPerM": 25, "cachedPromptPerM": 0.25, "currency": "INR" }` to the model config.
- Sarvam offers no API for balance or spend with an API key. For billed figures, open **Token Factory → Usage** in the [Sarvam dashboard](https://indus.sarvam.ai/token-factory/usage).

## Quick check

```bash
curl -s https://api.sarvam.ai/v2/chat/completions \
  -H "Authorization: Bearer $SARVAM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"sarvam-105b","messages":[{"role":"user","content":"What is 2+2?"}],"max_tokens":2000,"reasoning_effort":"low"}'
```

`GET https://api.sarvam.ai/v2/models` lists the models and their capabilities, without prices.

Keep your key in an environment variable or your local config. Never commit it.
