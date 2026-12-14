import { randomUUID } from "node:crypto";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand
} from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";

const region = process.env.AWS_REGION || "af-south-1";
const bedrock = new BedrockRuntimeClient({ region });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const s3 = new S3Client({ region });
const sqs = new SQSClient({ region });
const sns = new SNSClient({ region });

const PROJECTS = JSON.parse(process.env.PROJECTS_JSON || "{}");
const PROJECT_ENUM = Object.keys(PROJECTS);
const MAX_STEPS = Math.min(4, Math.max(1, Number(process.env.MAX_AGENT_STEPS || 4)));
const MAX_OUTPUT_TOKENS = Math.min(1000, Math.max(200, Number(process.env.MAX_OUTPUT_TOKENS || 1000)));
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const SYSTEM_PROMPT = [
  "You are the STG Agentic Operations Assistant for the STG Command Centre in Zimbabwe.",
  "You help manage ZesaTracker, ZimMarket, Zim Price Watch, STG Business Manager, BrandBoost Lead Desk, and STG Command Centre.",
  "Use tools whenever a claim depends on live project status or saved task/note data.",
  "A project status check tests HTTP reachability only. It does NOT prove login, payments, orders, database access, feature behavior, or a full deployment is correct.",
  "Do not invent uptime, workflow results, customer data, prices, payments, task IDs, or tool outcomes.",
  "You may create tasks and save notes as requested. Only queue an email notification when the user explicitly asks you to notify someone.",
  "Never say you changed source code, deployed an application, changed Vercel/GitHub settings, modified Firebase/security rules, changed authentication, or altered payments: those actions are not available in this release.",
  "Do not ask for passwords, API keys, payment data, or other secrets.",
  "Never recommend adding the API key to website or browser JavaScript.",
  "Be clear, practical, and brief. Do not calculate or invent USD/ZWL conversions."
].join(" ");

const tools = [
  {
    toolSpec: {
      name: "check_project_status",
      description: "Check the public HTTP availability of one approved STG project URL. This is a reachability check, not a feature test.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            project: { type: "string", enum: PROJECT_ENUM, description: "Exact project name from the approved project list." }
          },
          required: ["project"],
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "create_task",
      description: "Create a follow-up task in the STG operations task list.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 3, maxLength: 160 },
            description: { type: "string", maxLength: 1200 },
            project: { type: "string", enum: [...PROJECT_ENUM, "General"] },
            priority: { type: "string", enum: ["LOW", "MEDIUM", "HIGH"] }
          },
          required: ["title", "project"],
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "list_open_tasks",
      description: "List the newest open follow-up tasks.",
      inputSchema: {
        json: {
          type: "object",
          properties: {},
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "complete_task",
      description: "Mark an existing task complete when the user explicitly asks for it.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            taskId: { type: "string", minLength: 10, maxLength: 80 }
          },
          required: ["taskId"],
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "save_note",
      description: "Save a private Markdown note in the encrypted, non-public S3 knowledge bucket.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 2, maxLength: 100 },
            content: { type: "string", minLength: 1, maxLength: 10000 }
          },
          required: ["title", "content"],
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "read_note",
      description: "Read one previously saved note using its exact notes/ key.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            key: { type: "string", minLength: 8, maxLength: 220 }
          },
          required: ["key"],
          additionalProperties: false
        }
      }
    }
  },
  {
    toolSpec: {
      name: "queue_notification",
      description: "Queue an SNS notification. Use only when the user explicitly asks to notify someone.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            subject: { type: "string", minLength: 3, maxLength: 90 },
            message: { type: "string", minLength: 5, maxLength: 1500 }
          },
          required: ["subject", "message"],
          additionalProperties: false
        }
      }
    }
  }
];

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    },
    body: JSON.stringify(payload)
  };
}

function safeString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
  return JSON.parse(raw);
}

function noteSlug(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "note";
}

