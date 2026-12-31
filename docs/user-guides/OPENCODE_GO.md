# OpenCode Go

[OpenCode Go](https://opencode.ai/docs/console/go/) is a subscription from OpenCode that serves many
models with one API key. Jiva supports it as a provider of its own.

## Set up

1. Subscribe to Go and create an API key in the [OpenCode console](https://opencode.ai/console/go).
2. Run `jiva setup` and choose **OpenCode Go (subscription)**.
3. Paste the key and pick a model from the list. There is no endpoint to type.

The list comes from OpenCode, so it shows what the plan includes today, with each model's context
size, whether it reads images, whether your prompts may be used for training, and whether it is
limited to some regions.

## Configuration

What the wizard writes, if you prefer to edit `~/.jiva/config.json`:

```json
{
  "models": {
    "reasoning": {
      "name": "reasoning",
      "type": "reasoning",
      "endpoint": "https://opencode.ai/inference/go/openai/v1/chat/completions",
      "apiKey": "your-opencode-key",
      "defaultModel": "deepseek-v4.1-flash"
    }
  }
}
```

Jiva fills in the rest: replies are streamed and reasoning effort is sent as an API parameter.

## What Jiva sends

Go asks coding agents to identify themselves, so requests carry `User-Agent: jiva/<version>` and an
`x-opencode-session` header that stays the same for one conversation, including when you resume it.
Every chat model is reached through the Chat Completions API.

## Limits and errors

One allowance is shared by all Go models, with 5-hour, weekly and monthly windows. When one is used
up, Jiva stops at once and says which and when it resets. You can then wait, pick a free model, or
turn on "Use balance" in the console.

| Message | What to do |
|---|---|
| The API key was rejected | Check the key in `jiva setup`. |
| This key has no OpenCode Go subscription | Subscribe, or use the key of the workspace that has Go. |
| Model ... isn't included in OpenCode Go | Pick another model with `jiva setup`. |

Cost is shown as unknown or zero: the plan is a flat subscription and Jiva does not estimate what a
request used of it.

Use your own key, and follow [OpenCode's terms](https://opencode.ai/legal/terms-of-service).
