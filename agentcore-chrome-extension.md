# AgentCore × Chrome拡張 ブラウザ操作エージェント 実装設計書

## 1. プロジェクト概要

Chrome拡張のサイドパネルからAgentCore Runtime上のAIエージェントを呼び出し、
現在開いているブラウザのページ情報取得・操作を行うシステム。

### ゴール

- ユーザーが自然言語で指示 → エージェントがページ情報を読み取り回答 / ページを操作
- 社内少人数利用（Cognito認証）
- ストリーミング応答でリアルタイムにサイドパネルへ表示

---

## 2. 全体アーキテクチャ

```
Chrome拡張 (Manifest V3)
  ├─ sidepanel.html/js  : チャットUI（入力・ストリーミング表示）
  ├─ background.js (SW) : API呼び出し、セッション管理、メッセージハブ
  └─ content.js         : ページ情報取得 & コマンド実行（DOM操作）
        ↓ fetch (Authorization: Bearer <Cognito ID Token>)
API Gateway
  ├─ HTTP API  : POST /chat/sync  （Phase1: 非ストリーミング）
  ├─ REST API  : POST /chat       （Phase2: SSEストリーミング応答）
  └─ JWT Authorizer               （Phase2: Cognito トークン検証）
        ↓
Lambda (Node.js 22.x, proxy)
  ├─ 非ストリーミング版  : 通常レスポンス
  └─ ストリーミング版    : awslambda.streamifyResponse + SSE
        ↓ InvokeAgentRuntimeCommand
AgentCore Runtime
  └─ Strands Agent (Python) : ブラウザ操作指示を生成
```

---

## 3. フェーズ分割

| フェーズ | スコープ | 完了条件 |
|---------|---------|---------|
| **Phase 1** | 最小動作: サイドパネル → Lambda → AgentCore で選択テキストに対する回答を表示（認証なし・非ストリーミング） | サイドパネルからテキストを送り、AgentCoreの回答がサイドパネルに表示される |
| **Phase 2** | 認証 + ストリーミング: Cognito認証追加、SSEストリーミング応答 | Cognitoログイン後、回答がリアルタイムにストリーミング表示される |
| **Phase 3** | ブラウザ操作: エージェントがページ操作コマンドを返し、content.jsが実行 | 「このボタンをクリックして」等の指示でページが操作される |

---

## 4. プロジェクト構成

```
agentcore-browser-use/
├── agent/                          # AgentCore エージェント (Python)
│   ├── app.py                      # エントリポイント（BedrockAgentCoreApp）
│   ├── browser_tools.py            # Phase3: Strands Tool 定義（ブラウザ操作コマンド）
│   ├── requirements.txt
│   └── Dockerfile                  # AgentCore Runtime 用
├── infra/                          # CDK (TypeScript)
│   ├── bin/
│   │   └── app.ts
│   ├── lib/
│   │   ├── agentcore-stack.ts      # Phase1: Lambda + API Gateway
│   │   └── auth-stack.ts           # Phase2: Cognito
│   ├── package.json
│   ├── tsconfig.json
│   └── cdk.json
├── lambda/                         # Lambda関数 (Node.js)
│   ├── chat-sync/
│   │   └── index.mjs              # Phase1: 非ストリーミング
│   ├── chat-stream/
│   │   └── index.mjs              # Phase2: ストリーミング (SSE)
│   └── package.json
├── extension/                      # Chrome拡張 (Manifest V3)
│   ├── manifest.json
│   ├── sidepanel.html
│   ├── sidepanel.js
│   ├── sidepanel.css
│   ├── background.js
│   ├── content.js
│   ├── auth.js                     # Phase2: Cognito PKCE認証
│   ├── commands.js                 # Phase3: コマンド実行エンジン
│   └── icons/
│       ├── icon16.png
│       ├── icon48.png
│       └── icon128.png
└── README.md
```

---

## 5. Phase 1: 最小動作（認証なし・非ストリーミング）

### 5.1 AgentCore エージェント (`agent/app.py`)

Strands Agentを使用。AgentCore Runtimeにデプロイする。
Phase1 ではツールなし（回答のみ）。Phase3 でブラウザ操作ツールを追加する。

```python
import json
from strands import Agent
from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()

# Phase1: ツールなし / Phase3: browser_tools を追加（後述 8.1）
agent = Agent(
    system_prompt="""あなたはブラウザ操作を支援するAIアシスタントです。
ユーザーから送られるページ情報（URL、タイトル、選択テキスト、DOM要約）を元に、
質問に回答してください。

ブラウザを操作する必要がある場合は、提供されたツール（browser_click, browser_input 等）を
使ってください。ツールを使うと、操作コマンドがキューに蓄積され、クライアント側で実行されます。
操作前に必ずユーザーに何をするか説明してください。
危険な操作（削除、送信等）は特に慎重に確認してください。""",
    callback_handler=None,
    # tools=browser_tools,  # Phase3 で有効化
)

@app.entrypoint
async def invoke(payload, context):
    prompt = payload.get("prompt", "")
    page_info = payload.get("pageInfo", {})

    full_prompt = f"""## ページ情報
- URL: {page_info.get('url', 'N/A')}
- タイトル: {page_info.get('title', 'N/A')}
- 選択テキスト: {page_info.get('selectedText', 'なし')}

## ユーザーの指示
{prompt}"""

    # Phase3: コマンドキューをリセットしてからエージェント実行
    from agent.browser_tools import reset_commands_queue, get_commands_queue
    reset_commands_queue()

    result = agent(full_prompt)

    response = {"response": str(result)}
    cmds = get_commands_queue()
    if cmds:
        response["commands"] = list(cmds)
    return response

if __name__ == "__main__":
    app.run()
```

**`agent/requirements.txt`**:
```
strands-agents
strands-agents-tools
bedrock-agentcore
```

**デプロイ手順**:
```bash
cd agent/
pip install bedrock-agentcore-starter-toolkit
agentcore configure --entrypoint app.py --non-interactive
agentcore deploy
# 出力される Agent Runtime ARN をメモ → Lambda の環境変数に設定
```

**ローカルテスト**:
```bash
python app.py
# 別ターミナルで:
curl -X POST http://localhost:8080/invocations \
  -H "Content-Type: application/json" \
  -d '{"prompt": "このページの要約をして", "pageInfo": {"url": "https://example.com", "title": "Example", "selectedText": "Hello World"}}'
```

### 5.2 Lambda 関数 - 非ストリーミング (`lambda/chat-sync/index.mjs`)

