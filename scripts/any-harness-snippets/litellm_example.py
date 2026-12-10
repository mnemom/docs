import os
import litellm
from mnemom_harness import HarnessSession, door_url

GATEWAY = os.environ.get("MNEMOM_GATEWAY", "https://gateway.mnemom.ai")

session = HarnessSession("my-loop", workdir=os.getcwd())

reply = litellm.completion(
    model="openai/gpt-5.1",
    messages=[{"role": "user", "content": "Say hello."}],
    api_base=door_url("openai_chat", GATEWAY),
    extra_headers={
        "x-mnemom-api-key": os.environ["MNEMOM_API_KEY"],
        **session.headers(),
    },
)
print(reply.choices[0].message.content)
