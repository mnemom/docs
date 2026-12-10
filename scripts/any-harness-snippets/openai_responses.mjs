import OpenAI from "openai";
import { HarnessSession, doorUrl } from "@mnemom/harness";

const gateway = process.env.MNEMOM_GATEWAY ?? "https://gateway.mnemom.ai";
const session = new HarnessSession({ harness: "my-loop", workdir: process.cwd() });

const client = new OpenAI({
  baseURL: doorUrl("openai_responses", gateway),
  defaultHeaders: {
    "x-mnemom-api-key": process.env.MNEMOM_API_KEY,
    ...session.headers(),
  },
});

const reply = await client.responses.create({ model: "gpt-5.1", input: "Say hello." });
console.log(reply.output_text);