```javascript
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from "@aws-sdk/client-bedrock-agentcore";

const client = new BedrockAgentCoreClient();
const AGENT_RUNTIME_ARN = process.env.AGENT_RUNTIME_ARN;

export const handler = async (event) => {
  const body = JSON.parse(event.body);
  const { prompt, pageInfo, sessionId } = body;

  // runtimeSessionId: 最小33文字、最大256文字、英数字/ハイフン/アンダースコアのみ
  // クライアント提供値は検証し、不正な場合は再生成する
  const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{33,256}$/;
  const runtimeSessionId =
    (sessionId && SESSION_ID_REGEX.test(sessionId))
      ? sessionId
      : `session-${crypto.randomUUID()}`;

  const payload = JSON.stringify({ prompt, pageInfo });

  const command = new InvokeAgentRuntimeCommand({
    agentRuntimeArn: AGENT_RUNTIME_ARN,
    runtimeSessionId,
    payload: new TextEncoder().encode(payload),
  });

  const response = await client.send(command);

  // レスポンスをデコード
  let responseText = "";
  if (response.response) {
    const decoder = new TextDecoder();
    // ストリームの場合はすべて読み取り
    if (typeof response.response[Symbol.asyncIterator] === "function") {
      for await (const chunk of response.response) {
        responseText += decoder.decode(chunk, { stream: true });
      }
    } else {
      responseText = decoder.decode(response.response);
    }
  }

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "chrome-extension://YOUR_EXTENSION_ID",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
    },
    // AgentCore のレスポンスがJSONの場合、response と commands を分離
    let parsedResponse = responseText;
    let commands = [];
    try {
      const parsed = JSON.parse(responseText);
      parsedResponse = parsed.response || responseText;
      commands = parsed.commands || [];
    } catch {
      // テキスト応答の場合はそのまま
    }

    body: JSON.stringify({
      response: parsedResponse,
      sessionId: runtimeSessionId,
      ...(commands.length > 0 && { commands }),
    }),
  };
};
```

**`lambda/package.json`**:
```json
{
  "name": "agentcore-proxy-lambda",
  "version": "1.0.0",
  "type": "module",
  "dependencies": {
    "@aws-sdk/client-bedrock-agentcore": "^3.800.0"
  }
}
```

### 5.3 CDK インフラ (`infra/lib/agentcore-stack.ts`)

```typescript
import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigatewayv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";

export class AgentcoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- Phase1: 非ストリーミング Lambda ---
    const chatSyncFn = new lambda.Function(this, "ChatSyncFn", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/chat-sync"),
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
      environment: {
        AGENT_RUNTIME_ARN: this.node.tryGetContext("agentRuntimeArn")
          || "arn:aws:bedrock-agentcore:ap-northeast-1:ACCOUNT:runtime/PLACEHOLDER",
      },
    });

    // AgentCore 呼び出し権限
    const agentRuntimeArn = this.node.tryGetContext("agentRuntimeArn")
      || "arn:aws:bedrock-agentcore:ap-northeast-1:ACCOUNT:runtime/PLACEHOLDER";
    chatSyncFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:InvokeAgentRuntime"],
        resources: [
          agentRuntimeArn,
          `${agentRuntimeArn}/runtime-endpoint/*`,
        ],
      })
    );

    // --- HTTP API ---
    const httpApi = new apigatewayv2.HttpApi(this, "AgentcoreApi", {
      apiName: "agentcore-browser-use-api",
      corsPreflight: {
        allowOrigins: ["chrome-extension://YOUR_EXTENSION_ID"], // Phase1も拡張ID限定推奨。ロード後にIDを確認して設定
        allowMethods: [
          apigatewayv2.CorsHttpMethod.POST,
          apigatewayv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ["Content-Type", "Authorization"],
        maxAge: cdk.Duration.hours(1),
      },
    });

    // POST /chat/sync
    httpApi.addRoutes({
      path: "/chat/sync",
      methods: [apigatewayv2.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration(
        "ChatSyncIntegration",
        chatSyncFn
      ),
    });

    new cdk.CfnOutput(this, "ApiEndpoint", {
      value: httpApi.apiEndpoint,
    });
  }
}
```

**`infra/bin/app.ts`**:
```typescript
import * as cdk from "aws-cdk-lib";
import { AgentcoreStack } from "../lib/agentcore-stack";

const app = new cdk.App();
new AgentcoreStack(app, "AgentcoreBrowserUseStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || "ap-northeast-1",
  },
});
```

### 5.4 Chrome拡張

#### `extension/manifest.json`

> **Note**: `content_scripts.matches` が全HTTP/HTTPSサイト対象なのは、任意のページを操作する設計上必須です。
> `host_permissions` のワイルドカードは API Gateway / Cognito ドメインに限定しており、CDK デプロイ後に具体ドメインへ絞ることを推奨します。

```json
{
  "manifest_version": 3,
  "name": "AgentCore Browser Use",
  "version": "1.0.0",
  "description": "AgentCoreエージェントでブラウザを操作",
  "permissions": [
    "activeTab",
    "sidePanel",
    "scripting",
    "storage",
    "identity"
  ],
  "host_permissions": [
    "https://*.execute-api.*.amazonaws.com/*",
    "https://*.amazoncognito.com/*"
  ],
  "side_panel": {
    "default_path": "sidepanel.html"
  },
  "background": {
    "service_worker": "background.js"
  },
  "content_scripts": [
    {
      "matches": ["http://*/*", "https://*/*"],
      "js": ["content.js"],
      "run_at": "document_idle"
    }
  ],
  "action": {
    "default_icon": {
      "16": "icons/icon16.png",
      "48": "icons/icon48.png",
      "128": "icons/icon128.png"
    }
  },
  "icons": {
    "16": "icons/icon16.png",
    "48": "icons/icon48.png",
    "128": "icons/icon128.png"
  }
}
```

#### `extension/background.js`

```javascript
// --- 設定 ---
const API_BASE_URL = "https://XXXXXX.execute-api.ap-northeast-1.amazonaws.com";

// サイドパネルを開く
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// セッション管理（タブごと）
const sessions = new Map();

function getSessionId(tabId) {
  if (!sessions.has(tabId)) {
    sessions.set(tabId, `session-${crypto.randomUUID()}`);
  }
  return sessions.get(tabId);
}

// メッセージハンドラ
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "CHAT") {
    handleChat(message, sender).then(sendResponse);
    return true; // 非同期レスポンスを示す
  }
  if (message.type === "GET_PAGE_INFO") {
    getPageInfo(message.tabId).then(sendResponse);
    return true;
  }
});

