import type { ProviderConfig } from "./config";

/**
 * Provider presets. Anything OpenAI- or Anthropic-compatible works even if not listed:
 *   meelin providers add my-gw --kind openai --base-url https://gw.example.com/v1 --key-env GW_KEY
 * `${VAR}` / `${VAR:-default}` in baseUrl are expanded from the environment at call time.
 */
export interface Preset extends ProviderConfig {
  label: string;
  /** Suggested models: [default, planner, coder, reviewer, reflector, embedder?] */
  suggest?: Partial<Record<"default" | "planner" | "coder" | "reviewer" | "reflector" | "embedder", string>>;
  probe?: boolean; // local server: detected by asking its /models
  notes?: string;
}

export const PRESETS: Record<string, Preset> = {
  anthropic: {
    label: "Anthropic (Claude API)", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "ANTHROPIC_API_KEY",
    suggest: { default: "claude-sonnet-5-5", planner: "claude-opus-5-5", coder: "claude-sonnet-5-5", reviewer: "claude-sonnet-5-5", reflector: "claude-haiku-5-5" },
  },
  openai: {
    label: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY",
    suggest: { embedder: "text-embedding-3-small" },
  },
  omniroute: {
    label: "OmniRoute (local AI gateway, 290+ providers, fallback routing)", kind: "openai",
    baseUrl: "${OMNIROUTE_URL:-http://localhost:20128}/v1", apiKeyEnv: "OMNIROUTE_API_KEY",
    probe: true,
    notes: "Install: npx omniroute (or docker run -p 20128:20128 diegosouzapw/omniroute). Model ids are whatever you configured in OmniRoute.",
  },
  ollama: {
    label: "Ollama (local)", kind: "openai", baseUrl: "${OLLAMA_HOST:-http://localhost:11434}/v1",
    probe: true,
    suggest: { embedder: "nomic-embed-text" },
  },
  lmstudio: { label: "LM Studio (local)", kind: "openai", baseUrl: "http://localhost:1234/v1", probe: true },
  vllm: { label: "vLLM / llama.cpp server (local)", kind: "openai", baseUrl: "${VLLM_URL:-http://localhost:8000}/v1", probe: true },
  openrouter: { label: "OpenRouter", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  gemini: {
    label: "Google Gemini API (AI Studio)", kind: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY",
  },
  "vertex-gemini": {
    label: "Google Vertex AI — Gemini & Model Garden (OpenAI-compatible)", kind: "openai",
    baseUrl: "https://${VERTEX_LOCATION:-global}-aiplatform.googleapis.com/v1/projects/${VERTEX_PROJECT}/locations/${VERTEX_LOCATION:-global}/endpoints/openapi",
    apiKeyCommand: "gcloud auth print-access-token",
    notes: "Needs gcloud auth login + VERTEX_PROJECT. Model ids like google/gemini-2.5-pro.",
  },
  "vertex-claude": {
    label: "Google Vertex AI — Claude", kind: "vertex-anthropic",
    baseUrl: "https://${VERTEX_LOCATION:-global}-aiplatform.googleapis.com/v1/projects/${VERTEX_PROJECT}/locations/${VERTEX_LOCATION:-global}/publishers/anthropic/models",
    apiKeyCommand: "gcloud auth print-access-token",
    notes: "Needs gcloud auth login + VERTEX_PROJECT, Claude enabled in Model Garden.",
  },
  azure: {
    label: "Azure OpenAI / Azure AI Foundry", kind: "openai",
    baseUrl: "https://${AZURE_OPENAI_RESOURCE}.openai.azure.com/openai/v1", apiKeyEnv: "AZURE_OPENAI_API_KEY", authHeader: "api-key",
  },
  bedrock: {
    label: "AWS Bedrock (via Bedrock OpenAI-compatible endpoint)", kind: "openai",
    baseUrl: "https://bedrock-runtime.${AWS_REGION:-us-east-1}.amazonaws.com/openai/v1", apiKeyEnv: "AWS_BEARER_TOKEN_BEDROCK",
    notes: "Uses a Bedrock API key. For SigV4-only setups route through OmniRoute or LiteLLM.",
  },
  groq: { label: "Groq", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY" },
  deepseek: { label: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" },
  mistral: { label: "Mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY" },
  together: { label: "Together AI", kind: "openai", baseUrl: "https://api.together.xyz/v1", apiKeyEnv: "TOGETHER_API_KEY" },
  fireworks: { label: "Fireworks", kind: "openai", baseUrl: "https://api.fireworks.ai/inference/v1", apiKeyEnv: "FIREWORKS_API_KEY" },
  xai: { label: "xAI", kind: "openai", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY" },
  litellm: { label: "LiteLLM proxy", kind: "openai", baseUrl: "${LITELLM_URL:-http://localhost:4000}/v1", apiKeyEnv: "LITELLM_API_KEY" },
};

/**
 * Base URL as actually called. Accepts the shapes people really export: OLLAMA_HOST=127.0.0.1:11434 (no scheme),
 * 0.0.0.0 (a listen address, not a destination), a bare host (keeps the preset's port), a trailing slash.
 */
export function resolveBase(baseUrl: string): string {
  const missing = [...baseUrl.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map((m) => m[1]).filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Provider baseUrl has unset variables: set ${missing.map((k) => "$" + k).join(", ")} (${baseUrl})`);
  let s = expandEnv(baseUrl).trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const port = /^\$\{[A-Z0-9_]+:-https?:\/\/[^:/}]+:(\d+)/.exec(baseUrl)?.[1];
    const [, host, rest] = /^([^/]*)(.*)$/.exec(s)!;
    s = `http://${host}${port && !/:\d+$/.test(host) ? `:${port}` : ""}${rest}`;
  }
  return s
    .replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/i, "$1127.0.0.1")
    .replace("://global-aiplatform.googleapis.com", "://aiplatform.googleapis.com") // Vertex's global endpoint has no region prefix
    .replace(/([^:])\/{2,}/g, "$1/")
    .replace(/\/+$/, "");
}

export function expandEnv(s: string): string {
  return s.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? "");
}

/** Which presets look usable right now (key present or local server answering). */
export async function detectProviders(): Promise<{ name: string; reason: string }[]> {
  const found: { name: string; reason: string }[] = [];
  const probes: Promise<void>[] = [];
  for (const [name, p] of Object.entries(PRESETS)) {
    if (p.apiKeyEnv && process.env[p.apiKeyEnv] && !p.probe) found.push({ name, reason: `$${p.apiKeyEnv} set` });
    if (p.probe) {
      probes.push(
        fetch(`${resolveBase(p.baseUrl)}/models`, { signal: AbortSignal.timeout(600) })
          .then((r) => { if (r.status < 500) found.push({ name, reason: `server at ${new URL(resolveBase(p.baseUrl)).host}` }); })
          .catch(() => {}),
      );
    }
  }
  if (process.env.VERTEX_PROJECT && Bun.which("gcloud")) found.push({ name: "vertex-claude", reason: "VERTEX_PROJECT + gcloud" });
  await Promise.all(probes);
  return found;
}
