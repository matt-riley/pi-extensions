// Builds real provider payloads with @earendil-works/pi-ai's own stream functions,
// captured in `onPayload` before anything is sent (the hook throws, so no request
// leaves the process). pi-ai is not a dependency of this repo, so tests skip when
// it cannot be found: set PI_AI_MODULE_DIR to an installed pi-ai package directory.
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CANDIDATES = [
  process.env.PI_AI_MODULE_DIR,
  "/mnt/bot/box/.pi/agent/install/releases/1.5.0/node_modules/@earendil-works/pi-ai",
].filter(Boolean);

function findPiAi() {
  return CANDIDATES.find((dir) => existsSync(path.join(dir, "dist/api/anthropic-messages.js")));
}

export async function loadPiAiStreams() {
  const dir = findPiAi();
  if (!dir) return undefined;
  const load = (file) => import(pathToFileURL(path.join(dir, "dist/api", file)).href);
  const [anthropic, bedrock, completions, responses, google, mistral] = await Promise.all([
    load("anthropic-messages.js"),
    load("bedrock-converse-stream.js"),
    load("openai-completions.js"),
    load("openai-responses.js"),
    load("google-generative-ai.js"),
    load("mistral-conversations.js"),
  ]);
  return {
    version: JSON.parse(
      await (await import("node:fs/promises")).readFile(path.join(dir, "package.json"), "utf8"),
    ).version,
    streams: {
      "anthropic-messages": anthropic.streamSimple,
      "bedrock-converse-stream": bedrock.streamSimple,
      "openai-completions": completions.streamSimple,
      "openai-responses": responses.streamSimple,
      "google-generative-ai": google.streamSimple,
      "mistral-conversations": mistral.streamSimple,
    },
  };
}

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const CONVERSATIONS = {
  "tool turn": [
    { role: "system", content: "You are helpful.", sections: {}, timestamp: 1 },
    { role: "user", content: "list files", timestamp: 2 },
    {
      role: "assistant",
      api: "x",
      provider: "anthropic",
      model: "claude",
      content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
      usage,
      stopReason: "toolUse",
      timestamp: 3,
    },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      content: [{ type: "text", text: "a.txt" }],
      isError: false,
      timestamp: 4,
    },
  ],
  "user turn": [
    { role: "system", content: "You are helpful.", sections: {}, timestamp: 1 },
    { role: "user", content: "list files", timestamp: 2 },
  ],
  "tool then user": [
    { role: "system", content: "You are helpful.", sections: {}, timestamp: 1 },
    { role: "user", content: "list files", timestamp: 2 },
    {
      role: "assistant",
      api: "x",
      provider: "anthropic",
      model: "claude",
      content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
      usage,
      stopReason: "toolUse",
      timestamp: 3,
    },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      content: [{ type: "text", text: "a.txt" }],
      isError: false,
      timestamp: 4,
    },
    { role: "user", content: "and dirs", timestamp: 5 },
  ],
  "ends with assistant": [
    { role: "system", content: "You are helpful.", sections: {}, timestamp: 1 },
    { role: "user", content: "list files", timestamp: 2 },
    {
      role: "assistant",
      api: "x",
      provider: "anthropic",
      model: "claude",
      content: [{ type: "text", text: "Done." }],
      usage,
      stopReason: "stop",
      timestamp: 3,
    },
  ],
};

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const MODELS = {
  "anthropic-messages": {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
  },
  "bedrock-converse-stream": {
    id: "claude-sonnet-4-5",
    provider: "amazon-bedrock",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  },
  "openai-completions": {
    id: "anthropic/claude-sonnet-4-5",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  "openai-responses": { id: "gpt-5", provider: "openai", baseUrl: "https://api.openai.com/v1" },
  "google-generative-ai": {
    id: "gemini-2.5-pro",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
  },
  "mistral-conversations": {
    id: "mistral-large",
    provider: "mistral",
    baseUrl: "https://api.mistral.ai",
  },
};

export function modelFor(api) {
  return {
    ...MODELS[api],
    name: "m",
    api,
    reasoning: false,
    input: ["text"],
    cost,
    contextWindow: 200_000,
    maxTokens: 1000,
  };
}

export async function capturePayload(stream, model, messages, cacheRetention = "short") {
  let payload;
  const stop = new Error("captured");
  const events = stream(
    model,
    { messages },
    {
      apiKey: "dummy",
      cacheRetention,
      onPayload: (p) => {
        payload = structuredClone(p);
        throw stop;
      },
    },
  );
  try {
    for await (const event of events) {
      void event;
      // Drained only so the stream settles; nothing is sent.
    }
  } catch {
    // The capture throws inside onPayload.
  }
  return payload;
}
