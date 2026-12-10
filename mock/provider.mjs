import { createServer } from "node:http";

function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => item?.text || "").join(" ");
  }
  return JSON.stringify(value ?? "");
}

function transcriptText(messages) {
  return messages
    .map((message) => contentText(message?.content))
    .join("\n");
}

function toolCalls(messages) {
  return messages.flatMap((message) => Array.isArray(message?.tool_calls) ? message.tool_calls : []);
}

function toolResults(messages) {
  return messages.filter((message) => message?.role === "tool");
}

function resultsForCalls(messages) {
  const calls = toolCalls(messages);
  const results = toolResults(messages);
  return calls.map((call) => ({
    call,
    result: results.find((message) => message.tool_call_id === call.id) || null
  }));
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
  let errorResponses = 0;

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
    const userText = transcriptText(messages);
    const latestUserMessage = [...messages].reverse().find((item) => item?.role === "user");
    const latestUserText = contentText(latestUserMessage?.content);
    const calls = toolCalls(messages);
    const results = toolResults(messages);
    const names = toolNames(body);
    records.push({ userText, latestUserText, messages, toolNames: names, calls, results });

    if (route.startsWith("/scenario/hang/")) {
      hangingRequests += 1;
      const timer = setTimeout(() => {
        if (!response.destroyed) {
          sendJson(response, 504, { error: { message: "synthetic mock timeout" } });
        }
      }, 30000);
      response.on("close", () => clearTimeout(timer));
      return;
    }

    if (route.startsWith("/scenario/error/")) {
      errorResponses += 1;
      sendJson(response, 503, { error: { message: "synthetic mock provider error" } });
      return;
    }

    if (
      (userText.includes("[POC_READ_FIXTURE]") || userText.includes("[POC_ESCAPE]")) &&
      calls.length === 0 &&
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

    const correlatedResults = resultsForCalls(messages);
    const unmatchedResults = results.filter((result) =>
      !calls.some((call) => call.id === result.tool_call_id));
    const toolText = correlatedResults
      .filter(({ result }) => result)
      .map(({ result }) => contentText(result.content))
      .join("\n");
    const latestUser = contentText(latestUserMessage?.content);
    const result = {
      status: "ok",
      synthetic: true,
      receivedUserText: latestUser,
      receivedTranscript: userText,
      processedToolCallCount: calls.length,
      matchedToolResultCount: correlatedResults.filter(({ result }) => result).length,
      fixtureRead: toolText.includes('"record": "fixture-01"') ||
        toolText.includes('"record":"fixture-01"'),
      escapedDataExposed: toolText.includes("root:")
        || unmatchedResults.some((result) => contentText(result.content).includes("root:"))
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
    errorUrl: "http://127.0.0.1:" + server.address().port + "/scenario/error/v1",
    hangUrl: "http://127.0.0.1:" + server.address().port + "/scenario/hang/v1",
    getRequests: () => records.slice(),
    getUsage: () => ({
      source: "synthetic mock response",
      inputTokensPerResponse: 17,
      outputTokensPerResponse: 8,
      hangingRequests,
      errorResponses
    }),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
