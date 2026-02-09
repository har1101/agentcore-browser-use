from strands import Agent
from strands.hooks import HookProvider, HookRegistry, BeforeInvocationEvent, BeforeToolCallEvent
from bedrock_agentcore.runtime import BedrockAgentCoreApp
from browser_tools import browser_tools, reset_commands_queue, get_commands_queue

app = BedrockAgentCoreApp()


class SingleBrowserActionHook(HookProvider):
    """1回のエージェント呼び出しにつきブラウザ操作を1つだけ許可する。"""

    def __init__(self):
        self.tool_count = 0

    def register_hooks(self, registry: HookRegistry) -> None:
        registry.add_callback(BeforeInvocationEvent, self.reset_counts)
        registry.add_callback(BeforeToolCallEvent, self.limit_tools)

    def reset_counts(self, event: BeforeInvocationEvent) -> None:
        self.tool_count = 0

    def limit_tools(self, event: BeforeToolCallEvent) -> None:
        if event.tool_use["name"].startswith("browser_"):
            self.tool_count += 1
            if self.tool_count > 1:
                event.cancel_tool = (
                    "1回のレスポンスで実行できるブラウザ操作は1つだけです。"
                    "実行済みの操作結果を報告し、次のターンで続きを実行してください。"
                )


agent = Agent(
    model='jp.anthropic.claude-haiku-4-5-20251001-v1:0',
    system_prompt="""あなたはブラウザ操作を支援するAIアシスタントです。
ユーザーから送られるページ情報(URL、タイトル、選択テキスト)を元に、
質問に回答してください。

ブラウザを操作する必要がある場合は、提供されたツールを使ってください。
ツールを使うと、操作コマンドがキューに蓄積され、クライアント側で実行されます。

重要:
- セレクタは具体的に指定(id > class > tag の優先順）
- 操作前に必ずユーザーに何をするか説明してください
- 危険な操作（削除、送信等）は特に慎重に確認してください
- ブラウザ操作は1ステップずつ実行し、結果を確認してから次に進んでください""",
    tools=browser_tools,
    callback_handler=None,
    hooks=[SingleBrowserActionHook()],
)


@app.entrypoint
async def invoke(payload, context):
    prompt = payload.get("prompt", "")
    page_info = payload.get("pageInfo", {})

    # ページ要約をフォーマット
    summary = page_info.get("pageSummary") or {}
    summary_parts = []
    if summary.get("headings"):
        summary_parts.append("### 見出し")
        for h in summary["headings"]:
            summary_parts.append(f"  {h['tag']}: {h['text']}")
    if summary.get("links"):
        summary_parts.append("### リンク")
        for l in summary["links"]:
            summary_parts.append(f"  [{l['text']}] selector=`{l['selector']}` href={l['href']}")
    if summary.get("buttons"):
        summary_parts.append("### ボタン")
        for b in summary["buttons"]:
            summary_parts.append(f"  [{b['text']}] selector=`{b['selector']}`")
    if summary.get("inputs"):
        summary_parts.append("### 入力欄")
        for inp in summary["inputs"]:
            summary_parts.append(f"  [{inp['label']}] type={inp['type']} selector=`{inp['selector']}`")
    page_summary_text = "\n".join(summary_parts) if summary_parts else "なし"

    full_prompt = f"""## ページ情報
- URL: {page_info.get('url', 'N/A')}
- タイトル: {page_info.get('title', 'N/A')}
- 選択テキスト: {page_info.get('selectedText', 'なし')}

## ページ要素
{page_summary_text}

## ユーザーの指示
{prompt}"""

    reset_commands_queue()

    agent_stream = agent.stream_async(full_prompt)
    async for event in agent_stream:
        yield event

    # ストリーミング完了後、蓄積したコマンドを送信
    cmds = get_commands_queue()
    if cmds:
        yield {"commands": cmds}


if __name__ == "__main__":
    app.run()
