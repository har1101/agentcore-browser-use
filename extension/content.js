// ─── ページ情報取得（Phase 1） ───

let lastSelectedText = "";
document.addEventListener("mouseup", () => {
  const text = window.getSelection()?.toString()?.trim() || "";
  if (text) lastSelectedText = text;
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── DOM 要約: エージェントがセレクタを正確に指定できるよう要素情報を収集 ───

function getPageSummary() {
  const MAX = 50;
  const result = { links: [], buttons: [], inputs: [], headings: [] };

  // 可視性チェック: display:none を除外、position:fixed は許可
  function isVisible(el) {
    if (el.offsetParent !== null) return true;
    return getComputedStyle(el).position === "fixed";
  }

  // セレクタ生成: id > tag.class(ユニーク) > [data-testid] > 親からの nth-of-type
  function sel(el, depth = 0) {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const tag = el.tagName.toLowerCase();

    // ユニークな class を探す
    for (const cls of el.classList) {
      if (document.querySelectorAll(`${tag}.${CSS.escape(cls)}`).length === 1) {
        return `${tag}.${CSS.escape(cls)}`;
      }
    }

    // data-testid
    const testId = el.getAttribute("data-testid");
    if (testId) return `[data-testid="${CSS.escape(testId)}"]`;

    // 再帰上限
    if (depth > 3) return tag;

    const parent = el.parentElement;
    if (parent) {
      const siblings = [...parent.children].filter((c) => c.tagName === el.tagName);
      if (siblings.length > 1) {
        const idx = siblings.indexOf(el) + 1;
        return `${sel(parent, depth + 1)} > ${tag}:nth-of-type(${idx})`;
      }
      return `${sel(parent, depth + 1)} > ${tag}`;
    }
    return tag;
  }

  // リンク
  for (const a of document.querySelectorAll("a[href], [role='link']")) {
    if (result.links.length >= MAX) break;
    if (!isVisible(a)) continue;
    const text = a.textContent.trim().slice(0, 60);
    if (!text) continue;
    result.links.push({ selector: sel(a), text, href: (a.href || "").slice(0, 100) });
  }

  // ボタン
  for (const b of document.querySelectorAll(
    "button, [role='button'], [role='tab'], [role='menuitem'], input[type='submit'], input[type='button']"
  )) {
    if (result.buttons.length >= MAX) break;
    if (!isVisible(b)) continue;
    const text = (b.textContent || b.value || b.getAttribute("aria-label") || "").trim().slice(0, 40);
    if (!text) continue;
    result.buttons.push({ selector: sel(b), text });
  }

  // 入力欄
  for (const inp of document.querySelectorAll(
    "input:not([type='hidden']), textarea, select, [contenteditable='true']"
  )) {
    if (result.inputs.length >= MAX) break;
    if (!isVisible(inp)) continue;
    const label = inp.getAttribute("aria-label") || inp.getAttribute("placeholder") || inp.name || inp.type || "";
    const type = inp.type || (inp.hasAttribute("contenteditable") ? "contenteditable" : inp.tagName.toLowerCase());
    result.inputs.push({ selector: sel(inp), label: label.slice(0, 40), type });
  }

  // 見出し
  for (const h of document.querySelectorAll("h1, h2, h3")) {
    if (result.headings.length >= MAX) break;
    if (!isVisible(h)) continue;
    const text = h.textContent.trim().slice(0, 60);
    if (!text) continue;
    result.headings.push({ tag: h.tagName.toLowerCase(), text });
  }

  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "ping") {
    sendResponse({ ok: true });
    return;
  }

  if (message.action === "getSelectedText") {
    sendResponse({ selectedText: lastSelectedText });
    return;
  }

  if (message.action === "getPageSummary") {
    sendResponse(getPageSummary());
    return;
  }

  if (message.action === "resolveCommandLabels") {
    const results = message.commands.map((cmd) => {
      const q = cmd.data?.query;
      if (!q) return { ...cmd, label: "" };
      const el = document.querySelector(q);
      if (!el) return { ...cmd, label: q };
      const text = (el.textContent || el.value || el.getAttribute("aria-label")
        || el.getAttribute("placeholder") || "").trim().slice(0, 30);
      const tag = el.tagName.toLowerCase();
      return { ...cmd, label: text ? `「${text}」${tag}` : `${tag} 要素` };
    });
    sendResponse(results);
    return;
  }

  // ─── ブラウザ操作コマンド（Phase 3） ───

  if (message.action === "fillForm" && message.data) {
    (async () => {
      const { query, value } = message.data;
      const el = document.querySelector(query);
      if (!el) {
        sendResponse({ status: `要素が見つかりません: ${query}` });
        return;
      }

      el.focus();
      await delay(100);

      if (el.type === "checkbox" || el.type === "radio") {
        el.checked = !el.checked;
      } else if (
        el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT"
      ) {
        el.value = value;
      } else if (el.contentEditable === "true") {
        el.textContent = value;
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
    sendResponse({
      status: el
        ? "クリックされました。"
        : `要素が見つかりません: ${message.data.query}`,
    });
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
    sendResponse({
      status: el
        ? "リライトされました。"
        : `要素が見つかりません: ${message.data.query}`,
    });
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

  if (message.action === "getText" && message.data) {
    const el = document.querySelector(message.data.query);
    sendResponse({
      text: el?.textContent || "",
      status: "テキストを取得しました。",
    });
    return;
  }

  if (message.action === "waitFor" && message.data) {
    const { query, timeout = 5000 } = message.data;
    const existing = document.querySelector(query);
    if (existing) {
      sendResponse({ status: "要素が見つかりました。" });
      return;
    }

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
