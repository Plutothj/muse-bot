# Provider-bound cloud model selection

The app presents Tencent TokenHub, DeepSeek, Kimi/Moonshot, SiliconFlow and OpenAI. Presets define endpoints, not guessed model IDs. Model catalogs come from the selected provider using the supplied key. SiliconFlow discovery uses `sub_type=chat`; other catalogs exclude known non-chat model families. Discovery does not prove chat/tool compatibility; selecting a model performs a small potentially billable chat request with a tool schema, without sending user conversations or executing any tools.

## Deployment

- Deploy the backend and app changes together. Set `BOT_API_TOKEN` and connect the app with the same token. Provider configuration and model mutation endpoints refuse unauthenticated deployments.
- Use HTTPS between the app and a remote backend. The key is transmitted to that backend; this is not device-only storage.
- Credentials and discovered catalogs are encrypted with AES-256-GCM in `.muse/model-providers` (override using `MUSE_MODEL_VAULT_DIR`). Protect this directory with OS permissions and persistent storage. Back up `master.key` and the encrypted files together. Encryption does not protect against someone who can read both; use a restricted service account and encrypted disk/volume in production.
- Environment keys remain usable: `TENCENT_TOKENHUB_API_KEY`, `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`, `SILICONFLOW_API_KEY`, `OPENAI_API_KEY`. An explicitly saved key takes precedence. Empty key input reuses the saved/environment key, never erases it.
- Fetching models only previews configuration. The key/catalog are replaced only after the selected model passes validation. Failed discovery/validation preserves the old credential record. Global selection and thread selection also validate before switching.
- Existing automatic routing still uses server model defaults. Configuring a provider does not automatically rewrite fast/heavy/vision models or background-agent settings. Existing unverified model rows offer reconfiguration, not an assumed working choice.
- Preserve the complete model ID returned upstream, including any organization prefix. The request uses separate provider and model identifiers, and the saved provider endpoint and key.

## Checks

Run `npx vitest run --config vitest.models.config.ts` and `npx tsc --noEmit`. Real account permissions, quotas and stream behavior still require a smoke test with that account; a successful probe is not a guarantee of future availability.
