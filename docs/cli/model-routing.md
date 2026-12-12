# Model routing

Gemini CLI includes a model routing feature that automatically switches to a
fallback model in case of a model failure. This feature is enabled by default
and provides resilience when the primary model is unavailable.

## How it works

Model routing is managed by the `ModelAvailabilityService`, which monitors model
health and automatically routes requests to available models based on defined
policies.

1.  **Model failure:** If the currently selected model fails (for example, due
    to quota or server errors), the CLI will initiate the fallback process.

2.  **User consent:** Depending on the failure and the model's policy, the CLI
    may prompt you to switch to a fallback model (by default always prompts
    you).

    Some internal utility calls (such as prompt completion and classification)
    use a silent fallback chain for `gemini-2.5-flash-lite` and will fall back
    to `gemini-2.5-flash` and `gemini-2.5-pro` without prompting or changing the
    configured model.

3.  **Model switch:** If approved, or if the policy allows for silent fallback,
    the CLI will use an available fallback model for the current turn or the
    remainder of the session.

### Local Model Routing (Experimental)

Gemini CLI supports using a local model for routing decisions. When configured,
Gemini CLI will use a locally-running **Gemma** model to make routing decisions
(instead of sending routing decisions to a hosted model). This feature can help
reduce costs associated with hosted model usage while offering similar routing
decision latency and quality.

The easiest way to set this up is using the automated `gemini gemma setup`
command.

For more details on how to configure local model routing, see
[`gemini gemma` — Local Model Routing Setup](../core/gemma-setup.md).

### Model selection precedence

The model used by Gemini CLI is determined by the following order of precedence:

1.  **`--model` command-line flag:** A model specified with the `--model` flag
    when launching the CLI will always be used.
2.  **`GEMINI_MODEL` environment variable:** If the `--model` flag is not used,
    the CLI will use the model specified in the `GEMINI_MODEL` environment
    variable.
3.  **`model.name` in `settings.json`:** If neither of the above are set, the
    model specified in the `model.name` property of your `settings.json` file
    will be used.
4.  **Local model (experimental):** If the Gemma local model router is enabled
    in your `settings.json` file, the CLI will use the local Gemma model
    (instead of Gemini models) to route the request to an appropriate model.
5.  **Default model:** If none of the above are set, the default model will be
    used. The default model is `auto`.

## Configurable numerical routing

When numerical routing is active for an `auto` model, Gemini CLI scores each
turn from `1` to `100` (using a single Flash/Pro threshold when no custom rules
are set). Configuring `modelConfigs.numericalRouting` in `settings.json` enables
numerical scoring for any `auto` model and maps ascending score bands to
specific models or aliases.

```json
{
  "modelConfigs": {
    "numericalRouting": [
      { "maxScore": 9, "model": "gemma-4-26b-a4b-it" },
      { "maxScore": 29, "model": "gemini-2.5-flash" },
      { "maxScore": 79, "model": "flash" },
      { "maxScore": 100, "model": "pro" }
    ]
  }
}
```

<!-- prettier-ignore -->
> [!NOTE]
> You must restart Gemini CLI after changing `modelConfigs.numericalRouting` for
> the new rules to take effect.

### How score bands work

Gemini CLI evaluates `modelConfigs.numericalRouting` from lowest to highest
`maxScore` and selects the first rule where `score <= maxScore`. Each rule must
follow these requirements:

- **Strictly ascending integer bounds:** Every `maxScore` must be an integer
  from `1` to `100`, and each rule's `maxScore` must be strictly greater than
  the previous rule's `maxScore`.
- **Supported targets:** Set `model` to a concrete model ID (such as
  `gemma-4-26b-a4b-it` or `gemini-2.5-flash`), a built-in tier alias
  (`flash-lite`, `flash`, or `pro`), or a custom alias defined in
  `modelConfigs.customAliases`. You can't use `auto` aliases, `none`, or
  `models/` prefixes.
- **Implicit fallback vs. explicit ceiling:** If your final rule's `maxScore` is
  below `100`, Gemini CLI adds an implicit catch-all band up to `100` that
  routes to `pro`. If your final rule sets `maxScore` to `100`, that model acts
  as an explicit ceiling and Gemini CLI doesn't escalate to `pro`, even if the
  classifier encounters an error.
- **Fail-closed validation:** If `modelConfigs.numericalRouting` contains
  invalid entries, Gemini CLI logs a warning and falls back to default routing.

### Availability fallback and workspace overrides

Custom score bands work with quota-aware model availability checks and support
per-workspace overrides in `.gemini/settings.json`:

- **Quota-aware availability cascade:** If the model for a matched score band is
  unavailable (for example, due to exhausted quota or service errors), Gemini
  CLI tries the closest lower configured band first, then steps up to the next
  higher band. Auto-routing stays active as long as at least one configured band
  target is available.
- **Workspace replacement:** `modelConfigs.numericalRouting` uses replacement
  merging across scopes rather than array concatenation. A workspace rule list
  replaces your user-level rules, and setting `"numericalRouting": []` in a
  workspace `settings.json` disables your user-level rules for that workspace.

### Precedence and model limits

Keep these routing interactions and model limits in mind when configuring score
bands:

- **Explicit model overrides:** Selecting an explicit model with `--model`,
  `GEMINI_MODEL`, or a non-`auto` `model.name` bypasses numerical routing.
- **Plan Mode precedence:** `general.plan.modelRouting` (enabled by default)
  runs before numerical classification and takes precedence while Plan Mode is
  active. Disable `general.plan.modelRouting` if you want numerical score bands
  to govern Plan Mode turns too.
- **Context window limits for Gemma 4:** Pre-routing token checks run against
  the `auto` context limit before Gemini CLI picks a score band. Hosted Gemma 4
  models (such as `gemma-4-26b-a4b-it`) have a 256K token context window limit,
  so avoid routing very large sessions to them if your conversation approaches
  that limit.
- **Local Gemma vs. hosted Gemma 4:** The local LiteRT-LM Gemma integration acts
  only as a routing classifier, not as a chat target model. To handle simple
  chat turns with Gemma, target a hosted Gemma 4 model ID like
  `gemma-4-26b-a4b-it`. To score turns locally with LiteRT-LM Gemma, see
  [Manual local model routing setup](../core/local-model-routing.md#classifier-mode).
