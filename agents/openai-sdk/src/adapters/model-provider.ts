// model-provider.ts
// Points the Agents SDK at OpenAI or any OpenAI-compatible server (Groq, etc.).
// Call once at startup, before creating any Agent.

import OpenAI from "openai";
import { setDefaultOpenAIClient, setOpenAIAPI, setTracingDisabled } from "@openai/agents";
import { requireApiKey, type AppConfig } from "../config.js";

export function configureModelProvider(config: AppConfig): void {
  requireApiKey(config);
  const { apiKey, baseURL, api } = config.openai;
  setDefaultOpenAIClient(new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) }));
  setOpenAIAPI(api);
  // Traces upload to OpenAI with this key; a non-OpenAI key would just fail.
  if (baseURL) setTracingDisabled(true);
  console.error(`[model] ${config.openai.model} via ${baseURL ?? "api.openai.com"} (${api})`);
}