async function handleChat({ prompt, tabId }) {
  const sessionId = getSessionId(tabId);

  // content.js からページ情報を取得
  const pageInfo = await getPageInfo(tabId);

  const response = await fetch(`${API_BASE_URL}/chat/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, pageInfo, sessionId }),
  });

  if (!response.ok) {
    return { error: `API error: ${response.status}` };
  }

  const data = await response.json();

  // Phase3: commands があればブラウザ操作を実行
  if (data.commands && data.commands.length > 0) {
    await processAgentResponse(data, tabId);
  }

  return { response: data.response, sessionId: data.sessionId };
}

async function getPageInfo(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: location.href,
        title: document.title,
        selectedText: window.getSelection()?.toString() || "",
      }),
    });
    return result?.result || {};
  } catch {
    return {};
  }
}
```

#### `extension/sidepanel.html`

```html
<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AgentCore Browser Use</title>
  <link rel="stylesheet" href="sidepanel.css">
</head>
<body>
  <div id="app">
    <div id="messages"></div>
    <div id="input-area">
      <textarea id="prompt" placeholder="指示を入力..." rows="3"></textarea>
      <button id="send-btn">送信</button>
    </div>
  </div>
  <script src="sidepanel.js"></script>
</body>
</html>
```

#### `extension/sidepanel.js`

```javascript
const messagesEl = document.getElementById("messages");
const promptEl = document.getElementById("prompt");
const sendBtn = document.getElementById("send-btn");

sendBtn.addEventListener("click", sendMessage);
promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

async function sendMessage() {
  const prompt = promptEl.value.trim();
  if (!prompt) return;

  appendMessage("user", prompt);
  promptEl.value = "";
  sendBtn.disabled = true;

  // 現在のタブIDを取得
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const loadingEl = appendMessage("assistant", "考え中...");

  try {
    const result = await chrome.runtime.sendMessage({
      type: "CHAT",
      prompt,
      tabId: tab.id,
    });

    if (result.error) {
      loadingEl.textContent = `エラー: ${result.error}`;
    } else {
      loadingEl.textContent = result.response;
    }
  } catch (err) {
    loadingEl.textContent = `エラー: ${err.message}`;
  } finally {
    sendBtn.disabled = false;
  }
}

function appendMessage(role, text) {
  const div = document.createElement("div");
  div.className = `message ${role}`;
  div.textContent = text;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return div;
}
```

#### `extension/sidepanel.css`

```css
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; height: 100vh; }
#app { display: flex; flex-direction: column; height: 100vh; padding: 8px; }
#messages { flex: 1; overflow-y: auto; padding: 8px; }
.message { padding: 8px 12px; margin: 4px 0; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
.message.user { background: #e3f2fd; text-align: right; }
.message.assistant { background: #f5f5f5; }
#input-area { display: flex; gap: 8px; padding-top: 8px; border-top: 1px solid #ddd; }
#prompt { flex: 1; padding: 8px; border: 1px solid #ccc; border-radius: 4px; resize: none; font-size: 14px; }
#send-btn { padding: 8px 16px; background: #1976d2; color: #fff; border: none; border-radius: 4px; cursor: pointer; }
#send-btn:disabled { background: #ccc; }
```

#### `extension/content.js`

```javascript
// Phase1: ページ情報取得のみ（background.js の executeScript で直接取得するため、
// Phase1では content.js は最小限）
// Phase3 でコマンド実行機能を追加

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "GET_SELECTION") {
    sendResponse({
      selectedText: window.getSelection()?.toString() || "",
      url: location.href,
      title: document.title,
    });
  }
  if (message.type === "EXECUTE_COMMAND") {
    // Phase3 で実装
    sendResponse({ error: "Not implemented" });
  }
});
```

---

## 6. Phase 2: Cognito認証 + SSEストリーミング

### 6.1 Cognito 設定 (`infra/lib/auth-stack.ts`)

```typescript
import * as cdk from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import { Construct } from "constructs";

export class AuthStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    this.userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: "agentcore-browser-use-pool",
      selfSignUpEnabled: false, // 管理者が招待
      signInAliases: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
    });

    this.userPoolClient = this.userPool.addClient("ExtensionClient", {
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        // Chrome拡張のリダイレクトURI:
        // chrome.identity.launchWebAuthFlow は https://<id>.chromiumapp.org/ にリダイレクトする
        callbackUrls: ["https://EXTENSION_ID.chromiumapp.org/"],
        logoutUrls: ["https://EXTENSION_ID.chromiumapp.org/"],
      },
      generateSecret: false, // SPAなのでシークレットなし
    });

    // Hosted UI 用ドメイン
    this.userPool.addDomain("CognitoDomain", {
      cognitoDomain: {
        domainPrefix: "agentcore-browser-use",
      },
    });

    new cdk.CfnOutput(this, "UserPoolId", {
      value: this.userPool.userPoolId,
    });
    new cdk.CfnOutput(this, "UserPoolClientId", {
      value: this.userPoolClient.userPoolClientId,
    });
  }
}
```

### 6.2 API Gateway に JWT Authorizer を追加 + REST API でストリーミング

Phase2 では **REST API** を使用する（HTTP API はレスポンスストリーミング非対応のため）。
`agentcore-stack.ts` に追加:

```typescript
import * as apigw from "aws-cdk-lib/aws-apigateway";

// --- Phase2: REST API（ストリーミング対応） ---
const restApi = new apigw.RestApi(this, "AgentcoreRestApi", {
  restApiName: "agentcore-browser-use-stream-api",
  defaultCorsPreflightOptions: {
    allowOrigins: ["chrome-extension://YOUR_EXTENSION_ID"],
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  },
});

// Cognito Authorizer
const cognitoAuthorizer = new apigw.CognitoUserPoolsAuthorizer(this, "CognitoAuth", {
  cognitoUserPools: [userPool],
});

// POST /chat（ストリーミング Lambda）
const chatResource = restApi.root.addResource("chat");
chatResource.addMethod(
  "POST",
  new apigw.LambdaIntegration(chatStreamFn),
  { authorizer: cognitoAuthorizer },
);

new cdk.CfnOutput(this, "RestApiEndpoint", {
  value: restApi.url,
});
```

### 6.3 Lambda ストリーミング (`lambda/chat-stream/index.mjs`)

```javascript
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from "@aws-sdk/client-bedrock-agentcore";

const client = new BedrockAgentCoreClient();
const AGENT_RUNTIME_ARN = process.env.AGENT_RUNTIME_ARN;

export const handler = awslambda.streamifyResponse(
  async (event, responseStream, context) => {
    // SSE ヘッダ設定
    const httpStream = awslambda.HttpResponseStream.from(responseStream, {
      statusCode: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "chrome-extension://YOUR_EXTENSION_ID",
        "Access-Control-Allow-Headers": "Content-Type,Authorization",
      },
    });

    const body = JSON.parse(event.body);
    const { prompt, pageInfo, sessionId } = body;

    // runtimeSessionId: 最小33文字、検証してから使用
    const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{33,256}$/;
    const runtimeSessionId =
      (sessionId && SESSION_ID_REGEX.test(sessionId))
        ? sessionId
        : `session-${crypto.randomUUID()}`;

    // セッションIDを最初のイベントとして送信
    httpStream.write(`data: ${JSON.stringify({ type: "session", sessionId: runtimeSessionId })}\n\n`);

    const payload = JSON.stringify({ prompt, pageInfo });

    const command = new InvokeAgentRuntimeCommand({
      agentRuntimeArn: AGENT_RUNTIME_ARN,
      runtimeSessionId,
      payload: new TextEncoder().encode(payload),
    });

    try {
      const response = await client.send(command);
      const decoder = new TextDecoder();

      let fullResponse = "";
      if (response.response && typeof response.response[Symbol.asyncIterator] === "function") {
        for await (const chunk of response.response) {
          const text = decoder.decode(chunk, { stream: true });
          if (text) {
            fullResponse += text;
            httpStream.write(`data: ${JSON.stringify({ type: "text", content: text })}\n\n`);
          }
        }
      } else if (response.response) {
        const text = decoder.decode(response.response);
        fullResponse = text;
        httpStream.write(`data: ${JSON.stringify({ type: "text", content: text })}\n\n`);
      }

      // Phase3: レスポンスにコマンドが含まれている場合、最終イベントで送信
      try {
        const parsed = JSON.parse(fullResponse);
        if (parsed.commands && parsed.commands.length > 0) {
          httpStream.write(`data: ${JSON.stringify({ type: "commands", commands: parsed.commands })}\n\n`);
        }
      } catch {
        // テキスト応答のみ（JSON以外）の場合は無視
      }

      httpStream.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    } catch (err) {
      httpStream.write(`data: ${JSON.stringify({ type: "error", message: err.message })}\n\n`);
    } finally {
      httpStream.end();
    }
  }
);
```

### 6.4 Chrome拡張: Cognito認証 (`extension/auth.js`)

```javascript
// Chrome拡張から Cognito Hosted UI を使った PKCE 認証
const COGNITO_DOMAIN = "https://agentcore-browser-use.auth.ap-northeast-1.amazoncognito.com";
const CLIENT_ID = "YOUR_CLIENT_ID";
const REDIRECT_URI = `https://${chrome.runtime.id}.chromiumapp.org/`;

// PKCE用: code_verifier / code_challenge 生成
async function generatePKCE() {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const hash = await crypto.subtle.digest("SHA-256", data);
  const challenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

export async function login() {
  const { verifier, challenge } = await generatePKCE();
  // CSRF対策: state パラメータを生成して検証に使用
  const state = crypto.randomUUID();
  await chrome.storage.local.set({ codeVerifier: verifier, oauthState: state });

  const authUrl = new URL(`${COGNITO_DOMAIN}/oauth2/authorize`);
  authUrl.searchParams.set("client_id", CLIENT_ID);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid profile");
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  // chrome.identity.launchWebAuthFlow でCognito Hosted UIを起動
  const callbackUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl.toString(),
    interactive: true,
  });

  const callbackParams = new URL(callbackUrl).searchParams;
  const code = callbackParams.get("code");

  // state 検証（CSRF防止）
  const { oauthState } = await chrome.storage.local.get("oauthState");
  if (callbackParams.get("state") !== oauthState) {
    throw new Error("OAuth state mismatch - possible CSRF attack");
  }
  const { codeVerifier } = await chrome.storage.local.get("codeVerifier");

  // code → トークン交換
  const tokenResponse = await fetch(`${COGNITO_DOMAIN}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
    }),
  });

  if (!tokenResponse.ok) {
    throw new Error(`Token exchange failed: ${tokenResponse.status}`);
  }
  const tokens = await tokenResponse.json();
  if (!tokens.id_token) {
    throw new Error("Token response missing id_token");
  }
  await chrome.storage.local.set({
    idToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    tokenExpiry: Date.now() + tokens.expires_in * 1000,
  });

  return tokens.id_token;
}

export async function getToken() {
  const { idToken, tokenExpiry } = await chrome.storage.local.get([
    "idToken", "tokenExpiry",
  ]);
  if (idToken && tokenExpiry && Date.now() < tokenExpiry - 60000) {
    return idToken;
  }
  // トークン期限切れ → 再ログイン（簡易版。本番では refresh_token を使う）
  return login();
}
```

### 6.5 Chrome拡張: SSEストリーミング受信（`background.js` 更新分）

Phase2 で `handleChat` を以下に差し替え:

```javascript
async function handleChatStream({ prompt, tabId }) {
  const sessionId = getSessionId(tabId);
  const pageInfo = await getPageInfo(tabId);
  const token = await getToken(); // auth.js

  const response = await fetch(`${API_BASE_URL}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ prompt, pageInfo, sessionId }),
  });

  if (!response.ok) {
    return { error: `API error: ${response.status}` };
  }

  // SSE をパースしてサイドパネルに中継
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    // \r\n と \n の両方に対応
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop(); // 未完了分を残す

    for (const event of events) {
      const dataLine = event.split(/\r?\n/).find((l) => l.startsWith("data: "));
      if (!dataLine) continue;
      try {
        const data = JSON.parse(dataLine.slice(6));
        // Phase3: commands イベントが来たらブラウザ操作を実行
        if (data.type === "commands" && data.commands) {
          await processAgentResponse({ commands: data.commands }, tabId);
        }
        // tabId を付与して並行チャットの混線を防止
        chrome.runtime.sendMessage({ type: "STREAM_EVENT", tabId, data });
      } catch {
        // 部分JSON等はスキップ
      }
    }
  }

  return { done: true };
}
```

### 6.6 `sidepanel.js` ストリーミング対応更新

```javascript
// ストリーミングイベントの受信（activeTabId と一致するイベントのみ処理）
let activeTabId = null;

