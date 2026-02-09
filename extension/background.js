// --- 設定 ---
const API_BASE_URL = "https://xxxxxxxx.execute-api.ap-northeast-1.amazonaws.com/prod";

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

// ページ遷移後にタブの読み込み完了を待つ
function waitForTabLoad(tabId, timeout = 5000) {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") return resolve();
      const listener = (id, info) => {
        if (id === tabId && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, timeout);
    });
  });
}

// ─── エージェントループ: 1コマンドずつ実行 → 結果フィードバック → 次のステップ ───

async function handleChatStream({ prompt, tabId }) {
  let currentPrompt = prompt;
  const MAX_ITERATIONS = 10;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    await ensureContentScript(tabId);
    const sessionId = getSessionId(tabId);
    const pageInfo = await getPageInfo(tabId);

    const { pendingCommands, hadError } = await streamOneRound(
      currentPrompt, pageInfo, sessionId, tabId
    );

    if (hadError || !pendingCommands) break;

    const results = await processAgentResponse({ commands: pendingCommands }, tabId);
    if (!results) break; // ユーザーが拒否

    // ページ遷移を待ってから次のターンへ
    await waitForTabLoad(tabId);

    const resultText = results.map((r) => r.status || r.text || "完了").join(", ");
    currentPrompt = `コマンド実行結果: ${resultText}\n次のステップがあれば続けてください。なければ完了と報告してください。`;
  }

  // ループ終了 → send ボタンを再有効化
  chrome.runtime.sendMessage({ type: "STREAM_EVENT", tabId, data: { type: "done" } });
}

// ─── 1ラウンドの SSE ストリーミング ───

async function streamOneRound(prompt, pageInfo, sessionId, tabId) {
  let response;
  try {
    response = await fetch(`${API_BASE_URL}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, pageInfo, sessionId }),
    });
  } catch (err) {
    chrome.runtime.sendMessage({
      type: "STREAM_EVENT", tabId,
      data: { type: "error", message: err.message },
    });
    return { pendingCommands: null, hadError: true };
  }

  if (!response.ok) {
    chrome.runtime.sendMessage({
      type: "STREAM_EVENT", tabId,
      data: { type: "error", message: `API error: ${response.status}` },
    });
    return { pendingCommands: null, hadError: true };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pendingCommands = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();

    for (const event of events) {
      const dataLine = event.split(/\r?\n/).find((l) => l.startsWith("data: "));
      if (!dataLine) continue;

      let parsed;
      try {
        parsed = JSON.parse(dataLine.slice(6));
      } catch {
        continue;
      }

      // session はセッション管理 + 転送、error は転送して中断
      if (parsed.type === "session" || parsed.type === "error") {
        if (parsed.type === "session" && parsed.sessionId) {
          sessions.set(tabId, parsed.sessionId);
        }
        chrome.runtime.sendMessage({ type: "STREAM_EVENT", tabId, data: parsed });
        if (parsed.type === "error") return { pendingCommands: null, hadError: true };
        continue;
      }

      // done はサイドパネルに転送しない（ループ側で制御）
      if (parsed.type === "done") continue;

      // コマンドイベント蓄積
      if (parsed.commands && Array.isArray(parsed.commands)) {
        pendingCommands = parsed.commands;
        continue;
      }

      // テキスト抽出 + サイドパネルに転送
      let text = null;
      if (typeof parsed.data === "string") {
        text = parsed.data;
      } else if (parsed?.event?.contentBlockDelta?.delta?.text) {
        text = parsed.event.contentBlockDelta.delta.text;
      }
      if (text) {
        chrome.runtime.sendMessage({
          type: "STREAM_EVENT", tabId,
          data: { type: "text", content: text },
        });
      }
    }
  }

  return { pendingCommands, hadError: false };
}

// ─── コマンド実行 ───

async function processAgentResponse(responseData, tabId) {
  const { commands } = responseData;

  if (!commands || commands.length === 0) return null;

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
    return null;
  }

  // 承認が必要なコマンドが含まれているか？
  const needsApproval = commands.some((cmd) => REQUIRES_APPROVAL.has(cmd.action));

  if (needsApproval) {
    // セレクタをラベルに解決（表示用）
    let labeledCommands = commands;
    try {
      labeledCommands = await chrome.tabs.sendMessage(tabId, {
        action: "resolveCommandLabels",
        commands,
      });
    } catch {}

    // サイドパネルにプレビュー表示 → ユーザーが承認/拒否するまで待機
    const approved = await new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: "STREAM_EVENT",
        tabId,
        data: { type: "command_preview", commands: labeledCommands },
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
      return null;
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

  return results;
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
