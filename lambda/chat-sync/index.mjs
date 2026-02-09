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
  const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{33,256}$/;
  const runtimeSessionId =
    sessionId && SESSION_ID_REGEX.test(sessionId)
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
    if (typeof response.response[Symbol.asyncIterator] === "function") {
      for await (const chunk of response.response) {
        responseText += decoder.decode(chunk, { stream: true });
      }
    } else {
      responseText = decoder.decode(response.response);
    }
  }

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

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
    },
    body: JSON.stringify({
      response: parsedResponse,
      sessionId: runtimeSessionId,
      ...(commands.length > 0 && { commands }),
    }),
  };
};
