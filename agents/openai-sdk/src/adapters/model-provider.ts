// model-provider.ts
// Points the Agents SDK at OpenAI or any OpenAI-compatible server (Groq, etc.).
// Call once at startup, before creating any Agent.

import OpenAI from "openai";
import { setDefaultOpenAIClient, setOpenAIAPI, setTracingDisabled } from "@openai/agents";
import type { AppConfig } from "../config.js";

/** Returns false when the server has no key of its own: then every user must add theirs (Settings → API keys). */
export function configureModelProvider(config: AppConfig): boolean {
  const { apiKey, baseURL, api } = config.openai;
  // A local OpenAI-compatible server (Ollama, vLLM, llama.cpp) needs no real key; the SDK only requires a string.
  if (!apiKey && !baseURL) {
    console.error("[model] no server OPENAI_API_KEY: only users with their own key (Settings → API keys) can chat");
    setOpenAIAPI(api);
    return false;
  }
  setDefaultOpenAIClient(new OpenAI({ apiKey: apiKey || "local", ...(baseURL ? { baseURL } : {}), timeout: 640_0000 }));
  setOpenAIAPI(api);
  // Traces upload to OpenAI with this key; a non-OpenAI key would just fail.
  if (baseURL) setTracingDisabled(true);
  console.error(`[model] ${config.openai.model} via ${baseURL ?? "api.openai.com"} (${api})`);
  return true;
}
