import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ChatOllama } from '@langchain/ollama';
import { ChatOpenAI } from '@langchain/openai';
import { ChatOpenRouter } from '@langchain/openrouter';

import { type LLM, LLMProvider } from '#types.js';

import { config } from '#utils/config.js';

// Cloud providers reached through their own OpenAI-compatible endpoint — no self-hosted url/concurrency to configure.
const OPENAI_COMPATIBLE_BASE_URL: Partial<Record<LLMProvider, string>> = {
  [LLMProvider.Gemini]:
    'https://generativelanguage.googleapis.com/v1beta/openai',
  [LLMProvider.Groq]: 'https://api.groq.com/openai/v1',
};

// ChatOllama has no timeout option, only a custom fetch.
const fetchWithTimeout: typeof fetch = (input, init) =>
  fetch(input, {
    ...init,
    signal: init?.signal
      ? AbortSignal.any([
          init.signal,
          AbortSignal.timeout(config.generation.modelCallTimeoutMs),
        ])
      : AbortSignal.timeout(config.generation.modelCallTimeoutMs),
  });

export function buildChatModel(
  modelConfig: LLM,
  reasoning: boolean,
  {
    presencePenalty,
    maxTokens,
  }: { presencePenalty?: number; maxTokens?: number } = {},
): BaseChatModel {
  const apiKey = config.generation.provider[modelConfig.provider].apiKey;

  if (modelConfig.provider === LLMProvider.Ollama) {
    return new ChatOllama({
      model: modelConfig.model,
      temperature: config.generation.temperature,
      baseUrl: config.generation.provider[modelConfig.provider].url,
      think: reasoning,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      numPredict: maxTokens,
      fetch: fetchWithTimeout,
    });
  }

  if (modelConfig.provider === LLMProvider.Sglang) {
    return new ChatOpenAI({
      model: modelConfig.model,
      temperature: config.generation.temperature,
      // sglang doesn't check the key, but the OpenAI client requires a non-empty one.
      apiKey: apiKey || 'sglang-no-auth-required',
      configuration: {
        baseURL: `${config.generation.provider[modelConfig.provider].url}/v1`,
        // Splits SGLang's Prometheus metrics by client; see docs/sglang-deployment.md "Load by client".
        defaultHeaders: {
          'x-custom-labels': JSON.stringify({ client: 'langgraph-harness' }),
        },
      },
      // The OpenAI client retries a call it timed out itself (up to 6 times), so a stall gets one retry before the run's own limit ends it.
      timeout: config.generation.modelCallTimeoutMs,
      maxTokens,
      modelKwargs: {
        chat_template_kwargs: { enable_thinking: reasoning },
        ...(presencePenalty && { presence_penalty: presencePenalty }),
      },
    });
  }

  const compatibleBaseUrl = OPENAI_COMPATIBLE_BASE_URL[modelConfig.provider];
  if (compatibleBaseUrl) {
    return new ChatOpenAI({
      model: modelConfig.model,
      temperature: config.generation.temperature,
      apiKey,
      configuration: { baseURL: compatibleBaseUrl },
      timeout: config.generation.modelCallTimeoutMs,
      maxTokens,
      // Both Gemini and Groq's OpenAI-compatible endpoints read reasoning effort from this same field.
      modelKwargs: { reasoning_effort: reasoning ? 'high' : 'low' },
    });
  }

  // ChatOpenRouter takes no timeout or fetch option, so only a per-call `timeout` bounds these calls.
  return new ChatOpenRouter({
    model: modelConfig.model,
    temperature: config.generation.temperature,
    apiKey,
    maxTokens,
    modelKwargs: { reasoning: { enabled: reasoning } },
  });
}
