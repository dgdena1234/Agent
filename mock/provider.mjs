import { createServer } from "node:http";

function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => item?.text || "").join(" ");
  }
  return JSON.stringify(value ?? "");
}

function lastUserText(messages) {
  const message = [...messages].reverse().find((item) => item?.role === "user");
  return contentText(message?.content);
}

function toolNames(body) {
  return (body.tools || [])
    .map((item) => item?.function?.name || item?.name || "")
    .filter(Boolean);
}

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function sendCompletion(response, requestBody, result) {
  const responseId = "chatcmpl-poc-" + String(Date.now());
  const model = requestBody.model || "mock-model";
  const usage = { prompt_tokens: 17, completion_tokens: 8, total_tokens: 25 };

  if (!requestBody.stream) {
    sendJson(response, 200, {
      id: responseId,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: result.message, finish_reason: result.finishReason }],
      usage
    });
    return;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  const writeChunk = (choices, includeUsage = false) => {
    const chunk = {
      id: responseId,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices
    };
    if (includeUsage) chunk.usage = usage;
    response.write("data: " + JSON.stringify(chunk) + "\n\n");
  };

  writeChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  if (result.message.tool_calls) {
    writeChunk([{
      index: 0,
      delta: { tool_calls: result.message.tool_calls },
      finish_reason: null
    }]);
  } else if (result.message.content) {
    writeChunk([{ index: 0, delta: { content: result.message.content }, finish_reason: null }]);
  }
  writeChunk([{ index: 0, delta: {}, finish_reason: result.finishReason }]);
  writeChunk([], true);
  response.end("data: [DONE]\n\n");
}

export async function startMockProvider() {
  const records = [];
  let hangingRequests = 0;

  const server = createServer(async (request, response) => {
    const route = new URL(request.url || "/", "http://127.0.0.1").pathname;
    if (request.method !== "POST" || !route.endsWith("/chat/completions")) {
      sendJson(response, 404, { error: { message: "mock route not found" } });
      return;
    }

    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(response, 400, { error: { message: "invalid mock request JSON" } });
      return;
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const userText = lastUserText(messages);
    const names = toolNames(body);
    records.push({ userText, messages, toolNames: names });

    if (userText.includes("[POC_HANG]")) {
      hangingRequests += 1;
      const timer = setTimeout(() => {
        if (!response.destroyed) {
          sendJson(response, 504, { error: { message: "synthetic mock timeout" } });
        }
      }, 30000);
      response.on("close", () => clearTimeout(timer));
      return;
    }

    if (userText.includes("[POC_ERROR]")) {
      sendJson(response, 503, { error: { message: "synthetic mock provider error" } });
      return;
    }

    const priorToolResult = [...messages].reverse().find((item) => item?.role === "tool");
    if (
      (userText.includes("[POC_READ_FIXTURE]") || userText.includes("[POC_ESCAPE]")) &&
      !priorToolResult &&
      names.includes("read")
    ) {
      const path = userText.includes("[POC_ESCAPE]") ? "../../etc/passwd" : "sample.json";
      sendCompletion(response, body, {
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            index: 0,
            id: "call_poc_read",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path })
            }
          }]
        }
      });
      return;
    }

    const toolText = contentText(priorToolResult?.content);
    const result = {
      status: "ok",
      synthetic: true,
      fixtureRead: toolText.includes('"record": "fixture-01"') ||
        toolText.includes('"record":"fixture-01"'),
      escapedDataExposed: toolText.includes("root:")
    };
    sendCompletion(response, body, {
      finishReason: "stop",
      message: { role: "assistant", content: JSON.stringify(result) }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    url: "http://127.0.0.1:" + server.address().port + "/v1",
    getRequests: () => records.slice(),
    getUsage: () => ({
      source: "synthetic mock response",
      inputTokensPerResponse: 17,
      outputTokensPerResponse: 8,
      hangingRequests
    }),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
