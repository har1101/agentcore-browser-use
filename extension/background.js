// --- 設定 ---
const API_BASE_URL = "https://bafmej43d1.execute-api.ap-northeast-1.amazonaws.com/prod";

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

// ─── コマンド許可リスト（allowlist） ───
const AUTO_EXECUTE = new Set(["getText", "scroll", "copy", "getHTML", "getPageSummary"]);
const REQUIRES_APPROVAL = new Set([
  "click", "fillForm", "rewrite", "download", "openNewTab", "navigate", "waitFor",
]);
const ALLOWED_ACTIONS = new Set([...AUTO_EXECUTE, ...REQUIRES_APPROVAL]);

// URL検証: http/https のみ許可（javascript:, data: 等を拒否）
function isValidUrl(url) {
  try { return ["http:", "https:"].includes(new URL(url).protocol); }
  catch { return false; }
}

// content.js がロード済みか確認し、未ロードなら注入する
async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { action: "ping" });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  }
}

// メッセージハンドラ
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "CHAT") {
    handleChatStream(message);
    sendResponse({ streaming: true });
    return false;
  }
});

async function handleChatStream({ prompt, tabId }) {
  await ensureContentScript(tabId);
  const sessionId = getSessionId(tabId);
  const pageInfo = await getPageInfo(tabId);

  let response;
  try {
    response = await fetch(`${API_BASE_URL}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, pageInfo, sessionId }),
    });
  } catch (err) {
    chrome.runtime.sendMessage({
      type: "STREAM_EVENT",
      tabId,
      data: { type: "error", message: err.message },
    });
    return;
  }

  if (!response.ok) {
    chrome.runtime.sendMessage({
      type: "STREAM_EVENT",
      tabId,
      data: { type: "error", message: `API error: ${response.status}` },
    });
    return;
  }

  // SSE をパースしてサイドパネルに中継
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pendingCommands = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    // \r\n と \n の両方に対応
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop(); // 未完了分を残す

    for (const event of events) {
      const dataLine = event
        .split(/\r?\n/)
        .find((l) => l.startsWith("data: "));
      if (!dataLine) continue;

      let parsed;
      try {
        parsed = JSON.parse(dataLine.slice(6));
      } catch {
        // Python repr 文字列や部分JSON等はスキップ
        continue;
      }

      // カスタムイベント（session / done / error）
      if (parsed.type === "session" || parsed.type === "done" || parsed.type === "error") {
        if (parsed.type === "session" && parsed.sessionId) {
          sessions.set(tabId, parsed.sessionId);
        }
        chrome.runtime.sendMessage({ type: "STREAM_EVENT", tabId, data: parsed });
        continue;
      }

      // コマンドイベント検出（ストリーム終了後にまとめて処理）
      if (parsed.commands && Array.isArray(parsed.commands)) {
        pendingCommands = parsed.commands;
        continue;
      }

      // AgentCore Strands イベントからテキスト抽出
      let text = null;

      // パターン1: Strands data イベント {"data": "テキスト"}
      if (typeof parsed.data === "string") {
        text = parsed.data;
      }
      // パターン2: Raw モデルイベント {"event": {"contentBlockDelta": {"delta": {"text": "..."}}}}
      else if (parsed?.event?.contentBlockDelta?.delta?.text) {
        text = parsed.event.contentBlockDelta.delta.text;
      }

      if (text) {
        chrome.runtime.sendMessage({
          type: "STREAM_EVENT",
          tabId,
          data: { type: "text", content: text },
        });
      }
    }
  }

  // ストリーム終了後、蓄積したコマンドを処理
  if (pendingCommands) {
    await processAgentResponse({ commands: pendingCommands }, tabId);
  }
}

// ─── コマンド実行 ───

async function processAgentResponse(responseData, tabId) {
  const { commands } = responseData;

  if (!commands || commands.length === 0) return;

  // allowlist にないアクションは拒否
  const unknownCmds = commands.filter((cmd) => !ALLOWED_ACTIONS.has(cmd.action));
  if (unknownCmds.length > 0) {
    chrome.runtime.sendMessage({
      type: "STREAM_EVENT",
      tabId,
      data: {
        type: "command_results",
        results: [{ status: `不明なアクション: ${unknownCmds.map((c) => c.action).join(", ")}` }],
      },
    });
    return;
  }

  // 承認が必要なコマンドが含まれているか？
  const needsApproval = commands.some((cmd) => REQUIRES_APPROVAL.has(cmd.action));

  if (needsApproval) {
    // サイドパネルにプレビュー表示 → ユーザーが承認/拒否するまで待機
    const approved = await new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: "STREAM_EVENT",
        tabId,
        data: { type: "command_preview", commands },
      });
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
        type: "STREAM_EVENT",
        tabId,
        data: { type: "command_results", results: [{ status: "ユーザーにより拒否されました。" }] },
      });
      return;
    }
  }

  // コマンドを順次実行
  const results = [];
  for (const cmd of commands) {
    // navigate / openNewTab はURL検証
    if ((cmd.action === "navigate" || cmd.action === "openNewTab") && cmd.data?.value) {
      if (!isValidUrl(cmd.data.value)) {
        results.push({ status: `不正なURL: ${cmd.data.value}` });
        break;
      }
    }
    try {
      const result = await chrome.tabs.sendMessage(tabId, cmd);
      results.push(result);
    } catch (err) {
      results.push({ status: `実行エラー: ${err.message}` });
    }
  }

  // 実行結果をサイドパネルに通知
  chrome.runtime.sendMessage({
    type: "STREAM_EVENT",
    tabId,
    data: { type: "command_results", results },
  });
}

async function getPageInfo(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const info = {
    url: tab.url || "",
    title: tab.title || "",
    selectedText: "",
    pageSummary: null,
  };

  try {
    const [textResult, summaryResult] = await Promise.all([
      chrome.tabs.sendMessage(tabId, { action: "getSelectedText" }),
      chrome.tabs.sendMessage(tabId, { action: "getPageSummary" }),
    ]);
    info.selectedText = textResult?.selectedText || "";
    info.pageSummary = summaryResult || null;
  } catch {
    // content.js が未ロードの場合
  }

  return info;
}