// サイドパネル表示時にアクティブタブIDを取得
chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  if (tab) activeTabId = tab.id;
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "STREAM_EVENT") {
    // tabId が一致するイベントのみ描画（複数タブの混線防止）
    if (message.tabId && message.tabId !== activeTabId) return;
    handleStreamEvent(message.data);
  }
});

let currentAssistantEl = null;
let currentAssistantText = "";

function handleStreamEvent(data) {
  switch (data.type) {
    case "session":
      // セッションID更新（必要に応じて）
      break;
    case "text":
      if (!currentAssistantEl) {
        currentAssistantEl = appendMessage("assistant", "");
        currentAssistantText = "";
      }
      currentAssistantText += data.content;
      currentAssistantEl.textContent = currentAssistantText;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      break;
    case "done":
      currentAssistantEl = null;
      currentAssistantText = "";
      sendBtn.disabled = false;
      break;
    case "error":
      if (currentAssistantEl) {
        currentAssistantEl.textContent = `エラー: ${data.message}`;
      }
      currentAssistantEl = null;
      sendBtn.disabled = false;
      break;
  }
}
```

---

## 7. ページ認識（エージェントの「目」）

エージェントがページを理解するための仕組み。**Phase1から必要**。

### 7.0 認識方式: 3段階ハイブリッド

```
┌──────────────────────────────────────────────────────┐
│ content.js がページから情報を取得                         │
│                                                       │
│  ① DOM要約 (extractPageSummary):             ← メイン  │
│     → 操作可能な要素(ボタン,リンク,入力欄等)だけ抽出      │
│     → セレクタ付きで返す → トークン節約 & 操作に直結      │
│     → 500〜3,000 トークン                              │
│                                                       │
│  ② 全HTML (getHTML):                       ← フォールバック │
│     → document.documentElement.outerHTML                │
│     → DOM要約で足りない場合や詳細な構造把握に使用         │
│     → 5万〜50万トークン（切り詰めあり）                  │
│                                                       │
│  ③ スクリーンショット (Phase2以降):           ← 補助     │
│     → chrome.tabs.captureVisibleTab() で画像取得        │
│     → マルチモーダルLLMに送信して視覚的レイアウトを把握    │
│                                                       │
│  ④ 基本情報: URL, タイトル, 選択テキスト     ← 常に送信   │
└──────────────────────────────────────────────────────┘
```

**Phase1: DOM要約 + 基本情報**（軽量で十分動く）
**Phase2以降: + スクリーンショット**（視覚情報が必要な場合）
**フォールバック: 全HTML**（DOM要約で解決できない場合に明示的に要求）

### content.js: ページ情報取得（Phase1 から使用）

```javascript
// ─── ユーティリティ: 要素からユニークなCSSセレクタを生成 ───
function getSelector(el) {
  if (el.id) return `#${CSS.escape(el.id)}`;
  if (el.name) return `${el.tagName.toLowerCase()}[name="${el.name}"]`;
  const parent = el.parentElement;
  if (!parent) return el.tagName.toLowerCase();
  const siblings = [...parent.children].filter((c) => c.tagName === el.tagName);
  if (siblings.length === 1) {
    const cls = el.className && typeof el.className === "string" ? `.${el.classList[0]}` : "";
    return `${el.tagName.toLowerCase()}${cls}`;
  }
  const index = siblings.indexOf(el) + 1;
  // nth-of-type は同一タグの兄弟のみをカウントするため、nth-child より正確
  return `${getSelector(parent)} > ${el.tagName.toLowerCase()}:nth-of-type(${index})`;
}

