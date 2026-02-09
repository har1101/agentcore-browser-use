const messagesEl = document.getElementById("messages");
const promptEl = document.getElementById("prompt");
const sendBtn = document.getElementById("send-btn");

// 現在のタブID（ストリーミングイベントのフィルタリング用）
let activeTabId = null;

chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  if (tab) activeTabId = tab.id;
});

// タブ切り替え時にactiveTabIdを更新
chrome.tabs.onActivated.addListener(({ tabId }) => {
  activeTabId = tabId;
});

sendBtn.addEventListener("click", sendMessage);
promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

// ストリーミングイベントの受信
let currentAssistantEl = null;
let currentAssistantText = "";

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "STREAM_EVENT") {
    // tabId が一致するイベントのみ描画（複数タブの混線防止）
    if (message.tabId && message.tabId !== activeTabId) return;
    handleStreamEvent(message.data);
  }
});

function handleStreamEvent(data) {
  switch (data.type) {
    case "session":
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
      if (!currentAssistantEl) {
        currentAssistantEl = appendMessage("assistant", "");
      }
      currentAssistantEl.textContent = `エラー: ${data.message}`;
      currentAssistantEl = null;
      currentAssistantText = "";
      sendBtn.disabled = false;
      break;
    case "command_preview":
      showCommandPreview(data.commands);
      break;
    case "command_results":
      showCommandResults(data.results);
      break;
  }
}

// ─── コマンドプレビュー＆承認 UI ───

function formatCommand(cmd) {
  const label = cmd.label || cmd.data?.query || "";
  const v = cmd.data?.value || "";
  switch (cmd.action) {
    case "click":      return `クリック: ${label}`;
    case "fillForm":   return `入力: ${label} に "${v}"`;
    case "rewrite":    return `書き換え: ${label} を "${v}"`;
    case "scroll":     return `スクロール: ${v}px`;
    case "navigate":   return `ページ移動: ${v}`;
    case "openNewTab": return `新タブで開く: ${v}`;
    case "download":   return `ダウンロード: ${cmd.data?.query || ""}`;
    case "copy":       return `コピー: "${v}"`;
    case "getText":    return `テキスト取得: ${label}`;
    case "waitFor":    return `要素を待機: ${label}`;
    default:           return `${cmd.action}: ${label || v}`;
  }
}

function showCommandPreview(commands) {
  // テキストストリーミング終了を確定
  currentAssistantEl = null;
  currentAssistantText = "";

  const container = document.createElement("div");
  container.className = "command-preview";

  const title = document.createElement("div");
  title.className = "command-preview-title";
  title.textContent = "以下の操作を実行します:";
  container.appendChild(title);

  const list = document.createElement("ul");
  list.className = "command-list";
  for (const cmd of commands) {
    const li = document.createElement("li");
    li.textContent = formatCommand(cmd);
    list.appendChild(li);
  }
  container.appendChild(list);

  const btnArea = document.createElement("div");
  btnArea.className = "command-btn-area";

  const approveBtn = document.createElement("button");
  approveBtn.className = "approve-btn";
  approveBtn.textContent = "実行";
  approveBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "CONFIRM_EXECUTE" });
    container.remove();
  });

  const rejectBtn = document.createElement("button");
  rejectBtn.className = "reject-btn";
  rejectBtn.textContent = "キャンセル";
  rejectBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "REJECT_EXECUTE" });
    container.remove();
  });

  btnArea.appendChild(approveBtn);
  btnArea.appendChild(rejectBtn);
  container.appendChild(btnArea);

  messagesEl.appendChild(container);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function showCommandResults(results) {
  const container = document.createElement("div");
  container.className = "message assistant command-result";
  const lines = results.map((r) => r.status || r.text || "完了").join("\n");
  container.textContent = lines;
  messagesEl.appendChild(container);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function sendMessage() {
  const prompt = promptEl.value.trim();
  if (!prompt) return;

  appendMessage("user", prompt);
  promptEl.value = "";
  sendBtn.disabled = true;

  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  activeTabId = tab.id;

  try {
    await chrome.runtime.sendMessage({
      type: "CHAT",
      prompt,
      tabId: tab.id,
    });
  } catch (err) {
    appendMessage("assistant", `エラー: ${err.message}`);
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
