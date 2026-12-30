// Local stand-in. Count words as synthetic output units, never bill real money.
import http from "node:http";
http
  .createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST")
      return res.writeHead(404).end();
    req.setEncoding("utf8");
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 100000) return res.writeHead(413).end();
    }
    try {
      const { model, messages, max_tokens } = JSON.parse(raw);
      const words = messages
        .at(-1)
        .content.trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, max_tokens);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: req.headers["x-request-id"],
          model,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: words.join(" ") },
              finish_reason: "stop",
            },
          ],
          usage: { completion_tokens: words.length },
        }),
      );
    } catch {
      res.writeHead(400).end();
    }
  })
  .listen(8081, "127.0.0.1", () => console.log("Echo provider on 8081"));