// ─── DOM要約: 操作可能な要素 + 見出し + 主要テキストを抽出 ───
function extractPageSummary() {
  const summary = {
    title: document.title,
    url: location.href,
    selectedText: window.getSelection()?.toString() || "",
    interactable: [], // 操作可能な要素
    headings: [],     // 見出し
  };

  // ボタン、リンク、入力欄、セレクトボックスなどを収集（上限200件）
  const MAX_INTERACTABLE = 200;
  const targets = document.querySelectorAll(
    'a[href], button, input, textarea, select, [role="button"], [onclick], [contenteditable="true"]'
  );

  for (const el of targets) {
    // 非表示要素はスキップ
    if (el.offsetParent === null && el.type !== "hidden") continue;
    // password / hidden input は機密情報を含むため除外
    if (el.type === "password" || el.type === "hidden") continue;

    // value はフォーム入力値が含まれる可能性があるため、placeholder/ariaLabel を優先
    const text = (el.textContent || el.placeholder || el.ariaLabel || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 80);

    const info = {
      tag: el.tagName.toLowerCase(),
      selector: getSelector(el),
    };

    // 属性に応じて追加情報
    if (el.type) info.type = el.type;
    if (text) info.text = text;
    if (el.href) info.href = el.href.slice(0, 200);
    if (el.tagName === "SELECT") {
      info.options = [...el.options].slice(0, 10).map((o) => ({
        value: o.value,
        text: o.textContent.trim().slice(0, 40),
      }));
    }

    if (text || el.type) {
      summary.interactable.push(info);
      if (summary.interactable.length >= MAX_INTERACTABLE) break;
    }
  }

  // 見出し (h1〜h3)
  for (const h of document.querySelectorAll("h1, h2, h3")) {
    const text = h.textContent.trim().replace(/\s+/g, " ");
    if (text) summary.headings.push({ level: h.tagName, text: text.slice(0, 100) });
  }

  return summary;
}

// ─── メッセージリスナー ───
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // DOM要約（Phase1 のメイン認識方式）
  if (message.action === "getPageSummary") {
    sendResponse(extractPageSummary());
    return;
  }

  // ページ全体のHTML取得（フォールバック: 詳細が必要な場合）
  // 機密情報・不要要素を除外してから送信
  if (message.action === "getHTML") {
    const clone = document.documentElement.cloneNode(true);
    // script, style, svg, noscript を除去（トークン節約 + 機密情報軽減）
    clone.querySelectorAll("script, style, svg, noscript, link[rel=stylesheet]")
      .forEach((el) => el.remove());
    // password フィールドの値をマスク
    clone.querySelectorAll('input[type="password"]')
      .forEach((el) => el.setAttribute("value", "***"));
    // hidden input の値をマスク（CSRFトークン等の漏洩防止）
    clone.querySelectorAll('input[type="hidden"]')
      .forEach((el) => el.setAttribute("value", "[hidden]"));
    // サイズ上限: 200KB を超える場合は切り詰め（トークン節約 + ペイロード肥大化防止）
    const MAX_HTML_LENGTH = 200_000;
    let html = clone.outerHTML;
    if (html.length > MAX_HTML_LENGTH) {
      html = html.slice(0, MAX_HTML_LENGTH) + "\n<!-- truncated -->";
    }
    sendResponse({ html });
    return;
  }

  // 基本情報のみ取得
  if (message.action === "getPageInfo") {
    sendResponse({
      url: location.href,
      title: document.title,
      selectedText: window.getSelection()?.toString() || "",
    });
    return;
  }
});
```

### background.js: ページ情報収集の更新

```javascript
// メインの情報収集: DOM要約を使用（軽量 & セレクタ付き）
async function getPageInfo(tabId) {
  try {
    const summary = await chrome.tabs.sendMessage(tabId, { action: "getPageSummary" });
    return summary || {};
  } catch {
    // content.js が未ロードの場合は executeScript でフォールバック
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          url: location.href,
          title: document.title,
          selectedText: window.getSelection()?.toString() || "",
        }),
      });
      return result?.result || {};
    } catch {
      return {};
    }
  }
}

// フォールバック: 全HTML取得（エージェントが詳細を要求した場合に使用）
async function getFullHTML(tabId) {
  try {
    const result = await chrome.tabs.sendMessage(tabId, { action: "getHTML" });
    return result?.html || "";
  } catch {
    return "";
  }
}
```

### agent/app.py: ページ情報を含むプロンプト構成

```python
import json

@app.entrypoint
async def invoke(payload, context):
    prompt = payload.get("prompt", "")
    page_info = payload.get("pageInfo", {})

    # DOM要約から操作可能要素と見出しを取得
    interactable = page_info.get("interactable", [])
    headings = page_info.get("headings", [])

    # 操作可能要素を見やすくフォーマット
    elements_text = ""
    for el in interactable:
        line = f"  [{el['selector']}] {el['tag']}"
        if el.get("type"):
            line += f" type={el['type']}"
        if el.get("text"):
            line += f'  "{el["text"]}"'
        if el.get("href"):
            line += f"  → {el['href']}"
        if el.get("options"):
            opts = ", ".join(o["text"] for o in el["options"])
            line += f"  options: [{opts}]"
        elements_text += line + "\n"

    headings_text = "\n".join(
        f"  {h['level']}: {h['text']}" for h in headings
    ) if headings else "  (なし)"

    full_prompt = f"""## ページ情報
- URL: {page_info.get('url', 'N/A')}
- タイトル: {page_info.get('title', 'N/A')}
- 選択テキスト: {page_info.get('selectedText', 'なし')}

## 見出し
{headings_text}

## 操作可能な要素（セレクタ付き）
{elements_text if elements_text else '  (なし)'}

## ユーザーの指示
{prompt}"""

    # Phase3: ブラウザ操作ツール使用時
    from agent.browser_tools import reset_commands_queue, get_commands_queue
    reset_commands_queue()

    result = agent(full_prompt)

    response = {"response": str(result)}
    cmds = get_commands_queue()
    if cmds:
        response["commands"] = list(cmds)
    return response
