import type { Provider } from "./index";
import { getDailyNeuronStatus } from "../analytics";
import { getSettings } from "../settings";

interface WorkersAiTextResult {
  response?: string | null;
  choices?: { message?: { content?: string | null }; text?: string | null }[];
  usage?: {
    neurons?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class NeuronQuotaExceededError extends Error {
  usedNeurons: number;
  freePerDay: number;
  resetsAtMs: number;
  constructor(usedNeurons: number, freePerDay: number, resetsAtMs: number) {
    super(`Daily free neuron limit reached (${usedNeurons}/${freePerDay}). Resumes at next UTC day.`);
    this.name = "NeuronQuotaExceededError";
    this.usedNeurons = usedNeurons;
    this.freePerDay = freePerDay;
    this.resetsAtMs = resetsAtMs;
  }
}

function estimateFallbackNeurons(
  opts: { messages: Array<{ content: string }>; model: string },
  usage: WorkersAiTextResult["usage"],
  outputText: string,
): number {
  if (typeof usage?.neurons === "number" && Number.isFinite(usage.neurons)) {
    return Math.round(usage.neurons * 10) / 10;
  }
  const inputChars = opts.messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  const promptTokens = usage?.prompt_tokens ?? Math.ceil(inputChars / 4);
  const completionTokens = usage?.completion_tokens ?? Math.ceil(outputText.length / 4);
  // Conservative average estimate for Workers AI text generation (~0.025–0.05 neurons per token weighted)
  const isLarge = opts.model.includes("70b") || opts.model.includes("72b");
  const factor = isLarge ? 0.08 : 0.035;
  return Math.max(8, Math.round((promptTokens * 0.5 + completionTokens * 1.5) * factor));
}

/** Cloudflare Workers AI — billed in Neurons (10,000 free per day). */
export const workersAi: Provider = {
  id: "workers-ai",
  async generate(env, opts) {
    const [settings, quota] = await Promise.all([getSettings(env), getDailyNeuronStatus(env)]);
    if (settings.autoStopAtFreeLimit !== false && quota.limitReached) {
      throw new NeuronQuotaExceededError(quota.usedNeurons, quota.freePerDay, quota.resetsAtMs);
    }

    // The AI binding's types are keyed by model name; we pick models at runtime.
    const run = env.AI.run.bind(env.AI) as unknown as (model: string, input: unknown) => Promise<WorkersAiTextResult>;
    const res = await run(opts.model, {
      messages: opts.messages,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
    });
    const text = (res.response ?? res.choices?.[0]?.message?.content ?? res.choices?.[0]?.text ?? "").trim();
    if (!text) throw new Error(`Empty response from ${opts.model}`);
    const neurons = estimateFallbackNeurons(opts, res.usage, text);
    return { text, provider: "workers-ai", model: opts.model, neurons };
  },
};
