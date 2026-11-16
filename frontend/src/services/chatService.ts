import { request } from "./apiClient";
import type {
  ApiRequestOptions,
  ChatRequest,
  ChatResponse,
  Conversation,
} from "../types";
export const chatService = {
  list: (options?: ApiRequestOptions) =>
    request<Conversation[]>("/api/conversations", "GET", undefined, options),
  create: () => request<Conversation>("/api/conversations", "POST"),
  send: (body: ChatRequest, options?: ApiRequestOptions) =>
    request<ChatResponse>("/api/chat", "POST", body, options),
};
