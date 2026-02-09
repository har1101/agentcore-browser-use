import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as iam from "aws-cdk-lib/aws-iam";
import * as agentcore from "@aws-cdk/aws-bedrock-agentcore-alpha";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import { ContainerImageBuild } from "deploy-time-build";
import * as path from "path";
import { Construct } from "constructs";

export class InfraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- AgentCore Runtime ---
    // CodeBuild で ARM64 イメージをビルド
    const agentImage = new ContainerImageBuild(this, "AgentImage", {
      directory: path.join(__dirname, "../../agent"),
      platform: Platform.LINUX_ARM64,
    });

    const agentRuntime = new agentcore.Runtime(this, "AgentRuntime", {
      runtimeName: "agentcore_browser_use",
      agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromEcrRepository(
        agentImage.repository,
        agentImage.imageTag
      ),
      networkConfiguration:
        agentcore.RuntimeNetworkConfiguration.usingPublicNetwork(),
      authorizerConfiguration:
        agentcore.RuntimeAuthorizerConfiguration.usingIAM(),
    });

    // Bedrock モデル呼び出し権限
    agentRuntime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          "arn:aws:bedrock:*::foundation-model/*",
          "arn:aws:bedrock:*:*:inference-profile/*",
        ],
      })
    );

    // --- Phase1: 非ストリーミング Lambda ---
    const chatSyncFn = new lambda.Function(this, "ChatSyncFn", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/chat-sync"),
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
      environment: {
        AGENT_RUNTIME_ARN: agentRuntime.agentRuntimeArn,
      },
    });

    // Lambda に AgentCore 呼び出し権限を付与
    agentRuntime.grantInvoke(chatSyncFn);

    // --- Phase2: ストリーミング Lambda ---
    const chatStreamFn = new lambda.Function(this, "ChatStreamFn", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/chat-stream"),
      timeout: cdk.Duration.minutes(15),
      memorySize: 256,
      environment: {
        AGENT_RUNTIME_ARN: agentRuntime.agentRuntimeArn,
      },
    });

    agentRuntime.grantInvoke(chatStreamFn);

    // --- REST API ---
    const restApi = new apigw.RestApi(this, "AgentcoreApi", {
      restApiName: "agentcore-browser-use-api",
      defaultCorsPreflightOptions: {
        allowOrigins: apigw.Cors.ALL_ORIGINS, // デプロイ後に chrome-extension://EXTENSION_ID に限定
        allowMethods: ["POST", "OPTIONS"],
        allowHeaders: ["Content-Type", "Authorization"],
      },
    });

    const chatResource = restApi.root.addResource("chat");

    // POST /chat/sync（Phase1: 非ストリーミング）
    const chatSyncResource = chatResource.addResource("sync");
    chatSyncResource.addMethod(
      "POST",
      new apigw.LambdaIntegration(chatSyncFn)
    );

    // POST /chat（Phase2: ストリーミング）
    chatResource.addMethod(
      "POST",
      new apigw.LambdaIntegration(chatStreamFn, {
        responseTransferMode: apigw.ResponseTransferMode.STREAM,
      })
    );

    new cdk.CfnOutput(this, "ApiEndpoint", {
      value: restApi.url,
    });

    new cdk.CfnOutput(this, "AgentRuntimeArn", {
      value: agentRuntime.agentRuntimeArn,
    });
  }
}
