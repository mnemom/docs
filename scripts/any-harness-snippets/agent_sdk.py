import asyncio
import os
from claude_agent_sdk import ClaudeAgentOptions, query
from mnemom_harness import HarnessSession, agent_sdk_env

GATEWAY = os.environ.get("MNEMOM_GATEWAY", "https://gateway.mnemom.ai")

session = HarnessSession("my-agent", workdir=os.getcwd())
env = agent_sdk_env(session, GATEWAY)  # ANTHROPIC_BASE_URL + ANTHROPIC_CUSTOM_HEADERS
env["ANTHROPIC_CUSTOM_HEADERS"] += "\nx-mnemom-api-key: " + os.environ["MNEMOM_API_KEY"]


async def main() -> None:
    options = ClaudeAgentOptions(env=env, max_turns=1)
    async for message in query(prompt="Say hello.", options=options):
        print(message)


asyncio.run(main())
