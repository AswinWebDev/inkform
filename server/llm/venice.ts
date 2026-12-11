import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import { env, requireVeniceKey } from "../env.ts";

/**
 * Venice AI is OpenAI-compatible: the official OpenAI SDK pointed at the
 * Venice base URL. The key is read from VENICE_API_KEY (see .env.example).
 */
let client: OpenAI | null = null;

export function venice(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: requireVeniceKey(),
      baseURL: env.veniceBaseUrl,
      maxRetries: 2,
      timeout: 180_000,
    });
  }
  return client;
}

/** Venice-only request options (sent in the body next to the OpenAI fields). */
export interface VeniceParameters {
  /** Venice prepends its own system prompt unless this is false. */
  include_venice_system_prompt?: boolean;
  disable_thinking?: boolean;
  strip_thinking_response?: boolean;
}

export type VeniceChatParams = ChatCompletionCreateParamsNonStreaming & {
  venice_parameters?: VeniceParameters;
};
export type VeniceChatStreamParams = Omit<ChatCompletionCreateParamsStreaming, "stream"> & {
  venice_parameters?: VeniceParameters;
};

export const BASE_VENICE_PARAMETERS: VeniceParameters = {
  include_venice_system_prompt: false,
  strip_thinking_response: true,
};

export async function chat(params: VeniceChatParams) {
  return venice().chat.completions.create({
    ...params,
    venice_parameters: { ...BASE_VENICE_PARAMETERS, ...params.venice_parameters },
  } as ChatCompletionCreateParamsNonStreaming);
}

export async function chatStream(params: VeniceChatStreamParams, signal?: AbortSignal) {
  return venice().chat.completions.create(
    {
      ...params,
      stream: true,
      stream_options: { include_usage: true },
      venice_parameters: { ...BASE_VENICE_PARAMETERS, ...params.venice_parameters },
    } as ChatCompletionCreateParamsStreaming,
    { signal },
  );
}

/** Removes <think>…</think> blocks some reasoning models leave in content. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "").trim();
}