```

**エージェントに送られるプロンプト例:**

```
## ページ情報
- URL: https://www.amazon.co.jp/dp/B09ZX764ZL
- タイトル: Echo Dot (第5世代) スマートスピーカー
- 選択テキスト: なし

## 見出し
  H1: Echo Dot (第5世代) with Alexa、チャコール

## 操作可能な要素（セレクタ付き）
  [#twotabsearchtextbox] input type=text  ""  placeholder="検索"
  [#nav-search-submit-button] button  "検索"
  [#quantity] select  "数量"  options: [1, 2, 3, 4, 5]
  [#add-to-cart-button] button  "カートに入れる"
  [#buy-now-button] button  "今すぐ買う"
  [a.a-link-normal] a  "すべてのレビューを見る"  → /product-reviews/...

## ユーザーの指示
カートに入れて
```

→ エージェントは `browser_click(selector="#add-to-cart-button")` を呼ぶ。

### スクリーンショット取得（Phase2 以降、オプション）

```javascript
// background.js: スクリーンショット取得
async function captureScreenshot() {
  const dataUrl = await chrome.tabs.captureVisibleTab(null, {
    format: "jpeg",
    quality: 50, // トークン節約のため画質を落とす
  });
  // data:image/jpeg;base64,... の形式で返る
  return dataUrl;
}
```

AgentCore の InvokeAgentRuntime はマルチモーダル入力をサポートしており、
base64エンコードした画像をペイロードに含められる（最大100MB）。

---

## 8. Phase 3: ブラウザ操作コマンド（Strands Tool方式）

### 設計方針（Zenn BrowserAIAgent 準拠）

Zenn記事と同様に **eval は絶対に使わず、LLMのネイティブ tool use（Function Calling）で
構造化されたコマンドを出力** させる。プロンプトで JSON を書かせる方式は採用しない。

- Strands の `@tool` デコレータでブラウザ操作を定義
- LLM が tool_use で呼び出す → 構造化 JSON が**保証**される
- ツール関数はコマンドをキューに蓄積し、レスポンスにまとめてクライアントへ返す
- クライアント（Chrome拡張）側は `commands` 配列を受け取って順次実行

### 8.1 Strands ブラウザ操作ツール (`agent/browser_tools.py`)

Zenn BrowserAIAgent のコマンド体系（`action` + `data` 形式）を踏襲し、
追加で便利なコマンドを統合。

```python
import contextvars
from strands import tool

# コマンドキュー: contextvars でリクエストごとに分離（並行実行時の競合を防止）
_commands_queue_var: contextvars.ContextVar[list[dict]] = contextvars.ContextVar(
    "commands_queue", default=[]
)

def get_commands_queue() -> list[dict]:
    """現在のリクエストコンテキストのコマンドキューを取得"""
    try:
        return _commands_queue_var.get()
    except LookupError:
        q: list[dict] = []
        _commands_queue_var.set(q)
        return q

def reset_commands_queue() -> list[dict]:
    """新しいキューを作成して設定し、返す"""
    q: list[dict] = []
    _commands_queue_var.set(q)
    return q

# ─── Zenn BrowserAIAgent 由来のコマンド ───

@tool
def browser_click(selector: str) -> str:
    """ブラウザ上の要素をクリックする。CSSセレクタで対象を指定する。
    id > class > tag の優先順で具体的なセレクタを使うこと。

    Args:
        selector: クリック対象のCSSセレクタ (例: "#submit-btn", ".nav-link")
    """
    get_commands_queue().append({"action": "click", "data": {"query": selector}})
    return f"click コマンドをキューに追加: {selector}"


@tool
def browser_fill_form(selector: str, value: str) -> str:
    """フォーム要素にテキストを入力する。
    INPUT, TEXTAREA, SELECT, contenteditable 要素に対応。
    focus → 入力 → blur → inputイベント発火 の順で、SPAフレームワークにも対応。

    Args:
        selector: 入力対象のCSSセレクタ (例: "#email", "input[name='username']")
        value: 入力するテキスト
    """
    get_commands_queue().append({"action": "fillForm", "data": {"query": selector, "value": value}})
    return f"fillForm コマンドをキューに追加: {selector} = {value}"


@tool
def browser_scroll(value: int) -> str:
    """ページを縦方向にスクロールする。

    Args:
        value: スクロール量（ピクセル）。正の値で下、負の値で上にスクロール。
    """
    get_commands_queue().append({"action": "scroll", "data": {"value": value}})
    return f"scroll コマンドをキューに追加: {value}px"


@tool
def browser_rewrite(selector: str, value: str) -> str:
    """指定した要素のテキスト内容を書き換える。

    Args:
        selector: 書き換え対象のCSSセレクタ
        value: 新しいテキスト内容
    """
    get_commands_queue().append({"action": "rewrite", "data": {"query": selector, "value": value}})
    return f"rewrite コマンドをキューに追加: {selector}"


@tool
def browser_download(filename: str, content: str) -> str:
    """テキスト内容をファイルとしてダウンロードする。

    Args:
        filename: ダウンロードするファイル名 (例: "report.txt")
        content: ファイルの内容
    """
    get_commands_queue().append({"action": "download", "data": {"query": filename, "value": content}})
    return f"download コマンドをキューに追加: {filename}"


@tool
def browser_open_new_tab(url: str) -> str:
    """指定したURLを新しいタブで開く。

    Args:
        url: 開くURL (例: "https://example.com")
    """
    get_commands_queue().append({"action": "openNewTab", "data": {"value": url}})
    return f"openNewTab コマンドをキューに追加: {url}"


@tool
def browser_copy(text: str) -> str:
    """テキストをクリップボードにコピーする。

    Args:
        text: コピーするテキスト
    """
    get_commands_queue().append({"action": "copy", "data": {"value": text}})
    return f"copy コマンドをキューに追加"


# ─── 追加コマンド（Zenn版にはないが便利） ───

@tool
def browser_get_text(selector: str) -> str:
    """指定した要素のテキスト内容を取得する。
    結果はクライアント側で取得され、次のリクエストで渡される。

    Args:
        selector: 取得対象のCSSセレクタ
    """
    get_commands_queue().append({"action": "getText", "data": {"query": selector}})
    return f"getText コマンドをキューに追加: {selector} （結果は次のリクエストで返されます）"


@tool
def browser_wait_for(selector: str, timeout: int = 5000) -> str:
    """指定した要素がDOMに出現するまで待機する。
    SPAでの画面遷移後など、要素のレンダリングを待つのに使う。

    Args:
        selector: 待機対象のCSSセレクタ
        timeout: タイムアウト（ミリ秒、デフォルト5000）
    """
    get_commands_queue().append({"action": "waitFor", "data": {"query": selector, "timeout": timeout}})
    return f"waitFor コマンドをキューに追加: {selector} (timeout={timeout}ms)"


@tool
def browser_navigate(url: str) -> str:
    """現在のタブで指定したURLに遷移する。http/https のみ許可。

    Args:
        url: 遷移先URL (例: "https://example.com")
    """
    get_commands_queue().append({"action": "navigate", "data": {"value": url}})
    return f"navigate コマンドをキューに追加: {url}"


# エージェントに渡すツールリスト
browser_tools = [
    # Zenn BrowserAIAgent 由来
    browser_click,
    browser_fill_form,
    browser_scroll,
    browser_rewrite,
    browser_download,
    browser_open_new_tab,
    browser_copy,
    # 追加
    browser_get_text,
    browser_wait_for,
    browser_navigate,
]
```

### 8.2 エージェントへのツール組み込み (`agent/app.py` Phase3 更新)

Phase3 では `app.py` の Agent 初期化を以下に変更:

```python
from agent.browser_tools import browser_tools

agent = Agent(
    system_prompt="""あなたはブラウザ操作を支援するAIアシスタントです。
ユーザーから送られるページ情報（URL、タイトル、選択テキスト、ページHTML）を元に、
質問に回答してください。

ブラウザを操作する必要がある場合は、提供されたツールを使ってください。
ツールを使うと、操作コマンドがキューに蓄積され、クライアント側で実行されます。

ページHTMLからCSSセレクタを読み取り、正確に指定してください。
重要:
- セレクタは具体的に指定（id > class > tag の優先順）
- 操作前に必ずユーザーに何をするか説明してください
- 危険な操作（削除、送信等）は特に慎重に確認してください""",
    tools=browser_tools,
    callback_handler=None,
)
```

**プロンプトでコマンド JSON を書かせるのではなく、LLM がネイティブの tool_use で
`browser_click(selector="#submit-btn")` のように呼び出す。**
Strands が tool 関数を実行 → コマンドが `commands_queue` に蓄積 →
レスポンスの `commands` フィールドでクライアントに返る。

### レスポンス例

```json
{
  "response": "メールアドレスを入力して送信ボタンをクリックします。",
  "commands": [
    {"action": "fillForm", "data": {"query": "#email", "value": "user@example.com"}},
    {"action": "click", "data": {"query": "#submit-btn"}}
  ]
}
```

### 8.3 content.js: コマンド実行（Zenn BrowserAIAgent 準拠）

Zenn版の実装をベースに、追加コマンドを統合。
**メッセージ形式は `{ action, data }` で統一**（Zenn版と同じ）。

```javascript
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // --- ページ情報取得（セクション7で定義済み） ---
  // getHTML / getPageInfo はセクション7で定義済み（セキュリティフィルタリング込み）
  // このセクション(Phase3)ではコマンド実行ハンドラのみを追加する

  if (message.action === "getPageInfo") {
    sendResponse({
      url: location.href,
      title: document.title,
      selectedText: window.getSelection()?.toString() || "",
    });
    return;
  }

  // --- Zenn BrowserAIAgent 由来のコマンド ---

  if (message.action === "fillForm" && message.data) {
    (async () => {
      const { query, value } = message.data;
      const el = document.querySelector(query);
      if (!el) { sendResponse({ status: `要素が見つかりません: ${query}` }); return; }

      el.focus();
      await delay(100);

      if (el.type === "checkbox" || el.type === "radio") {
        // チェックボックス/ラジオボタンは checked を切り替え（INPUT判定より先に処理）
        el.checked = !el.checked;
      } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
        el.value = value;
      } else if (el.contentEditable === "true") {
        el.textContent = value; // innerHTML はXSSリスクがあるため textContent を使用
      }

      await delay(100);
      el.blur();
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      sendResponse({ status: "フォームが入力されました。" });
    })();
    return true; // 非同期
  }

  if (message.action === "click" && message.data) {
    const el = document.querySelector(message.data.query);
    if (el) el.click();
    sendResponse({ status: el ? "クリックされました。" : `要素が見つかりません: ${message.data.query}` });
    return;
  }

  if (message.action === "scroll" && message.data) {
    window.scrollBy(0, message.data.value);
    sendResponse({ status: "スクロールされました。" });
    return;
  }

  if (message.action === "rewrite" && message.data) {
    const el = document.querySelector(message.data.query);
    if (el) el.textContent = message.data.value;
    sendResponse({ status: el ? "リライトされました。" : `要素が見つかりません: ${message.data.query}` });
    return;
  }

  if (message.action === "download" && message.data) {
    const blob = new Blob([message.data.value], { type: "text/plain" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = message.data.query;
    link.click();
    sendResponse({ status: "ダウンロードされました。" });
    return;
  }

  if (message.action === "openNewTab" && message.data) {
    window.open(message.data.value, "_blank");
    sendResponse({ status: "新しいタブが開かれました。" });
    return;
  }

  if (message.action === "copy" && message.data) {
    navigator.clipboard.writeText(message.data.value);
    sendResponse({ status: "クリップボードにコピーされました。" });
    return;
  }

  // --- 追加コマンド ---

  if (message.action === "getText" && message.data) {
    const el = document.querySelector(message.data.query);
    sendResponse({ text: el?.textContent || "", status: "テキストを取得しました。" });
    return;
  }

  if (message.action === "waitFor" && message.data) {
    const { query, timeout = 5000 } = message.data;
    const existing = document.querySelector(query);
    if (existing) { sendResponse({ status: "要素が見つかりました。" }); return; }

    let resolved = false;
    const observer = new MutationObserver(() => {
      if (!resolved && document.querySelector(query)) {
        resolved = true;
        clearTimeout(timer);
        observer.disconnect();
        sendResponse({ status: "要素が見つかりました。" });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        observer.disconnect();
        sendResponse({ status: "タイムアウト" });
      }
    }, timeout);
    return true; // 非同期
  }

  if (message.action === "navigate" && message.data) {
    window.location.href = message.data.value;
    sendResponse({ status: "遷移します。" });
    return;
  }
});
```

### 8.4 background.js: コマンド実行（tool use 方式）

エージェントのレスポンスに `commands` フィールドがあればブラウザ操作を実行する。
**正規表現パースは不要**。tool use により構造化 JSON が保証されている。
コマンドは Zenn版と同じ `{ action, data }` 形式なので、
**content.js にそのまま `chrome.tabs.sendMessage` で渡せる**。

```javascript
// ─── コマンド許可リスト（allowlist）: これ以外のアクションは拒否する ───
// エージェント側にHITLは不要。Chrome拡張のUI確認だけで実現する。
const AUTO_EXECUTE = new Set(["getText", "scroll", "copy", "getHTML", "getPageSummary"]);
const REQUIRES_APPROVAL = new Set([
  "click", "fillForm", "rewrite", "download", "openNewTab", "navigate", "waitFor",
]);
// 全許可アクション = AUTO_EXECUTE + REQUIRES_APPROVAL
const ALLOWED_ACTIONS = new Set([...AUTO_EXECUTE, ...REQUIRES_APPROVAL]);

// URL検証: http/https のみ許可（javascript:, data: 等を拒否）
function isValidUrl(url) {
  try { return ["http:", "https:"].includes(new URL(url).protocol); }
  catch { return false; }
}

// エージェント応答を処理（handleChat / handleChatStream の完了後に呼ぶ）
async function processAgentResponse(responseData, tabId) {
  const { response, commands } = responseData;

  // commands がなければ通常の回答モード（テキストのみ）
  if (!commands || commands.length === 0) return null;

  // allowlist にないアクションは拒否（未知コマンドの実行を防止）
  const unknownCmds = commands.filter((cmd) => !ALLOWED_ACTIONS.has(cmd.action));
  if (unknownCmds.length > 0) {
    chrome.runtime.sendMessage({
      type: "COMMAND_RESULTS",
      results: [{ status: `不明なアクション: ${unknownCmds.map((c) => c.action).join(", ")}` }],
    });
    return null;
  }

  // 承認が必要なコマンドが含まれているか？
  const needsApproval = commands.some((cmd) => REQUIRES_APPROVAL.has(cmd.action));

  if (needsApproval) {
    // サイドパネルにプレビュー表示 → ユーザーが承認/拒否するまで待機
    const approved = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "COMMAND_PREVIEW", commands });
      const listener = (msg) => {
        if (msg.type === "CONFIRM_EXECUTE" || msg.type === "REJECT_EXECUTE") {
          chrome.runtime.onMessage.removeListener(listener);
          resolve(msg.type === "CONFIRM_EXECUTE");
        }
      };
      chrome.runtime.onMessage.addListener(listener);
    });
    if (!approved) {
      chrome.runtime.sendMessage({
        type: "COMMAND_RESULTS",
        results: [{ status: "ユーザーにより拒否されました。" }],
      });
      return null;
    }
  }

  // コマンドを順次実行
  const results = [];
  for (const cmd of commands) {
    // navigate / openNewTab はURL検証（javascript: / data: を拒否）
    if ((cmd.action === "navigate" || cmd.action === "openNewTab") && cmd.data?.value) {
      if (!isValidUrl(cmd.data.value)) {
        results.push({ status: `不正なURL: ${cmd.data.value}` });
        break;
      }
    }
    const result = await chrome.tabs.sendMessage(tabId, cmd);
    results.push(result);
  }

  // 実行結果をサイドパネルに通知
  chrome.runtime.sendMessage({ type: "COMMAND_RESULTS", results });
  return results;
}
```

---

## 9. IAM権限まとめ

### Lambda 実行ロール

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "bedrock-agentcore:InvokeAgentRuntime",
      "Resource": [
        "arn:aws:bedrock-agentcore:<REGION>:<ACCOUNT>:runtime/<RUNTIME_ID>",
        "arn:aws:bedrock-agentcore:<REGION>:<ACCOUNT>:runtime/<RUNTIME_ID>/runtime-endpoint/*"
      ]
    }
  ]
}
```

