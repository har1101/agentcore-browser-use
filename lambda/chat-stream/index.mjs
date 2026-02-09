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
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type,Authorization",
      },
    });

    try {
      const rawBody = event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf-8")
        : event.body;
      const body = JSON.parse(rawBody);
      const { prompt, pageInfo, sessionId } = body;

      // runtimeSessionId: 最小33文字、英数字/ハイフン/アンダースコアのみ
      const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{33,256}$/;
      const runtimeSessionId =
        sessionId && SESSION_ID_REGEX.test(sessionId)
          ? sessionId
          : `session-${crypto.randomUUID()}`;

      // セッションIDを最初のイベントとして送信
      httpStream.write(
        `data: ${JSON.stringify({ type: "session", sessionId: runtimeSessionId })}\n\n`
      );

      const payload = JSON.stringify({ prompt, pageInfo });

      const command = new InvokeAgentRuntimeCommand({
        agentRuntimeArn: AGENT_RUNTIME_ARN,
        runtimeSessionId,
        payload: new TextEncoder().encode(payload),
      });

      const response = await client.send(command);

      // AgentCore のレスポンスストリームをそのままパイプスルー
      // (参考: https://github.com/yuu551/agentcore-api-gateway-streaming)
      // Lambda ではパースせず、クライアント側でテキスト抽出する
      for await (const chunk of response.response) {
        httpStream.write(chunk);
      }

      // 完了イベント
      httpStream.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    } catch (err) {
      httpStream.write(
        `data: ${JSON.stringify({ type: "error", message: err.message })}\n\n`
      );
    } finally {
      httpStream.end();
    }
  }
);
