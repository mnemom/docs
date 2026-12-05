import { HarnessSession, doorUrl } from "@mnemom/harness";

const gateway = process.env.MNEMOM_GATEWAY ?? "https://gateway.mnemom.ai";
const url = `${doorUrl("openai_chat", gateway)}/chat/completions`;

// One session per run. The tool map tells the gateway which of YOUR tool names write, run
// commands or read; a tool you leave out stays unclassified (never assumed read-only).
const session = new HarnessSession({
  harness: "my-loop",
  threadId: "main-1",
  workdir: process.cwd(),
  toolMap: { write: ["edit_file"], exec: ["run_shell"], read: ["read_file"] },
});

async function call(headers, content) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "x-mnemom-api-key": process.env.MNEMOM_API_KEY,
      ...headers,
    },
    body: JSON.stringify({ model: "gpt-5.1", messages: [{ role: "user", content }] }),
  });
  return (await res.json()).choices[0].message.content;
}

console.log(await call(session.headers(), "Plan the change."));
// A helper agent of your loop: its own thread, class subagent, parent set.
console.log(await call(session.child("sub-1").headers(), "Review the plan."));
// A short query outside the main conversation. The gateway still screens it like any other.
console.log(await call(session.sideQuery(), "Name this session in five words."));