### AgentCore Runtime ロール

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream"
      ],
      "Resource": "arn:aws:bedrock:<REGION>::foundation-model/*"
    }
  ]
}
```

---

## 10. CORS設定チェックリスト

| 項目 | 設定値 |
|------|--------|
| `Access-Control-Allow-Origin` | `chrome-extension://<EXTENSION_ID>`（Phase1/2共通） |
| `Access-Control-Allow-Methods` | `POST, OPTIONS` |
| `Access-Control-Allow-Headers` | `Content-Type, Authorization` |
| API Gateway CORS設定 | HTTP API のCORSプリフライトで上記を設定 |

---

## 11. 制約・注意事項

| 項目 | 内容 |
|------|------|
| Lambda タイムアウト | 最大15分。AgentCoreは最大60分接続だが、Lambda側が先にタイムアウトする |
| runtimeSessionId | 最小33文字、最大256文字。`session-<UUID>` 形式で33文字以上を確保 |
| ペイロード上限 | InvokeAgentRuntime: 最大100MB |
| ストリーミング | Phase2 では REST API を使用。HTTP API はレスポンスストリーミング非対応のため不可 |
| Chrome拡張 Service Worker | Manifest V3ではService Workerが非アクティブ時に停止する。長時間ストリーミングでは`chrome.alarms`等でキープアライブが必要 |
| OAuth (Chrome拡張) | `chrome.identity.launchWebAuthFlow`を使用。`identity` permission が必要 |
| eval禁止 | Manifest V3ではCSPでevalが禁止されているため、コマンド方式は必須 |