async function checkProjectStatus(project) {
  const url = PROJECTS[project];
  if (!url) throw new Error("Project is not on the approved allowlist.");

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: { "user-agent": "STG-Agentic-Ops/1.0" }
    });
    const result = {
      project,
      url,
      httpStatus: response.status,
      reachable: response.status >= 200 && response.status < 500,
      durationMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      note: "HTTP reachability only; application features were not tested."
    };
    try { await response.body?.cancel(); } catch {}
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function createTask(input) {
  const title = safeString(input.title, 160);
  const description = safeString(input.description, 1200);
  const project = PROJECT_ENUM.includes(input.project) || input.project === "General" ? input.project : "General";
  const priority = ["LOW", "MEDIUM", "HIGH"].includes(input.priority) ? input.priority : "MEDIUM";
  if (title.length < 3) throw new Error("Task title must contain at least 3 characters.");

  const now = new Date().toISOString();
  const task = {
    taskId: randomUUID(),
    title,
    description,
    project,
    priority,
    status: "OPEN",
    createdAt: now,
    updatedAt: now
  };

  await ddb.send(new PutCommand({
    TableName: process.env.TASKS_TABLE,
    Item: task,
    ConditionExpression: "attribute_not_exists(taskId)"
  }));
  return task;
}

async function listOpenTasks() {
  const result = await ddb.send(new QueryCommand({
    TableName: process.env.TASKS_TABLE,
    IndexName: "status-createdAt-index",
    KeyConditionExpression: "#status = :open",
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: { ":open": "OPEN" },
    ScanIndexForward: false,
    Limit: 25
  }));
  return (result.Items || []).map(({ taskId, title, description, project, priority, status, createdAt }) => ({
    taskId, title, description, project, priority, status, createdAt
  }));
}

async function completeTask(taskId) {
  if (!/^[A-Za-z0-9-]{10,80}$/.test(taskId)) {
    throw new Error("Invalid task ID.");
  }
  const result = await ddb.send(new UpdateCommand({
    TableName: process.env.TASKS_TABLE,
    Key: { taskId },
    UpdateExpression: "SET #status = :done, updatedAt = :now",
    ConditionExpression: "attribute_exists(taskId)",
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: { ":done": "DONE", ":now": new Date().toISOString() },
    ReturnValues: "ALL_NEW"
  }));
  return result.Attributes;
}

async function saveNote(input) {
  const title = safeString(input.title, 100);
  const content = safeString(input.content, 10000);
  if (!title || !content) throw new Error("A note title and content are required.");

  const date = new Date().toISOString().slice(0, 10);
  const key = "notes/" + date + "/" + randomUUID() + "-" + noteSlug(title) + ".md";
  const body = "# " + title + "\n\n" + content + "\n";

  await s3.send(new PutObjectCommand({
    Bucket: process.env.KNOWLEDGE_BUCKET,
    Key: key,
    Body: body,
    ContentType: "text/markdown; charset=utf-8",
    ServerSideEncryption: "AES256"
  }));
  return { key, title, savedAt: new Date().toISOString() };
}

async function readNote(key) {
  if (!/^notes\/[A-Za-z0-9/_-]+\.md$/.test(key) || key.includes("..") || key.includes("//")) {
    throw new Error("Only valid keys under the notes/ prefix can be read.");
  }
  const result = await s3.send(new GetObjectCommand({
    Bucket: process.env.KNOWLEDGE_BUCKET,
    Key: key
  }));
  const content = await result.Body.transformToString();
  return { key, content: content.slice(0, 10000) };
}

async function queueNotification(input) {
  const subject = safeString(input.subject, 90);
  const message = safeString(input.message, 1500);
  if (subject.length < 3 || message.length < 5) {
    throw new Error("A valid subject and message are required.");
  }

  await sqs.send(new SendMessageCommand({
    QueueUrl: process.env.WORK_QUEUE_URL,
    MessageBody: JSON.stringify({
      type: "notification",
      subject,
      message,
      queuedAt: new Date().toISOString()
    })
  }));
  return {
    queued: true,
    note: "The worker will publish to SNS. An email is sent only if a subscription is configured and confirmed."
  };
}

async function executeTool(name, input) {
  switch (name) {
    case "check_project_status":
      return checkProjectStatus(input.project);
    case "create_task":
      return createTask(input);
    case "list_open_tasks":
      return listOpenTasks();
    case "complete_task":
      return completeTask(safeString(input.taskId, 80));
    case "save_note":
      return saveNote(input);
    case "read_note":
      return readNote(safeString(input.key, 220));
    case "queue_notification":
      return queueNotification(input);
    default:
      throw new Error("Tool is not available.");
  }
}

