/**
 * Confirms the Venice setup: one small /chat/completions call.
 * Usage: npm run venice:check [-- <model>]
 */
import { chat } from "../server/llm/venice.ts";

const model = process.argv[2] ?? "deepseek-v4-1-flash";
const started = performance.now();
const res = await chat({
  model,
  max_tokens: 1500,
  reasoning_effort: "low",
  messages: [
    { role: "system", content: "Answer in one short sentence." },
    { role: "user", content: "Say hello to the Burn The Chat buildathon judges." },
  ],
});
const ms = Math.round(performance.now() - started);
console.log(`model: ${res.model}`);
console.log(`reply: ${res.choices[0]?.message?.content?.trim()}`);
console.log(`usage: ${JSON.stringify(res.usage)}  (${ms} ms)`);
