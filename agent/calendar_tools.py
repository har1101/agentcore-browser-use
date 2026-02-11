import os
from datetime import datetime, timezone, timedelta

from strands import tool
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

JST = timezone(timedelta(hours=9))


def _get_calendar_service():
    creds = Credentials(
        token=None,
        refresh_token=os.environ["GOOGLE_REFRESH_TOKEN"],
        client_id=os.environ["GOOGLE_CLIENT_ID"],
        client_secret=os.environ["GOOGLE_CLIENT_SECRET"],
        token_uri="https://oauth2.googleapis.com/token",
    )
    return build("calendar", "v3", credentials=creds)


@tool
def calendar_get_daily_schedule(date: str) -> str:
    """指定日の1日のスケジュールを Google Calendar から取得します。

    Args:
        date: 取得する日付（YYYY-MM-DD 形式）
    """
    try:
        target = datetime.strptime(date, "%Y-%m-%d")
    except ValueError:
        return f"日付の形式が不正です: {date}（YYYY-MM-DD で指定してください）"

    time_min = datetime(target.year, target.month, target.day, 0, 0, 0, tzinfo=JST)
    time_max = datetime(target.year, target.month, target.day, 23, 59, 59, tzinfo=JST)

    try:
        service = _get_calendar_service()
        result = service.events().list(
            calendarId="primary",
            timeMin=time_min.isoformat(),
            timeMax=time_max.isoformat(),
            singleEvents=True,
            orderBy="startTime",
        ).execute()
    except Exception as e:
        return f"Google Calendar API エラー: {e}"

    events = result.get("items", [])
    if not events:
        return f"{date} の予定はありません。"

    lines = [f"📅 {date} のスケジュール（{len(events)}件）"]
    for ev in events:
        start = ev["start"].get("dateTime", ev["start"].get("date", ""))
        end = ev["end"].get("dateTime", ev["end"].get("date", ""))
        summary = ev.get("summary", "(タイトルなし)")

        # 時刻部分のみ抽出（終日イベントは "終日" と表示）
        if "T" in start:
            s = datetime.fromisoformat(start).astimezone(JST).strftime("%H:%M")
            e = datetime.fromisoformat(end).astimezone(JST).strftime("%H:%M")
            lines.append(f"  {s} - {e}: {summary}")
        else:
            lines.append(f"  終日: {summary}")

    return "\n".join(lines)


calendar_tools = [calendar_get_daily_schedule]