---

## 12. デプロイ手順（Phase1 最短パス）

```bash
# 1. AgentCore エージェントをデプロイ
cd agent/
pip install bedrock-agentcore-starter-toolkit
agentcore configure --entrypoint app.py --non-interactive
agentcore deploy
# → AGENT_RUNTIME_ARN をメモ

# 2. CDKでインフラをデプロイ
cd ../infra/
npm install
# AGENT_RUNTIME_ARN を cdk.json の context or 環境変数に設定
npx cdk deploy

# 3. Chrome拡張をロード
# chrome://extensions → デベロッパーモード → extension/ フォルダを読み込み
# background.js の API_BASE_URL を CDK出力の ApiEndpoint に書き換え
```

---

## 参考資料

- [Qiita: Chrome拡張 → API Gateway → Lambda → AgentCore 最小構成](https://qiita.com/nasuvitz/items/9159cb1980ce61ae613f)
- [Qiita: サイドパネル常駐UI版](https://qiita.com/nasuvitz/items/ebc1b86310d27f834bae)
- [DevelopersIO: API Gateway + Lambda + AgentCore ストリーミング](https://dev.classmethod.jp/articles/amazon-bedrock-agentcore-runtime-api-gateway-lambda-streaming-response/)
- [msysh blog: Lambda経由ストリーム応答 & Proxy の意義](https://blog.msysh.me/posts/2025/08/agentcore-runtime-stream-response-via-lambda.html)
- [Zenn: BrowserAIAgent（コマンド限定・eval回避）](https://zenn.dev/nabettu/articles/dc4aeb4dcdb89f)
- [AWS API Reference: InvokeAgentRuntime](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeAgentRuntime.html)
- [AWS DevGuide: Invoke an AgentCore Runtime agent](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-invoke-agent.html)
- [Strands Agents: TypeScript Agent Deployment](https://strandsagents.com/latest/documentation/docs/examples/typescript/deploy_to_bedrock_agentcore/index.md)
- [AgentCore Starter Toolkit: Streaming Example](https://aws.github.io/bedrock-agentcore-starter-toolkit/examples/integrations/agentic-frameworks/strands/strands-agent-streaming-example.md)