async function runAgent(message, sessionId) {
  const existing = await ddb.send(new GetCommand({
    TableName: process.env.SESSIONS_TABLE,
    Key: { sessionId }
  }));

  let messages = Array.isArray(existing.Item?.messages) ? existing.Item.messages : [];
  messages.push({ role: "user", content: [{ text: message }] });
  const toolCalls = [];
  let answer = "";

  for (let step = 0; step < MAX_STEPS; step += 1) {
    const response = await bedrock.send(new ConverseCommand({
      modelId: process.env.BEDROCK_MODEL_ID,
      system: [{ text: SYSTEM_PROMPT }],
      messages,
      toolConfig: { tools },
      inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.2 }
    }));

    const assistantMessage = response.output?.message;
    if (!assistantMessage) throw new Error("The AI model returned an empty response.");
    messages.push(assistantMessage);

    const toolUseBlocks = (assistantMessage.content || []).filter(block => block.toolUse);
    if (toolUseBlocks.length === 0) {
      answer = (assistantMessage.content || []).map(block => block.text || "").filter(Boolean).join("\n").trim();
      break;
    }

    const toolResults = [];
    for (const block of toolUseBlocks) {
      const call = block.toolUse;
      let result;
      let status = "success";
      try {
        result = await executeTool(call.name, call.input || {});
      } catch (error) {
        status = "error";
        result = { error: error?.message || "Tool execution failed." };
      }
      toolCalls.push({ name: call.name, status });
      toolResults.push({
        toolResult: {
          toolUseId: call.toolUseId,
          status,
          content: [{ text: JSON.stringify(result).slice(0, 12000) }]
        }
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  if (!answer) {
    answer = "I reached the agent's step limit. Review the task and tool results, then ask me to continue with the next step.";
  }

  while (messages.length > 18) {
    const nextUserTurn = messages.findIndex((item, index) =>
      index > 0 && item.role === "user" && (item.content || []).some(part => typeof part.text === "string")
    );
    if (nextUserTurn < 0) break;
    messages = messages.slice(nextUserTurn);
  }

  await ddb.send(new PutCommand({
    TableName: process.env.SESSIONS_TABLE,
    Item: {
      sessionId,
      messages,
      updatedAt: new Date().toISOString(),
      expiresAt: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
    }
  }));

  return { answer, sessionId, toolCalls };
}

export async function handler(event) {
  const method = event.httpMethod || event.requestContext?.http?.method || "GET";
  const path = event.path || event.rawPath || "/";

  if (method === "GET" && path.endsWith("/health")) {
    return jsonResponse(200, {
      ok: true,
      service: "stg-agentic-ops",
      modelConfigured: Boolean(process.env.BEDROCK_MODEL_ID),
      region
    });
  }

  if (method !== "POST" || !path.endsWith("/agent")) {
    return jsonResponse(404, { error: "Route not found." });
  }

  let body;
  try {
    body = parseBody(event);
  } catch {
    return jsonResponse(400, { error: "Request body must be valid JSON." });
  }

  const message = safeString(body.message, 5000);
  if (!message) return jsonResponse(400, { error: "Enter a message." });
  if (typeof body.message === "string" && body.message.length > 5000) {
    return jsonResponse(413, { error: "Message is too long. Limit: 5,000 characters." });
  }

  const requestedSessionId = safeString(body.sessionId, 80);
  const sessionId = /^[A-Za-z0-9_-]{1,80}$/.test(requestedSessionId)
    ? requestedSessionId
    : randomUUID();

  try {
    const result = await runAgent(message, sessionId);
    return jsonResponse(200, { ok: true, ...result });
  } catch (error) {
    console.error("Agent request failed", {
      name: error?.name || "Error",
      message: error?.message || "Unknown error"
    });
    return jsonResponse(502, {
      error: "The agent could not complete this request. Check AWS model access and CloudWatch logs."
    });
  }
}

export async function workerHandler(event) {
  for (const record of event.Records || []) {
    const payload = JSON.parse(record.body);
    if (payload.type !== "notification") {
      throw new Error("Unsupported queue message type.");
    }

    await sns.send(new PublishCommand({
      TopicArn: process.env.NOTIFICATIONS_TOPIC_ARN,
      Subject: safeString(payload.subject, 90),
      Message: safeString(payload.message, 1500)
    }));
  }

  return { batchItemFailures: [] };
}
