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
    browser_click,
    browser_fill_form,
    browser_scroll,
    browser_rewrite,
    browser_download,
    browser_open_new_tab,
    browser_copy,
    browser_get_text,
    browser_wait_for,
    browser_navigate,
]
