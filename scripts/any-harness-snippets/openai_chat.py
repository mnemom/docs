import os
from openai import OpenAI
from mnemom_harness import HarnessSession, door_url

GATEWAY = os.environ.get("MNEMOM_GATEWAY", "https://gateway.mnemom.ai")

session = HarnessSession("my-loop", workdir=os.getcwd())

client = OpenAI(
    base_url=door_url("openai_chat", GATEWAY),
    default_headers={
        "x-mnemom-api-key": os.environ["MNEMOM_API_KEY"],
        **session.headers(),
    },
)

reply = client.chat.completions.create(
    model="gpt-5.1",
    messages=[{"role": "user", "content": "Say hello."}],
)
print(reply.choices[0].message.content)
