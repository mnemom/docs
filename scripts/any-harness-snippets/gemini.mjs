import { GoogleGenAI } from "@google/genai";
import { HarnessSession, doorUrl } from "@mnemom/harness";

const gateway = process.env.MNEMOM_GATEWAY ?? "https://gateway.mnemom.ai";
const session = new HarnessSession({ harness: "my-loop", workdir: process.cwd() });

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    baseUrl: doorUrl("gemini", gateway),
    headers: {
      "x-mnemom-api-key": process.env.MNEMOM_API_KEY,
      ...session.headers(),
    },
  },
});

const reply = await ai.models.generateContent({
  model: "gemini-2.5-flash",
  contents: "Say hello.",
});
console.log(reply.text);
