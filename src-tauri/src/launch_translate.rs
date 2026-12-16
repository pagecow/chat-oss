// Pure wire-format translation for the `chatoss launch` local server
// (see launch.rs for the server itself and the full design story).
//
// The server exposes THREE API dialects on 127.0.0.1:
//   • POST /v1/chat/completions  — OpenAI Chat Completions (opencode)
//   • POST /v1/messages          — Anthropic Messages (claude)
//   • POST /v1/responses         — OpenAI Responses (codex 0.149+, which refuses
//     `wire_api = "chat"` and so speaks nothing else)
// while its BACKING model may speak either dialect:
//   • local Ollama (/v1/chat/completions — OpenAI wire)
//   • the ChatOSS cloud proxy (OpenAI wire at /api/chat, or — for anthropic/*
//     ids — an Anthropic-wire /v1/messages passthrough on the web app)
//   • a user's own API-key provider (Settings → API Keys; OpenAI wire, or
//     Anthropic-native when the base URL is api.anthropic.com)
//
// So the four combinations are:
//   OpenAI in  → OpenAI out  : byte passthrough (launch_http.rs)
//   Anthropic in → Anthropic out : byte passthrough (launch_http.rs)
//   Anthropic in → OpenAI out : anthropic_request_to_openai + the streaming
//       translators in this module (OpenaiToAnthropic)
//   OpenAI in  → Anthropic out: openai_request_to_anthropic + AnthropicToOpenai
//
// Everything here is PURE (serde_json in/out, no I/O), so it is fully unit
// tested — including the exact event sequences the real CLIs emit.

use std::collections::HashMap;

use serde_json::{json, Value};

// ─────────────────────────────────────────────────────────────────────────────
// Request translation: Anthropic Messages body → OpenAI Chat Completions body
// ─────────────────────────────────────────────────────────────────────────────

// Convert an Anthropic /v1/messages request body into an OpenAI
// /chat/completions body. `openai_model` is the id the upstream expects (the
// server resolves it before calling). Deliberately lossy in documented ways:
//   • non-data: image URLs become a text placeholder (Anthropic requires
//     base64 sources; fetching remote images is out of scope for a proxy)
//   • consecutive OpenAI "tool" messages are grouped into ONE user turn of
//     tool_result blocks (Anthropic requires tool_results to sit in a user
//     message following the assistant tool_use turn)
pub fn anthropic_request_to_openai(body: &Value, openai_model: &str) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    // Anthropic's `system` param → a leading OpenAI system message.
    if let Some(system) = body.get("system") {
        let text = match system {
            Value::String(s) => s.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n\n"),
            _ => String::new(),
        };
        if !text.is_empty() {
            messages.push(json!({ "role": "system", "content": text }));
        }
    }

    for message in body
        .get("messages")
        .and_then(Value::as_array)
        .map(|v| v.as_slice())
        .unwrap_or(&[])
    {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
        let content = message.get("content");
        // A tool_result block turns into its own OpenAI "tool" role message.
        let blocks: Vec<Value> = match content {
            Some(Value::String(s)) => vec![json!({ "type": "text", "text": s })],
            Some(Value::Array(a)) => a.clone(),
            _ => vec![],
        };
        if role == "user" {
            let mut text_parts: Vec<String> = Vec::new();
            for block in &blocks {
                let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
                match block_type {
                    "text" => {
                        if let Some(t) = block.get("text").and_then(Value::as_str) {
                            text_parts.push(t.to_string());
                        }
                    }
                    "image" => {
                        if let Some(source) = block.get("source") {
                            if source.get("type").and_then(Value::as_str) == Some("base64") {
                                // Flush the text collected so far as its own
                                // turn, then emit the image as a separate
                                // multimodal user message (OpenAI parts).
                                if !text_parts.is_empty() {
                                    messages.push(json!({ "role": "user", "content": text_parts.join("") }));
                                    text_parts = Vec::new();
                                }
                                let media_type = source.get("media_type").and_then(Value::as_str).unwrap_or("");
                                let data = source.get("data").and_then(Value::as_str).unwrap_or("");
                                messages.push(json!({
                                    "role": "user",
                                    "content": [{
                                        "type": "image_url",
                                        "image_url": { "url": format!("data:{};base64,{}", media_type, data) }
                                    }],
                                }));
                            }
                        }
                    }
                    "tool_result" => {
                        let tool_use_id = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                        let content_text = match block.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Array(parts)) => parts
                                .iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n"),
                            Some(Value::Null) | None => String::new(),
                            Some(other) => other.to_string(),
                        };
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": tool_use_id,
                            "content": content_text,
                        }));
                    }
                    _ => {}
                }
            }
            if !text_parts.is_empty() {
                messages.push(json!({ "role": "user", "content": text_parts.join("") }));
            }
        } else if role == "assistant" {
            let mut text_parts: Vec<String> = Vec::new();
            let mut tool_calls: Vec<Value> = Vec::new();
            for block in &blocks {
                let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
                match block_type {
                    "text" => {
                        if let Some(t) = block.get("text").and_then(Value::as_str) {
                            text_parts.push(t.to_string());
                        }
                    }
                    "tool_use" => {
                        let id = block.get("id").and_then(Value::as_str).unwrap_or("");
                        let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                        tool_calls.push(json!({
                            "type": "function",
                            "id": id,
                            "function": { "name": name, "arguments": input.to_string() },
                        }));
                    }
                    "thinking" | "redacted_thinking" => {
                        // Reasoning blocks are not forwarded on the OpenAI wire
                        // (models that need them re-derive their own reasoning).
                    }
                    _ => {}
                }
            }
            if text_parts.is_empty() && tool_calls.is_empty() {
                continue;
            }
            let mut m = json!({ "role": "assistant" });
            if !text_parts.is_empty() {
                m["content"] = Value::String(text_parts.join(""));
            } else {
                m["content"] = Value::Null;
            }
            if !tool_calls.is_empty() {
                m["tool_calls"] = Value::Array(tool_calls);
            }
            messages.push(m);
        } else {
            // Unknown role — pass through as-is with stringified content.
            messages.push(json!({ "role": role, "content": content.cloned().unwrap_or(Value::Null) }));
        }
    }

    let mut out = json!({ "model": openai_model, "messages": messages, "stream": true });
    if let Some(max) = body.get("max_tokens").and_then(Value::as_u64) {
        out["max_tokens"] = json!(max);
    }
    if let Some(temp) = body.get("temperature") {
        if !temp.is_null() {
            out["temperature"] = temp.clone();
        }
    }
    if let Some(top_p) = body.get("top_p") {
        if !top_p.is_null() {
            out["top_p"] = top_p.clone();
        }
    }
    // tools: Anthropic {name, description?, input_schema} → OpenAI function tools.
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        let converted: Vec<Value> = tools
            .iter()
            .filter(|t| t.get("name").and_then(Value::as_str).is_some())
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.get("name"),
                        "description": t.get("description").and_then(Value::as_str).unwrap_or(""),
                        "parameters": t.get("input_schema").cloned().unwrap_or_else(|| json!({"type": "object"})),
                    },
                })
            })
            .collect();
        if !converted.is_empty() {
            out["tools"] = Value::Array(converted);
        }
    }
    // tool_choice: auto/any/tool/none → auto/required/{type: function}/none.
    if let Some(choice) = body.get("tool_choice") {
        match choice.get("type").and_then(Value::as_str) {
            Some("auto") => out["tool_choice"] = json!("auto"),
            Some("any") => out["tool_choice"] = json!("required"),
            Some("none") => out["tool_choice"] = json!("none"),
            Some("tool") => {
                if let Some(name) = choice.get("name").and_then(Value::as_str) {
                    out["tool_choice"] = json!({ "type": "function", "function": { "name": name } });
                }
            }
            _ => {}
        }
    }
    // Ask upstream for usage totals (mirrors streamChat's include_usage).
    out["stream_options"] = json!({ "include_usage": true });
    out
}

// ─────────────────────────────────────────────────────────────────────────────
// Request translation: OpenAI Chat Completions body → Anthropic Messages body
// ─────────────────────────────────────────────────────────────────────────────

// Convert an OpenAI /chat/completions request body into an Anthropic
// /v1/messages body. `anthropic_model` is the id the upstream expects.
// `stream` is forced true so there is ONE upstream code path; non-streaming
// client requests are satisfied by aggregating the translated stream (see
// OpenaiToAnthropic::message below).
pub fn openai_request_to_anthropic(body: &Value, anthropic_model: &str) -> Value {
    let mut system_parts: Vec<String> = Vec::new();
    // Anthropic messages must start with a user turn and tool_results must be
    // user blocks; we accumulate pending tool messages and flush them as one
    // user turn before the next real message.
    let mut messages: Vec<Value> = Vec::new();
    let mut pending_tool_results: Vec<Value> = Vec::new();

    let flush_tools = |messages: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if pending.is_empty() {
            return;
        }
        messages.push(json!({ "role": "user", "content": pending.clone() }));
        pending.clear();
    };

    for message in body.get("messages").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]) {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
        match role {
            "system" | "developer" => {
                if let Some(s) = message.get("content").and_then(Value::as_str) {
                    system_parts.push(s.to_string());
                }
            }
            "tool" => {
                let tool_call_id = message.get("tool_call_id").and_then(Value::as_str).unwrap_or("");
                let content = match message.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    None | Some(Value::Null) => String::new(),
                    Some(other) => other.to_string(),
                };
                pending_tool_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": tool_call_id,
                    "content": content,
                }));
            }
            "assistant" => {
                flush_tools(&mut messages, &mut pending_tool_results);
                let mut blocks: Vec<Value> = Vec::new();
                if let Some(text) = message.get("content").and_then(Value::as_str) {
                    if !text.is_empty() {
                        blocks.push(json!({ "type": "text", "text": text }));
                    }
                }
                if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let function = call.get("function");
                        let name = function.and_then(|f| f.get("name")).and_then(Value::as_str).unwrap_or("");
                        let args_raw = function.and_then(|f| f.get("arguments")).and_then(Value::as_str).unwrap_or("{}");
                        let input: Value = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": call.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": name,
                            "input": input,
                        }));
                    }
                }
                if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": "" }));
                }
                messages.push(json!({ "role": "assistant", "content": blocks }));
            }
            _ => {
                // user
                flush_tools(&mut messages, &mut pending_tool_results);
                let mut blocks: Vec<Value> = Vec::new();
                match message.get("content") {
                    Some(Value::String(s)) => {
                        if !s.is_empty() {
                            blocks.push(json!({ "type": "text", "text": s }));
                        }
                    }
                    Some(Value::Array(parts)) => {
                        for part in parts {
                            match part.get("type").and_then(Value::as_str).unwrap_or("") {
                                "text" => {
                                    if let Some(t) = part.get("text").and_then(Value::as_str) {
                                        blocks.push(json!({ "type": "text", "text": t }));
                                    }
                                }
                                "image_url" => {
                                    let url = part
                                        .get("image_url")
                                        .and_then(|u| u.get("url"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    if let Some(rest) = url.strip_prefix("data:") {
                                        if let Some((meta, data)) = rest.split_once(",") {
                                            let media_type = meta.split(';').next().unwrap_or("");
                                            blocks.push(json!({
                                                "type": "image",
                                                "source": { "type": "base64", "media_type": media_type, "data": data },
                                            }));
                                        }
                                    } else if !url.is_empty() {
                                        // Anthropic needs base64; a remote URL
                                        // becomes an honest placeholder.
                                        blocks.push(json!({
                                            "type": "text",
                                            "text": format!("[image: {}]", url),
                                        }));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
                if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": "" }));
                }
                messages.push(json!({ "role": "user", "content": blocks }));
            }
        }
    }
    flush_tools(&mut messages, &mut pending_tool_results);

    // Anthropic requires the first message to be from the user; drop leading
    // assistant turns (shouldn't happen in practice — CLIs send system+user).
    while messages
        .first()
        .and_then(|m| m.get("role"))
        .and_then(Value::as_str)
        == Some("assistant")
    {
        messages.remove(0);
    }

    let mut out = json!({
        "model": anthropic_model,
        "max_tokens": body.get("max_tokens").and_then(Value::as_u64).unwrap_or(8192),
        "messages": if messages.is_empty() {
            Value::Array(vec![json!({ "role": "user", "content": [{ "type": "text", "text": "" }] })])
        } else {
            Value::Array(messages)
        },
        "stream": true,
    });
    if !system_parts.is_empty() {
        out["system"] = Value::String(system_parts.join("\n\n"));
    }
    if let Some(temp) = body.get("temperature") {
        if temp.is_number() {
            out["temperature"] = temp.clone();
        }
    }
    if let Some(top_p) = body.get("top_p") {
        if top_p.is_number() {
            out["top_p"] = top_p.clone();
        }
    }
    // tools: OpenAI {type: function, function: {name, description, parameters}}
    // → Anthropic {name, description, input_schema}.
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let function = t.get("function")?;
                let name = function.get("name")?.as_str()?;
                Some(json!({
                    "name": name,
                    "description": function.get("description").and_then(Value::as_str).unwrap_or(""),
                    "input_schema": function.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object"})),
                }))
            })
            .collect();
        if !converted.is_empty() {
            out["tools"] = Value::Array(converted);
        }
    }
    // tool_choice: auto/required/none/function-object → auto/any/none/tool.
    match body.get("tool_choice") {
        Some(Value::String(s)) => match s.as_str() {
            "auto" => out["tool_choice"] = json!({ "type": "auto" }),
            "required" => out["tool_choice"] = json!({ "type": "any" }),
            "none" => out["tool_choice"] = json!({ "type": "none" }),
            _ => {}
        },
        Some(Value::Object(map)) => {
            if map.get("type").and_then(Value::as_str) == Some("function") {
                let name = map
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                out["tool_choice"] = json!({ "type": "tool", "name": name });
            }
        }
        _ => {}
    }
    out
}

// ─────────────────────────────────────────────────────────────────────────────
// Stream translation: Anthropic SSE → OpenAI SSE (chat.completion.chunk)
// ─────────────────────────────────────────────────────────────────────────────

/// Feeds Anthropic stream events and emits OpenAI Chat Completions SSE event
/// strings (each returned entry is a complete `data: {...}\n\n` frame, with the
/// final `[DONE]` sentinel emitted by `finish`).
pub struct AnthropicToOpenai {
    model: String,
    id: String,
    role_sent: bool,
    // Anthropic content_block index → OpenAI tool_calls index (0-based).
    tool_index_by_block: HashMap<u64, u64>,
    next_tool_index: u64,
    stop_reason: Option<String>,
    finish_reason: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    // Aggregation for non-streaming client requests.
    content_parts: Vec<String>,
    thinking_parts: Vec<String>,
    tool_uses: Vec<(String, String, String)>, // (id, name, arguments-fragments)
}

impl AnthropicToOpenai {
    pub fn new(model: &str) -> Self {
        AnthropicToOpenai {
            model: model.to_string(),
            id: format!("chatcmpl-chatoss-{}", chrono::Utc::now().timestamp_millis() as u64),
            role_sent: false,
            tool_index_by_block: HashMap::new(),
            next_tool_index: 0,
            stop_reason: None,
            finish_reason: None,
            input_tokens: 0,
            output_tokens: 0,
            content_parts: Vec::new(),
            thinking_parts: Vec::new(),
            tool_uses: Vec::new(),
        }
    }

    fn chunk(&self, delta: Value) -> String {
        let payload = json!({
            "id": self.id,
            "object": "chat.completion.chunk",
            "created": chrono::Utc::now().timestamp(),
            "model": self.model,
            "choices": [{ "index": 0, "delta": delta, "finish_reason": Value::Null }],
        });
        format!("data: {}\n\n", payload)
    }

    /// Consume one Anthropic SSE event (`data:` JSON payload). Returns the
    /// OpenAI SSE frames to emit.
    pub fn feed(&mut self, event: &Value) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if !self.role_sent {
            // Mirror OpenAI's first chunk (role echo) before anything else.
            self.role_sent = true;
            out.push(self.chunk(json!({ "role": "assistant", "content": "" })));
        }
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
        match event_type {
            "message_start" => {
                if let Some(usage) = event.pointer("/message/usage/input_tokens").and_then(Value::as_u64) {
                    self.input_tokens = usage;
                }
                if let Some(id) = event.pointer("/message/id").and_then(Value::as_str) {
                    self.id = id.to_string();
                }
            }
            "content_block_start" => {
                let block = event.get("content_block").cloned().unwrap_or(Value::Null);
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    let tool_id = block.get("id").and_then(Value::as_str).unwrap_or("");
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                    let tool_index = self.next_tool_index;
                    self.next_tool_index += 1;
                    self.tool_index_by_block.insert(index, tool_index);
                    self.tool_uses.push((tool_id.to_string(), name.to_string(), String::new()));
                    out.push(self.chunk(json!({
                        "tool_calls": [{
                            "index": tool_index,
                            "id": tool_id,
                            "type": "function",
                            "function": { "name": name, "arguments": "" },
                        }],
                    })));
                }
            }
            "content_block_delta" => {
                let delta = event.get("delta").cloned().unwrap_or(Value::Null);
                match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                    "text_delta" => {
                        let text = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        self.content_parts.push(text.to_string());
                        out.push(self.chunk(json!({ "content": text })));
                    }
                    "thinking_delta" => {
                        let thinking = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        self.thinking_parts.push(thinking.to_string());
                        out.push(self.chunk(json!({ "reasoning_content": thinking })));
                    }
                    "input_json_delta" => {
                        let partial = delta.get("partial_json").and_then(Value::as_str).unwrap_or("");
                        if let Some(tool_index) = self.tool_index_by_block.get(&index).copied() {
                            if let Some(entry) = self.tool_uses.get_mut(tool_index as usize) {
                                entry.2.push_str(partial);
                            }
                            out.push(self.chunk(json!({
                                "tool_calls": [{
                                    "index": tool_index,
                                    "function": { "arguments": partial },
                                }],
                            })));
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                if let Some(stop) = event.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(stop.to_string());
                }
                if let Some(usage) = event.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                    self.output_tokens = usage;
                }
            }
            _ => {}
        }
        out
    }

    /// The stream ended (message_stop or connection close). Emits the final
    /// OpenAI chunk with finish_reason + usage, then the [DONE] sentinel.
    pub fn finish(&mut self) -> Vec<String> {
        let reason = match self.stop_reason.as_deref() {
            Some("end_turn") => "stop",
            Some("stop_sequence") => "stop",
            Some("tool_use") => "tool_calls",
            Some("max_tokens") => "length",
            _ => "stop",
        }
        .to_string();
        self.finish_reason = Some(reason.clone());
        let mut payload = json!({
            "id": self.id,
            "object": "chat.completion.chunk",
            "created": chrono::Utc::now().timestamp(),
            "model": self.model,
            "choices": [{ "index": 0, "delta": {}, "finish_reason": reason }],
        });
        if self.output_tokens > 0 || self.input_tokens > 0 {
            payload["usage"] = json!({
                "prompt_tokens": self.input_tokens,
                "completion_tokens": self.output_tokens,
                "total_tokens": self.input_tokens + self.output_tokens,
            });
        }
        vec![format!("data: {}\n\n", payload), "data: [DONE]\n\n".to_string()]
    }

    /// Aggregated OpenAI chat.completion (for non-streaming client requests).
    pub fn completion(&self) -> Value {
        let text = self.content_parts.join("");
        let mut tool_calls: Vec<Value> = Vec::new();
        for (i, (id, name, args)) in self.tool_uses.iter().enumerate() {
            tool_calls.push(json!({
                "index": i,
                "id": id,
                "type": "function",
                "function": { "name": name, "arguments": args },
            }));
        }
        let mut message = json!({ "role": "assistant", "content": text });
        if !self.thinking_parts.is_empty() {
            message["reasoning_content"] = Value::String(self.thinking_parts.join(""));
        }
        if !tool_calls.is_empty() {
            message["tool_calls"] = Value::Array(tool_calls);
        }
        let mut out = json!({
            "id": self.id,
            "object": "chat.completion",
            "created": chrono::Utc::now().timestamp(),
            "model": self.model,
            "choices": [{
                "index": 0,
                "message": message,
                "finish_reason": self.finish_reason.clone().unwrap_or_else(|| "stop".to_string()),
                "logprobs": Value::Null,
            }],
            "usage": {
                "prompt_tokens": self.input_tokens,
                "completion_tokens": self.output_tokens,
                "total_tokens": self.input_tokens + self.output_tokens,
            },
        });
        if self.output_tokens == 0 && self.input_tokens == 0 {
            out["usage"] = json!({ "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 });
        }
        out
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Stream translation: OpenAI SSE → Anthropic SSE (message/content_block events)
// ─────────────────────────────────────────────────────────────────────────────

/// Feeds OpenAI Chat Completions chunks and emits Anthropic Messages SSE event
/// strings (each entry a complete `event: …\ndata: …\n\n` frame). `finish`
/// closes open blocks and emits message_delta + message_stop.
pub struct OpenaiToAnthropic {
    model: String,
    id: String,
    started: bool,
    text_block: Option<u64>,
    thinking_block: Option<u64>,
    next_block: u64,
    // OpenAI tool_calls index → (Anthropic block index, id, name).
    tool_blocks: HashMap<u64, (u64, String, String)>,
    stop_reason: Option<String>,
    anthropic_stop: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    // Some() only once upstream actually reports it — see `feed`. Never
    // defaulted to Some(0): a client reads a present cache field as "caching is
    // off," which is a different claim than "this upstream never said."
    cached_input_tokens: Option<u64>,
    // Aggregation for non-streaming client requests.
    text_parts: Vec<String>,
    thinking_parts: Vec<String>,
    tool_uses: Vec<(String, String, String)>,
}

impl OpenaiToAnthropic {
    pub fn new(model: &str) -> Self {
        OpenaiToAnthropic {
            model: model.to_string(),
            id: format!("msg_chatoss_{}", chrono::Utc::now().timestamp_millis() as u64),
            started: false,
            text_block: None,
            thinking_block: None,
            next_block: 0,
            tool_blocks: HashMap::new(),
            stop_reason: None,
            anthropic_stop: None,
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: None,
            text_parts: Vec::new(),
            thinking_parts: Vec::new(),
            tool_uses: Vec::new(),
        }
    }

    fn event(&self, event: &str, payload: &Value) -> String {
        format!("event: {}\ndata: {}\n\n", event, payload)
    }

    /// The `usage` object for `message_delta` and the aggregated `message()`.
    ///
    /// 🔴 WHY THIS EXISTS. `ensure_started`'s `message_start` always carries a
    /// hardcoded `{input_tokens: 0, output_tokens: 0}` — the translator has not
    /// seen any usage yet when it fires, and an OpenAI-wire upstream only
    /// reports usage on the FINAL streamed chunk (and only when the request
    /// asked for it — see `apply_include_usage` in launch.rs). Without
    /// `input_tokens` here too, every Claude Code `assistant.usage` for the
    /// whole session read 0 forever (a 2026-08 postmortem: no CLI could see its
    /// own context growing, so none of them ever compacted). `cache_read_input_tokens`
    /// is included ONLY when `feed` actually saw
    /// `usage.prompt_tokens_details.cached_tokens` from upstream — never
    /// defaulted to 0, which a client reads as "prompt caching is off" rather
    /// than "this upstream never said."
    ///
    /// 🔴 THE TWO WIRES COUNT CACHED TOKENS DIFFERENTLY. OpenAI's `prompt_tokens`
    /// INCLUDES `prompt_tokens_details.cached_tokens`; Anthropic's `input_tokens`
    /// EXCLUDES cache reads, which ride separately in `cache_read_input_tokens`,
    /// and Claude Code sizes its context as the SUM (verified in 2.1.272:
    /// `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`).
    /// Passing prompt_tokens through as input_tokens counted every cached token
    /// twice — a 5,000-token prompt with 4,096 cached read as 9,096 — so Claude
    /// Code believed its context was fuller than it was and compacted early.
    fn usage(&self, output_tokens: u64) -> Value {
        let input_tokens = match self.cached_input_tokens {
            Some(cached) => self.input_tokens.saturating_sub(cached),
            None => self.input_tokens,
        };
        let mut usage = json!({ "input_tokens": input_tokens, "output_tokens": output_tokens });
        if let Some(cached) = self.cached_input_tokens {
            usage["cache_read_input_tokens"] = json!(cached);
        }
        usage
    }

    fn ensure_started(&mut self, out: &mut Vec<String>) {
        if self.started {
            return;
        }
        self.started = true;
        let message = json!({
            "id": self.id,
            "type": "message",
            "role": "assistant",
            "model": self.model,
            "content": [],
            "stop_reason": Value::Null,
            "stop_sequence": Value::Null,
            "usage": { "input_tokens": 0, "output_tokens": 0 },
        });
        out.push(self.event("message_start", &json!({ "type": "message_start", "message": message })));
    }

    fn ensure_text_block(&mut self, out: &mut Vec<String>) {
        self.ensure_started(out);
        if self.text_block.is_none() {
            let index = self.next_block;
            self.next_block += 1;
            self.text_block = Some(index);
            out.push(self.event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": index,
                    "content_block": { "type": "text", "text": "" },
                }),
            ));
        }
    }

    fn ensure_thinking_block(&mut self, out: &mut Vec<String>) {
        self.ensure_started(out);
        if self.thinking_block.is_none() {
            let index = self.next_block;
            self.next_block += 1;
            self.thinking_block = Some(index);
            out.push(self.event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": index,
                    "content_block": { "type": "thinking", "thinking": "" },
                }),
            ));
        }
    }

    /// Consume one OpenAI SSE chunk (the `data:` JSON). Returns Anthropic SSE
    /// event frames to emit.
    pub fn feed(&mut self, chunk: &Value) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Some(usage) = chunk.pointer("/usage/prompt_tokens").and_then(Value::as_u64) {
            self.input_tokens = usage;
        }
        if let Some(usage) = chunk.pointer("/usage/completion_tokens").and_then(Value::as_u64) {
            self.output_tokens = usage;
        }
        // OpenAI-compatible upstreams that support prompt caching report the
        // cache HIT count here (never invented — see the field's doc comment).
        if let Some(cached) = chunk.pointer("/usage/prompt_tokens_details/cached_tokens").and_then(Value::as_u64) {
            self.cached_input_tokens = Some(cached);
        }
        for choice in chunk.get("choices").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]) {
            let delta = choice.get("delta").cloned().unwrap_or(Value::Null);
            // Text content.
            if let Some(text) = delta.get("content").and_then(Value::as_str) {
                if !text.is_empty() {
                    self.ensure_text_block(&mut out);
                    self.text_parts.push(text.to_string());
                    let index = self.text_block.unwrap_or(0);
                    out.push(self.event(
                        "content_block_delta",
                        &json!({
                            "type": "content_block_delta",
                            "index": index,
                            "delta": { "type": "text_delta", "text": text },
                        }),
                    ));
                }
            }
            // Reasoning content (Ollama/cloud "reasoning_content" convention).
            if let Some(thinking) = delta
                .get("reasoning_content")
                .and_then(Value::as_str)
                .or_else(|| delta.get("reasoning").and_then(Value::as_str))
            {
                if !thinking.is_empty() {
                    self.ensure_thinking_block(&mut out);
                    self.thinking_parts.push(thinking.to_string());
                    let index = self.thinking_block.unwrap_or(0);
                    out.push(self.event(
                        "content_block_delta",
                        &json!({
                            "type": "content_block_delta",
                            "index": index,
                            "delta": { "type": "thinking_delta", "thinking": thinking },
                        }),
                    ));
                }
            }
            // Tool calls.
            for call in delta.get("tool_calls").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]) {
                let call_index = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                // Update (or seed) the tool's identity first, then END the map
                // borrow so the &mut-self helpers below are legal.
                let (block_index, tool_id, tool_name, args_fragment) = {
                    let fresh_block = !self.tool_blocks.contains_key(&call_index);
                    let entry = self.tool_blocks.entry(call_index).or_insert_with(|| {
                        (self.next_block, String::new(), String::new())
                    });
                    if fresh_block {
                        self.next_block += 1;
                    }
                    if let Some(id) = call.get("id").and_then(Value::as_str) {
                        if !id.is_empty() {
                            entry.1 = id.to_string();
                        }
                    }
                    if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                        if !name.is_empty() {
                            entry.2 = name.to_string();
                        }
                    }
                    let args = call.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("");
                    (entry.0, entry.1.clone(), entry.2.clone(), args.to_string())
                };
                if !tool_id.is_empty() && !tool_name.is_empty() {
                    // First sight of this tool: open its content block. We may
                    // not have the args yet; the block still needs to exist
                    // before any input_json_delta arrives.
                    let already_open = self.tool_uses.iter().any(|(bid, _, _)| *bid == tool_id);
                    if !already_open {
                        self.ensure_started(&mut out);
                        out.push(self.event(
                            "content_block_start",
                            &json!({
                                "type": "content_block_start",
                                "index": block_index,
                                "content_block": { "type": "tool_use", "id": tool_id, "name": tool_name, "input": {} },
                            }),
                        ));
                        self.tool_uses.push((tool_id.clone(), tool_name.clone(), String::new()));
                    }
                }
                if !args_fragment.is_empty() {
                    if let Some(acc) = self
                        .tool_uses
                        .iter_mut()
                        .find(|(bid, _, _)| *bid == tool_id)
                        .map(|(_, _, acc)| acc)
                    {
                        acc.push_str(&args_fragment);
                    }
                    if !tool_id.is_empty() {
                        out.push(self.event(
                            "content_block_delta",
                            &json!({
                                "type": "content_block_delta",
                                "index": block_index,
                                "delta": { "type": "input_json_delta", "partial_json": args_fragment },
                            }),
                        ));
                    }
                }
            }
            // finish_reason.
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                self.stop_reason = Some(reason.to_string());
            }
        }
        out
    }

    /// The upstream stream ended ([DONE] or connection close). Closes open
    /// content blocks and emits message_delta + message_stop.
    pub fn finish(&mut self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        self.ensure_started(&mut out);
        // Close every open block in index order.
        let mut open: Vec<u64> = Vec::new();
        if let Some(i) = self.thinking_block {
            open.push(i);
        }
        if let Some(i) = self.text_block {
            open.push(i);
        }
        let mut tool_indices: Vec<u64> = self.tool_blocks.values().map(|(i, _, _)| *i).collect();
        tool_indices.sort_unstable();
        open.extend(tool_indices);
        open.sort_unstable();
        open.dedup();
        for index in open {
            out.push(self.event(
                "content_block_stop",
                &json!({ "type": "content_block_stop", "index": index }),
            ));
        }
        let anthropic_stop = match self.stop_reason.as_deref() {
            Some("stop") => "end_turn",
            Some("length") => "max_tokens",
            Some("tool_calls") | Some("function_call") => "tool_use",
            Some("content_filter") => "refusal",
            _ => "end_turn",
        }
        .to_string();
        self.anthropic_stop = Some(anthropic_stop.clone());
        // Anthropic clients read final token usage from message_delta — see
        // `usage` for why input_tokens (and cache_read_input_tokens, when
        // known) ride along here too, not just output_tokens.
        let output_tokens = if self.output_tokens > 0 {
            self.output_tokens
        } else {
            (self.text_parts.iter().map(|p| p.len() as u64).sum::<u64>() / 4).max(1)
        };
        out.push(self.event(
            "message_delta",
            &json!({
                "type": "message_delta",
                "delta": { "stop_reason": anthropic_stop, "stop_sequence": Value::Null },
                "usage": self.usage(output_tokens),
            }),
        ));
        out.push(self.event("message_stop", &json!({ "type": "message_stop" })));
        out
    }

    /// Aggregated Anthropic message (for non-streaming client requests).
    pub fn message(&self) -> Value {
        let mut content: Vec<Value> = Vec::new();
        if !self.thinking_parts.is_empty() {
            content.push(json!({ "type": "thinking", "thinking": self.thinking_parts.join("") }));
        }
        if !self.text_parts.is_empty() {
            content.push(json!({ "type": "text", "text": self.text_parts.join("") }));
        }
        for (id, name, args) in &self.tool_uses {
            let input: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
            content.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
        }
        let output_tokens = if self.output_tokens > 0 {
            self.output_tokens
        } else {
            (self.text_parts.iter().map(|p| p.len() as u64).sum::<u64>() / 4).max(1)
        };
        json!({
            "id": self.id,
            "type": "message",
            "role": "assistant",
            "model": self.model,
            "content": content,
            "stop_reason": self.anthropic_stop.clone().unwrap_or_else(|| "end_turn".to_string()),
            "stop_sequence": Value::Null,
            "usage": self.usage(output_tokens),
        })
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// The OpenAI RESPONSES dialect (POST /v1/responses)
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 WHY THIS EXISTS. Codex 0.149+ speaks ONLY the Responses API — it rejects
// `wire_api = "chat"` outright and exits telling you to set "responses". So
// without this, a Codex terminal agent boots, accepts its task, and then dies on
// its first model call with `unexpected status 404 Not Found: Unknown path
// /v1/responses`. Every other CLI here speaks chat-completions, so this is the
// third dialect the local server has to translate rather than a fourth backend.
//
// The shape is the same as the Anthropic pair above: translate the REQUEST down
// to chat-completions (the one dialect every backing model already understands),
// then translate the streamed chat-completions chunks back UP into Responses SSE
// events. Nothing new is asked of the upstreams.
//
// The Responses request differs from chat-completions in ways that all matter:
//   • the system prompt is `instructions`, not a message
//   • `input` is a flat list of ITEMS, not messages: a message item carries
//     typed content parts (`input_text` / `output_text`), and tool traffic is
//     two sibling items (`function_call`, `function_call_output`) rather than an
//     assistant message with `tool_calls` plus a `tool` message
//   • a tool is FLAT (`{type:"function", name, parameters}`), not nested under a
//     `function` key
//   • the token cap is `max_output_tokens`

/// Convert a Responses request body into an OpenAI Chat Completions body.
/// `openai_model` is the id the upstream expects (the server resolves it first).
pub fn responses_request_to_openai(body: &Value, openai_model: &str) -> Value {
    let mut messages: Vec<Value> = Vec::new();

    // `instructions` is the Responses spelling of a system prompt.
    if let Some(instructions) = body.get("instructions").and_then(Value::as_str) {
        if !instructions.trim().is_empty() {
            messages.push(json!({ "role": "system", "content": instructions }));
        }
    }

    match body.get("input") {
        // The shorthand: `input` may be a bare string meaning one user turn.
        Some(Value::String(text)) => {
            messages.push(json!({ "role": "user", "content": text }));
        }
        Some(Value::Array(items)) => {
            for item in items {
                push_input_item(item, &mut messages);
            }
        }
        _ => {}
    }

    let mut out = json!({ "model": openai_model, "messages": messages });

    // 🔴 A Responses tool is FLAT; a chat-completions tool nests everything under
    // `function`. Tool types this server cannot express (Codex's `local_shell`,
    // `web_search`, custom grammars) are DROPPED rather than passed through
    // malformed — an upstream that 400s the whole request because of one tool it
    // does not know would take the entire session down, whereas a dropped tool
    // just means the model does not call it.
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        let mapped: Vec<Value> = tools
            .iter()
            .filter_map(|tool| {
                if tool.get("type").and_then(Value::as_str) != Some("function") {
                    return None;
                }
                let name = tool.get("name").and_then(Value::as_str)?;
                let mut function = json!({ "name": name });
                if let Some(description) = tool.get("description") {
                    function["description"] = description.clone();
                }
                // `parameters` must always be present and be an object — some
                // providers reject a function with a null schema.
                function["parameters"] = tool
                    .get("parameters")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                Some(json!({ "type": "function", "function": function }))
            })
            .collect();
        if !mapped.is_empty() {
            out["tools"] = Value::Array(mapped);
        }
    }

    if let Some(choice) = body.get("tool_choice") {
        out["tool_choice"] = match choice {
            Value::String(s) => Value::String(s.clone()),
            Value::Object(map) => match map.get("name").and_then(Value::as_str) {
                // Responses names the forced function inline; chat nests it.
                Some(name) => json!({ "type": "function", "function": { "name": name } }),
                None => Value::String("auto".to_string()),
            },
            _ => Value::String("auto".to_string()),
        };
    }

    for (from, to) in [("max_output_tokens", "max_tokens"), ("temperature", "temperature"), ("top_p", "top_p")] {
        if let Some(value) = body.get(from) {
            if !value.is_null() {
                out[to] = value.clone();
            }
        }
    }
    if let Some(parallel) = body.get("parallel_tool_calls") {
        if parallel.is_boolean() {
            out["parallel_tool_calls"] = parallel.clone();
        }
    }
    out["stream"] = Value::Bool(body.get("stream").and_then(Value::as_bool).unwrap_or(false));
    out
}

/// Flatten one Responses `input` item onto the chat-completions message list.
fn push_input_item(item: &Value, messages: &mut Vec<Value>) {
    let kind = item.get("type").and_then(Value::as_str).unwrap_or("message");
    match kind {
        // An assistant tool call. `call_id` is the id the matching output refers
        // to; chat-completions calls it `tool_calls[].id`.
        "function_call" => {
            let call_id = item
                .get("call_id")
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("call_0");
            let call = json!({
                "id": call_id,
                "type": "function",
                "function": {
                    "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                    "arguments": item.get("arguments").and_then(Value::as_str).unwrap_or("{}"),
                },
            });
            // 🔴 ONE assistant turn, however many items it arrived as. Responses
            // lists parallel calls as sibling items, and the text the model wrote
            // before a call as a message item in front of it; chat-completions
            // carries all of that in a SINGLE assistant message. One message per
            // call produced [assistant{A}, assistant{B}, tool A, tool B], which a
            // strict upstream rejects (an assistant message with tool_calls must
            // be followed by its tool results) — and since Codex replays the same
            // history every turn, that 400 repeated on every request after it.
            // A previous message that is still an assistant turn is by definition
            // unanswered (a tool result would have been pushed after it), so the
            // call joins it and keeps its text.
            if let Some(last) = messages.last_mut() {
                if last.get("role").and_then(Value::as_str) == Some("assistant") {
                    match last.get_mut("tool_calls").and_then(Value::as_array_mut) {
                        Some(calls) => calls.push(call),
                        None => last["tool_calls"] = json!([call]),
                    }
                    return;
                }
            }
            messages.push(json!({ "role": "assistant", "content": Value::Null, "tool_calls": [call] }));
        }
        // The tool's result, which chat-completions carries as its own message.
        "function_call_output" => {
            let call_id = item.get("call_id").and_then(Value::as_str).unwrap_or("call_0");
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": stringify_tool_output(item.get("output")),
            }));
        }
        // Reasoning items are the model's own scratchpad, replayed back to it on
        // the next turn. Chat-completions has nowhere to put them and providers
        // reject unknown roles, so they are dropped.
        "reasoning" => {}
        _ => {
            let role = match item.get("role").and_then(Value::as_str).unwrap_or("user") {
                // 🔴 Codex sends its permissions/environment instructions as
                // `developer` messages (captured from codex 0.153.4: input roles
                // developer, user, user). An Ollama model renders a message only
                // if its chat template has a branch for that role, and most know
                // just system/user/assistant/tool — so a forwarded `developer`
                // turn could vanish without an error and the model never see those
                // instructions. `system` is the same thing in chat-completions and
                // every template knows it; the chat → Anthropic translator already
                // treats both as system.
                "developer" => "system",
                other => other,
            };
            let text = input_item_text(item.get("content"));
            if !text.is_empty() {
                messages.push(json!({ "role": role, "content": text }));
            }
        }
    }
}

/// A tool result may be a string or a structured payload; chat-completions
/// wants a string either way.
fn stringify_tool_output(output: Option<&Value>) -> String {
    match output {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => {
            // Codex sends `{ "output": "...", "metadata": {...} }` for shell
            // results — prefer the human-readable field when there is one.
            if let Some(text) = other.get("output").and_then(Value::as_str) {
                return text.to_string();
            }
            other.to_string()
        }
    }
}

/// Collapse a Responses message item's typed content parts into plain text.
fn input_item_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => {
            let mut out = String::new();
            for part in parts {
                if let Some(text) = part.as_str() {
                    out.push_str(text);
                    continue;
                }
                // input_text / output_text / text all carry a `text` field.
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    out.push_str(text);
                }
            }
            out
        }
        _ => String::new(),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Stream translation: OpenAI SSE → Responses SSE
// ─────────────────────────────────────────────────────────────────────────────

/// Feeds OpenAI Chat Completions chunks and emits Responses SSE event frames.
///
/// 🔴 The Responses stream is an ITEM protocol, not a token protocol, and that is
/// the whole difficulty. Chat-completions says "here are more characters";
/// Responses says "output item 0 opened, it is a message, its content part 0
/// opened, here is a delta for it, the part closed, the item closed". Every
/// open must be matched by a close and the indices must be consistent, because
/// the client assembles items rather than concatenating text — an unmatched
/// `output_item.added` leaves Codex waiting for an item that never completes,
/// which presents as a hang, not an error.
///
/// Text and tool calls are SEPARATE output items, numbered in the order they
/// open. Every event carries a monotonic `sequence_number`.
pub struct OpenaiToResponses {
    model: String,
    id: String,
    created_at: u64,
    seq: u64,
    created: bool,
    /// output_index + item id of the open message item, if any.
    text_item: Option<(u64, String)>,
    text_parts: Vec<String>,
    next_output_index: u64,
    /// OpenAI tool_calls index → (output_index, item id, call_id, name, args).
    tool_items: HashMap<u64, ToolItem>,
    /// Tool item order, so `output` in the final response is deterministic.
    tool_order: Vec<u64>,
    finish_reason: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    // See `feed`: only Some() once an upstream chunk actually reports
    // usage.prompt_tokens_details.cached_tokens. `response_object` falls back
    // to 0 when it is None — the Responses schema's `input_tokens_details`
    // object is documented as always-present with an integer `cached_tokens`,
    // so the field cannot simply be omitted the way the Anthropic wire's
    // `cache_read_input_tokens` can — but a captured REAL value always wins
    // over that fallback, which today's code discards even when upstream
    // sends it.
    cached_input_tokens: Option<u64>,
}

struct ToolItem {
    output_index: u64,
    item_id: String,
    call_id: String,
    name: String,
    arguments: String,
}

impl OpenaiToResponses {
    pub fn new(model: &str) -> Self {
        let now = chrono::Utc::now().timestamp_millis() as u64;
        OpenaiToResponses {
            model: model.to_string(),
            id: format!("resp_chatoss_{now}"),
            created_at: now / 1000,
            seq: 0,
            created: false,
            text_item: None,
            text_parts: Vec::new(),
            next_output_index: 0,
            tool_items: HashMap::new(),
            tool_order: Vec::new(),
            finish_reason: None,
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: None,
        }
    }

    fn event(&mut self, event: &str, payload: Value) -> String {
        self.seq += 1;
        let mut body = payload;
        if let Some(obj) = body.as_object_mut() {
            obj.insert("type".to_string(), Value::String(event.to_string()));
            obj.insert("sequence_number".to_string(), json!(self.seq));
        }
        format!("event: {}\ndata: {}\n\n", event, body)
    }

    /// The `response` envelope, with whatever output has been assembled so far.
    fn response_object(&self, status: &str) -> Value {
        json!({
            "id": self.id,
            "object": "response",
            "created_at": self.created_at,
            "status": status,
            "model": self.model,
            // A failed response's items never finished; say so rather than
            // labelling a half-written answer "completed".
            "output": self.output_items(if status == "failed" { "incomplete" } else { "completed" }),
            "error": Value::Null,
            "incomplete_details": Value::Null,
            "instructions": Value::Null,
            "max_output_tokens": Value::Null,
            "parallel_tool_calls": true,
            "previous_response_id": Value::Null,
            "reasoning": { "effort": Value::Null, "summary": Value::Null },
            "store": false,
            "temperature": Value::Null,
            "text": { "format": { "type": "text" } },
            "tool_choice": "auto",
            "tools": [],
            "top_p": Value::Null,
            "truncation": "disabled",
            "usage": {
                "input_tokens": self.input_tokens,
                "input_tokens_details": { "cached_tokens": self.cached_input_tokens.unwrap_or(0) },
                "output_tokens": self.output_tokens,
                "output_tokens_details": { "reasoning_tokens": 0 },
                "total_tokens": self.input_tokens + self.output_tokens,
            },
            "metadata": {},
        })
    }

    fn message_item(&self, status: &str) -> Value {
        let text = self.text_parts.concat();
        json!({
            "id": self.text_item.as_ref().map(|(_, id)| id.clone()).unwrap_or_default(),
            "type": "message",
            "status": status,
            "role": "assistant",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }],
        })
    }

    fn tool_item_json(&self, tool: &ToolItem, status: &str) -> Value {
        json!({
            "id": tool.item_id,
            "type": "function_call",
            "status": status,
            "name": tool.name,
            "call_id": tool.call_id,
            // Never null: the client parses this as JSON text.
            "arguments": if tool.arguments.is_empty() { "{}".to_string() } else { tool.arguments.clone() },
        })
    }

    /// Every output item, in the order they opened, each with `item_status`.
    fn output_items(&self, item_status: &str) -> Vec<Value> {
        let mut items: Vec<(u64, Value)> = Vec::new();
        if let Some((index, _)) = self.text_item.as_ref() {
            items.push((*index, self.message_item(item_status)));
        }
        for key in &self.tool_order {
            if let Some(tool) = self.tool_items.get(key) {
                items.push((tool.output_index, self.tool_item_json(tool, item_status)));
            }
        }
        items.sort_by_key(|(index, _)| *index);
        items.into_iter().map(|(_, item)| item).collect()
    }

    fn ensure_created(&mut self, out: &mut Vec<String>) {
        if self.created {
            return;
        }
        self.created = true;
        let response = self.response_object("in_progress");
        out.push(self.event("response.created", json!({ "response": response.clone() })));
        out.push(self.event("response.in_progress", json!({ "response": response })));
    }

    /// Announce the response the moment the upstream has ACCEPTED the request,
    /// not on its first content delta. 🔴 A thinking model streams reasoning
    /// first, and reasoning is dropped here (see `feed`), so waiting for content
    /// meant Codex saw NO bytes for as long as the model thought — the whole
    /// prefill of a large prompt, then every reasoning token. Idempotent.
    pub fn start(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        self.ensure_created(&mut out);
        out
    }

    /// The upstream failed mid-stream: `response.failed` INSTEAD of finish()'s
    /// `response.completed` (see "Mid-stream failures" below). Verified against
    /// codex 0.153.4: this shape makes it reconnect and retry ("stream
    /// disconnected before completion: <message>"), where response.completed made
    /// it accept the truncated answer as the finished turn. Open items are NOT
    /// closed — `.done` would claim they finished.
    pub fn fail(&mut self, failure: &StreamFailure) -> Vec<String> {
        let mut out = Vec::new();
        self.ensure_created(&mut out);
        let mut response = self.response_object("failed");
        response["error"] = json!({
            "code": failure.code.clone().unwrap_or_else(|| "server_error".to_string()),
            "message": failure.message,
        });
        out.push(self.event("response.failed", json!({ "response": response })));
        out
    }

    fn ensure_text_item(&mut self, out: &mut Vec<String>) {
        self.ensure_created(out);
        if self.text_item.is_some() {
            return;
        }
        let output_index = self.next_output_index;
        self.next_output_index += 1;
        let item_id = format!("msg_chatoss_{}_{}", self.created_at, output_index);
        self.text_item = Some((output_index, item_id.clone()));
        let item = json!({
            "id": item_id,
            "type": "message",
            "status": "in_progress",
            "role": "assistant",
            "content": [],
        });
        out.push(self.event("response.output_item.added", json!({ "output_index": output_index, "item": item })));
        out.push(self.event(
            "response.content_part.added",
            json!({
                "item_id": item_id,
                "output_index": output_index,
                "content_index": 0,
                "part": { "type": "output_text", "text": "", "annotations": [] },
            }),
        ));
    }

    /// Consume one OpenAI SSE chunk (the `data:` JSON). Returns Responses SSE
    /// frames to emit.
    pub fn feed(&mut self, chunk: &Value) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Some(tokens) = chunk.pointer("/usage/prompt_tokens").and_then(Value::as_u64) {
            self.input_tokens = tokens;
        }
        if let Some(tokens) = chunk.pointer("/usage/completion_tokens").and_then(Value::as_u64) {
            self.output_tokens = tokens;
        }
        if let Some(cached) = chunk.pointer("/usage/prompt_tokens_details/cached_tokens").and_then(Value::as_u64) {
            self.cached_input_tokens = Some(cached);
        }
        for choice in chunk.get("choices").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]) {
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                if !reason.is_empty() {
                    self.finish_reason = Some(reason.to_string());
                }
            }
            let delta = choice.get("delta").cloned().unwrap_or(Value::Null);
            if let Some(text) = delta.get("content").and_then(Value::as_str) {
                if !text.is_empty() {
                    self.ensure_text_item(&mut out);
                    self.text_parts.push(text.to_string());
                    let (output_index, item_id) = self.text_item.clone().unwrap_or((0, String::new()));
                    out.push(self.event(
                        "response.output_text.delta",
                        json!({
                            "item_id": item_id,
                            "output_index": output_index,
                            "content_index": 0,
                            "delta": text,
                            "logprobs": [],
                        }),
                    ));
                }
            }
            // 🔴 Reasoning is DROPPED, not forwarded as text. Chat-completions
            // carries it in a sibling field (`reasoning_content`); folding it into
            // output_text would put the model's scratchpad in the answer, and
            // emitting a Responses `reasoning` item would mean replaying an
            // encrypted item the upstream never issued.
            for call in delta.get("tool_calls").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]) {
                let key = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                let name = call.pointer("/function/name").and_then(Value::as_str).unwrap_or("");
                let call_id = call.get("id").and_then(Value::as_str).unwrap_or("");
                if !self.tool_items.contains_key(&key) {
                    self.ensure_created(&mut out);
                    let output_index = self.next_output_index;
                    self.next_output_index += 1;
                    let item_id = format!("fc_chatoss_{}_{}", self.created_at, output_index);
                    let resolved_call_id = if call_id.is_empty() {
                        format!("call_chatoss_{output_index}")
                    } else {
                        call_id.to_string()
                    };
                    let tool = ToolItem {
                        output_index,
                        item_id: item_id.clone(),
                        call_id: resolved_call_id,
                        name: name.to_string(),
                        arguments: String::new(),
                    };
                    let added = self.tool_item_json(&tool, "in_progress");
                    self.tool_items.insert(key, tool);
                    self.tool_order.push(key);
                    out.push(self.event(
                        "response.output_item.added",
                        json!({ "output_index": output_index, "item": added }),
                    ));
                }
                // A later chunk may be the first to carry the name or the id.
                if let Some(tool) = self.tool_items.get_mut(&key) {
                    if tool.name.is_empty() && !name.is_empty() {
                        tool.name = name.to_string();
                    }
                    if !call_id.is_empty() && tool.call_id.starts_with("call_chatoss_") {
                        tool.call_id = call_id.to_string();
                    }
                }
                if let Some(fragment) = call.pointer("/function/arguments").and_then(Value::as_str) {
                    if !fragment.is_empty() {
                        let (item_id, output_index) = match self.tool_items.get_mut(&key) {
                            Some(tool) => {
                                tool.arguments.push_str(fragment);
                                (tool.item_id.clone(), tool.output_index)
                            }
                            None => continue,
                        };
                        out.push(self.event(
                            "response.function_call_arguments.delta",
                            json!({ "item_id": item_id, "output_index": output_index, "delta": fragment }),
                        ));
                    }
                }
            }
        }
        out
    }

    /// Close every open item and complete the response. 🔴 Called on EVERY exit
    /// path — an item left open is a client waiting forever.
    pub fn finish(&mut self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        self.ensure_created(&mut out);
        if let Some((output_index, item_id)) = self.text_item.clone() {
            let text = self.text_parts.concat();
            out.push(self.event(
                "response.output_text.done",
                json!({ "item_id": item_id, "output_index": output_index, "content_index": 0, "text": text, "logprobs": [] }),
            ));
            out.push(self.event(
                "response.content_part.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "content_index": 0,
                    "part": { "type": "output_text", "text": text, "annotations": [] },
                }),
            ));
            let item = self.message_item("completed");
            out.push(self.event("response.output_item.done", json!({ "output_index": output_index, "item": item })));
        }
        for key in self.tool_order.clone() {
            let Some(tool) = self.tool_items.get(&key) else { continue };
            let (item_id, output_index) = (tool.item_id.clone(), tool.output_index);
            let arguments = if tool.arguments.is_empty() { "{}".to_string() } else { tool.arguments.clone() };
            let done = self.tool_item_json(tool, "completed");
            out.push(self.event(
                "response.function_call_arguments.done",
                json!({ "item_id": item_id, "output_index": output_index, "arguments": arguments }),
            ));
            out.push(self.event("response.output_item.done", json!({ "output_index": output_index, "item": done })));
        }
        let response = self.response_object("completed");
        out.push(self.event("response.completed", json!({ "response": response })));
        out
    }

    /// The whole response as ONE object, for a client that did not ask to stream.
    pub fn completion(&self) -> Value {
        self.response_object("completed")
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mid-stream failures
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 A stream that BREAKS must reach the CLI as a failure, never as a completion.
// Every serve_* loop in launch.rs used to answer a broken upstream (a transport
// error mid-body, OpenRouter's documented mid-stream error chunk, an Anthropic
// `type:"error"` event) exactly like a finished one: `finish()` wrote
// message_stop / response.completed / [DONE]. The CLI then ended its turn on a
// truncated answer with no error, its own retry never ran, and Launch
// auto-merged the half-done work. Each dialect has its own documented failure
// signal, and that is what goes out instead of `finish()`:
//   • Anthropic Messages → an `event: error` frame, and NO message_stop
//   • Responses          → `response.failed` (status "failed", error {code, message}),
//                          and NO response.completed — verified against codex
//                          0.153.4, which reconnects and retries on it
//   • chat-completions   → an error chunk, no [DONE], and the HTTP chunked body
//                          is left UNTERMINATED so even a client that ignores the
//                          chunk sees the transfer fail (launch.rs)

/// Why an upstream stream stopped short of a real completion.
#[derive(Debug, Clone, PartialEq)]
pub struct StreamFailure {
    /// Human-readable detail, forwarded to the CLI.
    pub message: String,
    /// The upstream's own error code or type, when it gave one (OpenRouter's
    /// `error.code`, Anthropic's `error.type`).
    pub code: Option<String>,
}

impl StreamFailure {
    /// The connection to the model provider broke mid-body.
    pub fn transport(detail: impl std::fmt::Display) -> Self {
        StreamFailure {
            message: format!("The model provider's stream broke off mid-response: {detail}"),
            code: None,
        }
    }
}

/// A chat-completions chunk that reports a FAILURE rather than content: an
/// `error` object (OpenRouter's documented mid-stream error, which also sets
/// `finish_reason: "error"` on its choice) or a bare `finish_reason: "error"`.
/// Structural, so a model that merely writes the word "error" never trips it.
/// Pure.
pub fn openai_chunk_failure(chunk: &Value) -> Option<StreamFailure> {
    if let Some(error) = chunk.get("error").filter(|e| !e.is_null()) {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| error.as_str().map(str::to_string))
            .unwrap_or_else(|| error.to_string());
        let code = error
            .get("code")
            .and_then(|code| code.as_str().map(str::to_string).or_else(|| code.as_i64().map(|n| n.to_string())))
            .or_else(|| error.get("type").and_then(Value::as_str).map(str::to_string));
        return Some(StreamFailure { message, code });
    }
    let errored = chunk
        .get("choices")
        .and_then(Value::as_array)
        .map(|choices| {
            choices
                .iter()
                .any(|choice| choice.get("finish_reason").and_then(Value::as_str) == Some("error"))
        })
        .unwrap_or(false);
    errored.then(|| StreamFailure {
        message: "The model provider ended the response with finish_reason \"error\".".to_string(),
        code: None,
    })
}

/// An Anthropic-wire stream event of `type: "error"` (e.g. `overloaded_error`
/// arriving mid-stream). Pure.
pub fn anthropic_event_failure(event: &Value) -> Option<StreamFailure> {
    if event.get("type").and_then(Value::as_str) != Some("error") {
        return None;
    }
    let error = event.get("error");
    Some(StreamFailure {
        message: error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("The model provider reported an error mid-stream.")
            .to_string(),
        code: error.and_then(|e| e.get("type")).and_then(Value::as_str).map(str::to_string),
    })
}

/// `overloaded_error` when the provider said so, `api_error` otherwise. Both
/// make Claude Code retry; overloaded is the one it backs off harder on.
fn anthropic_error_type(failure: &StreamFailure) -> &'static str {
    let overloaded = failure.code.as_deref().map(|code| code.eq_ignore_ascii_case("overloaded_error")).unwrap_or(false)
        || failure.message.to_ascii_lowercase().contains("overloaded");
    if overloaded {
        "overloaded_error"
    } else {
        "api_error"
    }
}

/// The Anthropic error body for a failure — the `data:` of an `event: error`
/// frame, and the JSON a non-streaming client gets instead of a message.
pub fn anthropic_error_body(failure: &StreamFailure) -> Value {
    json!({ "type": "error", "error": { "type": anthropic_error_type(failure), "message": failure.message } })
}

/// Anthropic Messages' documented mid-stream failure frame. Emitted INSTEAD of
/// finish()'s message_delta + message_stop.
pub fn anthropic_error_frame(failure: &StreamFailure) -> String {
    format!("event: error\ndata: {}\n\n", anthropic_error_body(failure))
}

/// The chat-completions error object for a failure (the `error` of an error
/// chunk, and of a non-streaming client's error JSON).
pub fn openai_error_object(failure: &StreamFailure) -> Value {
    let mut error = json!({ "message": failure.message, "type": "api_error" });
    if let Some(code) = &failure.code {
        error["code"] = json!(code);
    }
    error
}

/// A chat-completions error chunk: `{ "error": { message, type, code? } }`, the
/// exact `errorSchema` arm of the chunk union in the AI SDK OpenCode bundles
/// (verified in the installed opencode 1.18.32: `union([chunk, errorSchema])`,
/// then `if ("error" in value)` → a stream `error` part). The unterminated
/// chunked body (launch.rs) is the backstop for any client that ignores it.
pub fn openai_error_chunk(failure: &StreamFailure) -> String {
    format!("data: {}\n\n", json!({ "error": openai_error_object(failure) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn anthropic_events(translator: &mut AnthropicToOpenai, events: &[Value]) -> Vec<String> {
        let mut out = Vec::new();
        for e in events {
            out.extend(translator.feed(e));
        }
        out.extend(translator.finish());
        out
    }

    #[test]
    fn anthropic_text_stream_translates_to_openai_chunks() {
        let mut t = AnthropicToOpenai::new("claude-test");
        let frames = anthropic_events(
            &mut t,
            &[
                json!({ "type": "message_start", "message": { "id": "msg_1", "usage": { "input_tokens": 12 } } }),
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "Hello" } }),
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": " world" } }),
                json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 7 } }),
                json!({ "type": "message_stop" }),
            ],
        );
        let joined = frames.join("");
        assert!(joined.contains("\"role\":\"assistant\""), "first chunk must echo the role: {joined}");
        assert!(joined.contains("Hello"));
        assert!(joined.contains(" world"));
        assert!(joined.contains("\"finish_reason\":\"stop\""));
        assert!(joined.contains("\"usage\""));
        assert!(joined.contains("\"prompt_tokens\":12"));
        assert!(joined.contains("\"completion_tokens\":7"));
        assert!(joined.trim_end().ends_with("data: [DONE]"));
    }

    #[test]
    fn anthropic_tool_use_translates_to_openai_tool_calls() {
        let mut t = AnthropicToOpenai::new("claude-test");
        let frames = anthropic_events(
            &mut t,
            &[
                json!({ "type": "message_start", "message": { "id": "msg_2" } }),
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {} } }),
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "input_json_delta", "partial_json": "{\"path\":" } }),
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "input_json_delta", "partial_json": "\"a.txt\"}" } }),
                json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 20 } }),
                json!({ "type": "message_stop" }),
            ],
        );
        let joined = frames.join("");
        assert!(joined.contains("\"tool_calls\""));
        assert!(joined.contains("\"id\":\"toolu_1\""));
        assert!(joined.contains("\"name\":\"read_file\""));
        // Arguments fragments are forwarded as escaped JSON strings
        // ("{\"path\":" → contains backslash-escaped quotes in the frame).
        assert!(joined.contains("arguments"));
        assert!(joined.contains("path"));
        assert!(joined.contains("\"finish_reason\":\"tool_calls\""));
    }

    #[test]
    fn anthropic_non_stream_aggregation() {
        let mut t = AnthropicToOpenai::new("claude-test");
        for e in [
            json!({ "type": "message_start", "message": { "id": "msg_3" } }),
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "one" } }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": " two" } }),
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 2 } }),
        ] {
            t.feed(&e);
        }
        t.finish();
        let completion = t.completion();
        assert_eq!(completion["object"], "chat.completion");
        assert_eq!(completion["choices"][0]["message"]["content"], "one two");
        assert_eq!(completion["choices"][0]["finish_reason"], "stop");
    }

    #[test]
    fn openai_text_stream_translates_to_anthropic_events() {
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": "Hi" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": " there" } }] }),
            json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }),
        ] {
            frames.extend(t.feed(&chunk));
        }
        frames.extend(t.finish());
        let joined = frames.join("");
        assert!(joined.contains("event: message_start"), "must emit message_start: {joined}");
        assert!(joined.contains("event: content_block_start"));
        assert!(joined.contains("event: content_block_delta"));
        assert!(joined.contains("\"text_delta\""));
        assert!(joined.contains("Hi"));
        assert!(joined.contains(" there"));
        assert!(joined.contains("event: content_block_stop"));
        assert!(joined.contains("event: message_delta"));
        assert!(joined.contains("\"stop_reason\":\"end_turn\""));
        assert!(joined.contains("event: message_stop"));
    }

    // ── Mid-stream failures (item 1) ─────────────────────────────────────────
    // 🔴 A broken stream used to end exactly like a finished one, so the CLI
    // took a truncated answer as its whole turn. These pin the detectors and the
    // per-dialect failure frames; launch.rs's server tests pin that the serve
    // loops actually choose them.

    #[test]
    fn openai_chunk_failure_recognises_the_documented_mid_stream_error_shapes() {
        // OpenRouter's documented mid-stream error: an `error` object AND a
        // choice with finish_reason "error".
        let openrouter = json!({
            "id": "cmpl-abc123", "object": "chat.completion.chunk", "created": 1234567890,
            "model": "m", "provider": "openai",
            "error": { "code": "server_error", "message": "Provider disconnected unexpectedly" },
            "choices": [{ "index": 0, "delta": { "content": "" }, "finish_reason": "error" }],
        });
        let failure = openai_chunk_failure(&openrouter).expect("an error chunk is a failure");
        assert_eq!(failure.message, "Provider disconnected unexpectedly");
        assert_eq!(failure.code.as_deref(), Some("server_error"));
        // Some providers send a numeric code; it still survives as a code.
        let numeric = json!({ "error": { "code": 502, "message": "Bad gateway" } });
        assert_eq!(openai_chunk_failure(&numeric).unwrap().code.as_deref(), Some("502"));
        // A bare finish_reason "error" with no error object is a failure too.
        let bare = json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "error" }] });
        assert!(openai_chunk_failure(&bare).is_some());
        // 🔴 Structural, never textual: a model WRITING about errors is content.
        for fine in [
            json!({ "choices": [{ "index": 0, "delta": { "content": "the \"error\" field" }, "finish_reason": null }] }),
            json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }),
            json!({ "error": null, "choices": [] }),
        ] {
            assert!(openai_chunk_failure(&fine).is_none(), "not a failure: {fine}");
        }
    }

    #[test]
    fn anthropic_error_events_are_failures_and_keep_their_type() {
        let event = json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } });
        let failure = anthropic_event_failure(&event).expect("an error event is a failure");
        assert_eq!(failure.message, "Overloaded");
        assert_eq!(failure.code.as_deref(), Some("overloaded_error"));
        for fine in [
            json!({ "type": "message_stop" }),
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "error" } }),
        ] {
            assert!(anthropic_event_failure(&fine).is_none(), "not a failure: {fine}");
        }
    }

    #[test]
    fn a_broken_openai_stream_ends_for_an_anthropic_client_in_an_error_event_not_message_stop() {
        // The frames serve_messages sends when the upstream breaks mid-answer: the
        // content so far, then Anthropic's documented `event: error` — and NO
        // message_stop, which would tell Claude Code the fragment was the turn.
        let mut t = OpenaiToAnthropic::new("m");
        let mut frames = t.feed(&json!({ "choices": [{ "index": 0, "delta": { "content": "half an ans" } }] }));
        frames.push(anthropic_error_frame(&StreamFailure::transport("connection reset")));
        let joined = frames.join("");
        assert!(joined.contains("half an ans"));
        assert!(!joined.contains("message_stop"), "a failed stream must never claim it finished: {joined}");
        assert!(
            !joined.contains("message_delta") && !joined.contains("end_turn"),
            "nor announce a stop reason: {joined}"
        );
        let data = frames.last().unwrap().strip_prefix("event: error\ndata: ").expect("the documented event name").trim();
        let payload: Value = serde_json::from_str(data).unwrap();
        assert_eq!(payload["type"], "error");
        assert_eq!(payload["error"]["type"], "api_error");
        assert!(payload["error"]["message"].as_str().unwrap().contains("connection reset"), "{payload}");
        // Overload keeps its own type (Claude Code backs off harder on it) —
        // whether the provider said so by type or only in the message.
        let by_type = StreamFailure { message: "try later".into(), code: Some("overloaded_error".into()) };
        assert_eq!(anthropic_error_body(&by_type)["error"]["type"], "overloaded_error");
        let by_text = StreamFailure { message: "Upstream is Overloaded".into(), code: None };
        assert_eq!(anthropic_error_body(&by_text)["error"]["type"], "overloaded_error");
    }

    #[test]
    fn openai_error_chunk_is_the_ai_sdk_error_schema_and_round_trips() {
        // The shape OpenCode's bundled AI SDK treats as a stream error (the
        // `errorSchema` arm of its chunk union: error.message string, code
        // string|number). No `choices`, no [DONE].
        let chunk = openai_error_chunk(&StreamFailure { message: "boom".into(), code: Some("502".into()) });
        assert!(!chunk.contains("[DONE]"));
        let payload: Value = serde_json::from_str(chunk.strip_prefix("data: ").unwrap().trim()).unwrap();
        assert_eq!(payload["error"]["message"], "boom");
        assert_eq!(payload["error"]["type"], "api_error");
        assert_eq!(payload["error"]["code"], "502");
        assert!(payload.get("choices").is_none(), "{payload}");
        assert_eq!(openai_chunk_failure(&payload).unwrap().message, "boom", "our own detector reads it back");
        // No code known → no code key (never an invented one).
        let chunk = openai_error_chunk(&StreamFailure::transport("reset"));
        let payload: Value = serde_json::from_str(chunk.strip_prefix("data: ").unwrap().trim()).unwrap();
        assert!(payload["error"].get("code").is_none(), "{payload}");
    }

    #[test]
    fn openai_tool_calls_translate_to_anthropic_tool_use() {
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "type": "function", "function": { "name": "read_file", "arguments": "" } }] } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": "{\"path\":\"x\"}" } }] } }] }),
            json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }] }),
        ] {
            frames.extend(t.feed(&chunk));
        }
        frames.extend(t.finish());
        let joined = frames.join("");
        assert!(joined.contains("\"type\":\"tool_use\""), "must open a tool_use block: {joined}");
        assert!(joined.contains("\"id\":\"call_1\""));
        assert!(joined.contains("\"name\":\"read_file\""));
        assert!(joined.contains("input_json_delta"));
        assert!(joined.contains("\"stop_reason\":\"tool_use\""));
    }

    #[test]
    fn openai_reasoning_translates_to_thinking_block() {
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "reasoning_content": "thinking hard" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": "answer" } }] }),
            json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }),
        ] {
            frames.extend(t.feed(&chunk));
        }
        frames.extend(t.finish());
        let joined = frames.join("");
        assert!(joined.contains("\"type\":\"thinking\""), "must open a thinking block: {joined}");
        assert!(joined.contains("thinking_delta"));
        assert!(joined.contains("thinking hard"));
    }

    #[test]
    fn openai_non_stream_aggregation_builds_anthropic_message() {
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": "final" } }] }),
            json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }], "usage": { "prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13 } }),
        ] {
            t.feed(&chunk);
        }
        t.finish();
        let message = t.message();
        assert_eq!(message["type"], "message");
        assert_eq!(message["role"], "assistant");
        assert_eq!(message["content"][0]["text"], "final");
        assert_eq!(message["stop_reason"], "end_turn");
        assert_eq!(message["usage"]["input_tokens"], 10);
        assert_eq!(message["usage"]["output_tokens"], 3);
        // 🔴 Upstream never reported a cache count here — the field must be
        // ABSENT, not a fabricated 0 a client would read as "caching is off".
        assert!(
            message["usage"].get("cache_read_input_tokens").is_none(),
            "no invented cache field when upstream never reported one: {message}"
        );
    }

    #[test]
    fn openai_stream_message_delta_carries_input_tokens_not_just_output() {
        // 🔴 THE bug: message_start always carries a hardcoded {0,0} (usage is
        // not known yet when it fires), and message_delta used to carry ONLY
        // output_tokens — so a client reading input_tokens off message_delta
        // (the only place a translated stream could put a late-arriving number)
        // saw 0 for the whole session. A 2026-08 postmortem: every Claude Code
        // assistant.usage block reported input_tokens: 0, so no agent could see
        // its own context growing and none of them ever compacted.
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": "hi" } }] }),
            json!({
                "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
                "usage": { "prompt_tokens": 4200, "completion_tokens": 7, "total_tokens": 4207 },
            }),
        ] {
            frames.extend(t.feed(&chunk));
        }
        frames.extend(t.finish());
        // Find the message_delta frame specifically (message_start also exists,
        // hardcoded to 0 — this test is about the OTHER event).
        let delta_frame = frames
            .iter()
            .find(|f| f.starts_with("event: message_delta"))
            .expect("a message_delta frame must be emitted");
        let data = delta_frame.strip_prefix("event: message_delta\ndata: ").unwrap().trim();
        let event: Value = serde_json::from_str(data).unwrap();
        assert_eq!(event["usage"]["input_tokens"], 4200, "got: {event}");
        assert_eq!(event["usage"]["output_tokens"], 7, "got: {event}");
    }

    #[test]
    fn openai_cached_tokens_become_anthropic_cache_read_input_tokens() {
        // 🔴 OpenAI-compatible upstreams that support prompt caching report the
        // cache HIT count at usage/prompt_tokens_details/cached_tokens — map it
        // to Anthropic's cache_read_input_tokens. And the cached count must be
        // SUBTRACTED from input_tokens: OpenAI's prompt_tokens INCLUDES the cached
        // tokens, Anthropic's input_tokens EXCLUDES cache reads, and Claude Code
        // sizes its context as input_tokens + cache_read_input_tokens (+ cache
        // creation). Forwarding prompt_tokens verbatim (this test used to pin
        // exactly that) made 5,000 prompt tokens read as 9,096 of context.
        let mut t = OpenaiToAnthropic::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        for chunk in [
            json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "" } }] }),
            json!({ "choices": [{ "index": 0, "delta": { "content": "hi" } }] }),
            json!({
                "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
                "usage": {
                    "prompt_tokens": 5000,
                    "completion_tokens": 7,
                    "total_tokens": 5007,
                    "prompt_tokens_details": { "cached_tokens": 4096 },
                },
            }),
        ] {
            frames.extend(t.feed(&chunk));
        }
        frames.extend(t.finish());
        let delta_frame = frames.iter().find(|f| f.starts_with("event: message_delta")).unwrap();
        let data = delta_frame.strip_prefix("event: message_delta\ndata: ").unwrap().trim();
        let event: Value = serde_json::from_str(data).unwrap();
        assert_eq!(
            event["usage"]["input_tokens"], 904,
            "input_tokens excludes cache reads on the Anthropic wire (5000 prompt - 4096 cached): {event}"
        );
        assert_eq!(event["usage"]["cache_read_input_tokens"], 4096, "got: {event}");
        // What Claude Code actually computes as context in use: the real prompt.
        let seen = event["usage"]["input_tokens"].as_u64().unwrap() + event["usage"]["cache_read_input_tokens"].as_u64().unwrap();
        assert_eq!(seen, 5000, "the cached tokens are counted once, not twice");

        let message = t.message();
        assert_eq!(message["usage"]["input_tokens"], 904);
        assert_eq!(message["usage"]["cache_read_input_tokens"], 4096, "the aggregated message() must carry it too: {message}");
    }

    #[test]
    fn openai_cached_tokens_larger_than_the_prompt_never_underflow() {
        // A provider that misreports cached > prompt must not wrap input_tokens
        // around to ~u64::MAX (which would read as a context overflow).
        let mut t = OpenaiToAnthropic::new("m");
        t.feed(&json!({
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 10, "completion_tokens": 1, "prompt_tokens_details": { "cached_tokens": 50 } },
        }));
        t.finish();
        assert_eq!(t.message()["usage"]["input_tokens"], 0);
    }

    #[test]
    fn anthropic_request_to_openai_full_shape() {
        let body = json!({
            "model": "claude-sonnet-4-5",
            "max_tokens": 1024,
            "system": "You are helpful.",
            "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "Read the file" }] },
                { "role": "assistant", "content": [{ "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "path": "a.txt" } }] },
                { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_1", "content": "file contents" }, { "type": "text", "text": "Summarize" }] },
            ],
            "tools": [{ "name": "read_file", "description": "Reads", "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } } }],
            "tool_choice": { "type": "auto" },
            "stream": true,
        });
        let out = anthropic_request_to_openai(&body, "gemma4:12b");
        assert_eq!(out["model"], "gemma4:12b");
        assert_eq!(out["stream"], true);
        assert_eq!(out["messages"][0]["role"], "system");
        assert_eq!(out["messages"][0]["content"], "You are helpful.");
        assert_eq!(out["messages"][1]["content"], "Read the file");
        let assistant = &out["messages"][2];
        assert_eq!(assistant["tool_calls"][0]["id"], "toolu_1");
        assert_eq!(assistant["tool_calls"][0]["function"]["name"], "read_file");
        assert_eq!(assistant["tool_calls"][0]["function"]["arguments"], "{\"path\":\"a.txt\"}");
        let tool_result = &out["messages"][3];
        assert_eq!(tool_result["role"], "tool");
        assert_eq!(tool_result["tool_call_id"], "toolu_1");
        assert_eq!(tool_result["content"], "file contents");
        assert_eq!(out["messages"][4]["content"], "Summarize");
        assert_eq!(out["tools"][0]["function"]["name"], "read_file");
        assert_eq!(out["tools"][0]["function"]["parameters"]["type"], "object");
        assert_eq!(out["tool_choice"], "auto");
        assert_eq!(out["max_tokens"], 1024);
    }

    #[test]
    fn anthropic_image_block_becomes_data_url() {
        let body = json!({
            "model": "claude-x",
            "max_tokens": 100,
            "messages": [
                { "role": "user", "content": [
                    { "type": "text", "text": "what is this" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "QUJD" } },
                ] },
            ],
        });
        let out = anthropic_request_to_openai(&body, "gemma4:12b");
        let last = &out["messages"][out["messages"].as_array().unwrap().len() - 1];
        assert_eq!(last["role"], "user");
        assert_eq!(last["content"][0]["image_url"]["url"], "data:image/png;base64,QUJD");
    }

    #[test]
    fn anthropic_tool_choice_forced_tool_maps_to_function() {
        let body = json!({
            "model": "claude-x",
            "max_tokens": 10,
            "messages": [{ "role": "user", "content": "go" }],
            "tool_choice": { "type": "tool", "name": "read_file" },
        });
        let out = anthropic_request_to_openai(&body, "m");
        assert_eq!(out["tool_choice"]["type"], "function");
        assert_eq!(out["tool_choice"]["function"]["name"], "read_file");
    }

    #[test]
    fn openai_request_to_anthropic_full_shape() {
        let body = json!({
            "model": "whatever",
            "messages": [
                { "role": "system", "content": "Be terse." },
                { "role": "user", "content": "list files" },
                { "role": "assistant", "content": null, "tool_calls": [
                    { "id": "call_1", "type": "function", "function": { "name": "ls", "arguments": "{\"dir\":\".\"}" } },
                ] },
                { "role": "tool", "tool_call_id": "call_1", "content": "a.txt b.txt" },
                { "role": "user", "content": "thanks" },
            ],
            "tools": [{ "type": "function", "function": { "name": "ls", "description": "Lists", "parameters": { "type": "object" } } }],
            "tool_choice": "required",
            "max_tokens": 512,
        });
        let out = openai_request_to_anthropic(&body, "claude-sonnet-4-5");
        assert_eq!(out["model"], "claude-sonnet-4-5");
        assert_eq!(out["system"], "Be terse.");
        assert_eq!(out["max_tokens"], 512);
        // user → user text
        assert_eq!(out["messages"][0]["role"], "user");
        assert_eq!(out["messages"][0]["content"][0]["text"], "list files");
        // assistant tool_calls → tool_use blocks
        assert_eq!(out["messages"][1]["role"], "assistant");
        assert_eq!(out["messages"][1]["content"][0]["type"], "tool_use");
        assert_eq!(out["messages"][1]["content"][0]["id"], "call_1");
        assert_eq!(out["messages"][1]["content"][0]["name"], "ls");
        assert_eq!(out["messages"][1]["content"][0]["input"]["dir"], ".");
        // tool message → tool_result block in a user turn
        assert_eq!(out["messages"][2]["role"], "user");
        assert_eq!(out["messages"][2]["content"][0]["type"], "tool_result");
        assert_eq!(out["messages"][2]["content"][0]["tool_use_id"], "call_1");
        assert_eq!(out["messages"][2]["content"][0]["content"], "a.txt b.txt");
        // trailing user
        assert_eq!(out["messages"][3]["content"][0]["text"], "thanks");
        assert_eq!(out["tools"][0]["name"], "ls");
        assert_eq!(out["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(out["tool_choice"]["type"], "any");
        assert_eq!(out["stream"], true);
    }

    #[test]
    fn openai_request_image_url_becomes_base64_source() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "user", "content": [
                    { "type": "text", "text": "look" },
                    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,QUJD" } },
                ] },
            ],
        });
        let out = openai_request_to_anthropic(&body, "claude");
        let blocks = out["messages"][0]["content"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[1]["source"]["media_type"], "image/jpeg");
        assert_eq!(blocks[1]["source"]["data"], "QUJD");
    }

    #[test]
    fn openai_request_leading_assistant_turn_is_dropped() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "assistant", "content": "stray" },
                { "role": "user", "content": "hello" },
            ],
        });
        let out = openai_request_to_anthropic(&body, "claude");
        assert_eq!(out["messages"][0]["role"], "user");
    }

    #[test]
    fn openai_forced_function_tool_choice_maps_to_tool() {
        let body = json!({
            "model": "m",
            "messages": [{ "role": "user", "content": "go" }],
            "tool_choice": { "type": "function", "function": { "name": "ls" } },
        });
        let out = openai_request_to_anthropic(&body, "claude");
        assert_eq!(out["tool_choice"]["type"], "tool");
        assert_eq!(out["tool_choice"]["name"], "ls");
    }

    // ── The Responses dialect (POST /v1/responses) ───────────────────────────
    // 🔴 Codex 0.149+ speaks ONLY this, so every one of these is the difference
    // between a working Codex agent and one that boots, accepts its task, and
    // then cannot reach a model at all.

    #[test]
    fn responses_request_flattens_instructions_and_typed_content() {
        let body = json!({
            "model": "whatever",
            "instructions": "You are a coding agent.",
            "input": [
                { "type": "message", "role": "user",
                  "content": [{ "type": "input_text", "text": "count the files" }] },
                { "type": "message", "role": "assistant",
                  "content": [{ "type": "output_text", "text": "on it" }] },
            ],
        });
        let out = responses_request_to_openai(&body, "gemma4:12b");
        assert_eq!(out["model"], "gemma4:12b");
        let messages = out["messages"].as_array().unwrap();
        // `instructions` is the Responses spelling of a system prompt.
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "You are a coding agent.");
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "count the files");
        assert_eq!(messages[2]["role"], "assistant");
        assert_eq!(messages[2]["content"], "on it");
    }

    #[test]
    fn responses_request_maps_codex_developer_messages_to_system() {
        // 🔴 Item 9: codex 0.153.4 puts its permissions/environment instructions
        // in `developer` messages (captured input roles: developer, user, user).
        // Forwarded unchanged, a model whose template knows only system/user/
        // assistant/tool can drop them; `system` is the role every template has.
        let body = json!({
            "instructions": "You are a coding agent.",
            "input": [
                { "type": "message", "role": "developer",
                  "content": [{ "type": "input_text", "text": "<permissions instructions>" }] },
                { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "hi" }] },
            ],
        });
        let out = responses_request_to_openai(&body, "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(roles_of(messages), vec!["system", "system", "user"], "{out}");
        assert_eq!(messages[1]["content"], "<permissions instructions>", "the text is kept, in place");
        assert!(!messages.iter().any(|m| m["role"] == "developer"), "{out}");
    }

    #[test]
    fn responses_request_accepts_a_bare_string_input() {
        let out = responses_request_to_openai(&json!({ "input": "hello" }), "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], "hello");
    }

    #[test]
    fn responses_request_rebuilds_tool_traffic_as_chat_messages() {
        // Responses carries a call and its result as two SIBLING items; chat
        // wants an assistant message with tool_calls plus a `tool` message, and
        // the ids must still line up or the model loses the pairing.
        let body = json!({
            "input": [
                { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "ls" }] },
                { "type": "function_call", "name": "shell", "call_id": "call_42",
                  "arguments": "{\"cmd\":[\"ls\"]}" },
                { "type": "function_call_output", "call_id": "call_42",
                  "output": { "output": "a.ts\nb.ts", "metadata": { "exit_code": 0 } } },
            ],
        });
        let out = responses_request_to_openai(&body, "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[1]["tool_calls"][0]["id"], "call_42");
        assert_eq!(messages[1]["tool_calls"][0]["function"]["name"], "shell");
        assert_eq!(messages[1]["tool_calls"][0]["function"]["arguments"], "{\"cmd\":[\"ls\"]}");
        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["tool_call_id"], "call_42");
        // The structured shell result is unwrapped to its readable field.
        assert_eq!(messages[2]["content"], "a.ts\nb.ts");
    }

    fn roles_of(messages: &[Value]) -> Vec<&str> {
        messages.iter().map(|m| m["role"].as_str().unwrap_or("?")).collect()
    }

    fn call_ids_of(message: &Value) -> Vec<&str> {
        message["tool_calls"]
            .as_array()
            .map(|calls| calls.iter().map(|c| c["id"].as_str().unwrap_or("?")).collect())
            .unwrap_or_default()
    }

    #[test]
    fn responses_request_folds_parallel_calls_into_one_assistant_turn() {
        // 🔴 Item 7: parallel calls are SIBLING items in Responses. One assistant
        // message per call gave [assistant{A}, assistant{B}, tool A, tool B] —
        // invalid for a strict upstream (tool_calls must be followed by their
        // results), and the 400 then repeated on every replay of the history.
        let body = json!({ "input": [
            { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "look around" }] },
            { "type": "function_call", "name": "shell", "call_id": "call_a", "arguments": "{\"cmd\":[\"ls\"]}" },
            { "type": "function_call", "name": "shell", "call_id": "call_b", "arguments": "{\"cmd\":[\"pwd\"]}" },
            { "type": "function_call_output", "call_id": "call_a", "output": "a.ts" },
            { "type": "function_call_output", "call_id": "call_b", "output": "/repo" },
        ]});
        let out = responses_request_to_openai(&body, "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(roles_of(messages), vec!["user", "assistant", "tool", "tool"], "{out}");
        assert_eq!(call_ids_of(&messages[1]), vec!["call_a", "call_b"], "both calls in ONE assistant turn, in order");
        assert!(messages[1]["content"].is_null());
        assert_eq!(messages[1]["tool_calls"][1]["function"]["arguments"], "{\"cmd\":[\"pwd\"]}");
        assert_eq!(messages[2]["tool_call_id"], "call_a");
        assert_eq!(messages[3]["tool_call_id"], "call_b");
    }

    #[test]
    fn responses_request_joins_a_call_to_the_assistant_text_just_before_it() {
        // The model's own words before a call arrive as a message item in front
        // of the function_call; chat carries them as ONE message with both.
        // (A reasoning item in between is dropped, and must not split them.)
        let body = json!({ "input": [
            { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "fix it" }] },
            { "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Let me check." }] },
            { "type": "reasoning", "id": "rs_1", "summary": [] },
            { "type": "function_call", "name": "shell", "call_id": "call_c", "arguments": "{}" },
            { "type": "function_call_output", "call_id": "call_c", "output": "ok" },
        ]});
        let out = responses_request_to_openai(&body, "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(roles_of(messages), vec!["user", "assistant", "tool"], "{out}");
        assert_eq!(messages[1]["content"], "Let me check.", "the text is kept");
        assert_eq!(call_ids_of(&messages[1]), vec!["call_c"]);

        // …but a call AFTER a tool result is a new turn — sequential calls stay
        // separate, or a result would sit before the call it answers.
        let body = json!({ "input": [
            { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "go" }] },
            { "type": "function_call", "name": "shell", "call_id": "call_d", "arguments": "{}" },
            { "type": "function_call_output", "call_id": "call_d", "output": "1" },
            { "type": "function_call", "name": "shell", "call_id": "call_e", "arguments": "{}" },
            { "type": "function_call_output", "call_id": "call_e", "output": "2" },
        ]});
        let out = responses_request_to_openai(&body, "m");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(roles_of(messages), vec!["user", "assistant", "tool", "assistant", "tool"], "{out}");
        assert_eq!(call_ids_of(&messages[1]), vec!["call_d"]);
        assert_eq!(call_ids_of(&messages[3]), vec!["call_e"]);
    }

    #[test]
    fn responses_request_nests_flat_tools_and_drops_ones_chat_cannot_express() {
        let body = json!({
            "input": "hi",
            "tools": [
                { "type": "function", "name": "shell", "description": "run it",
                  "parameters": { "type": "object", "properties": { "cmd": { "type": "array" } } } },
                // Codex also offers these; chat-completions has no equivalent.
                { "type": "local_shell" },
                { "type": "web_search" },
                // A function with no schema must still get a valid one.
                { "type": "function", "name": "noargs" },
            ],
            "tool_choice": { "type": "function", "name": "shell" },
            "max_output_tokens": 2048,
        });
        let out = responses_request_to_openai(&body, "m");
        let tools = out["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2, "unmappable tool TYPES are dropped, not passed through malformed");
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["function"]["name"], "shell", "a flat Responses tool is nested under `function`");
        assert_eq!(tools[0]["function"]["parameters"]["type"], "object");
        assert_eq!(tools[1]["function"]["parameters"]["type"], "object", "a schemaless function still gets one");
        // A forced function is named inline in Responses and nested in chat.
        assert_eq!(out["tool_choice"]["type"], "function");
        assert_eq!(out["tool_choice"]["function"]["name"], "shell");
        assert_eq!(out["max_tokens"], 2048, "max_output_tokens is the Responses spelling of max_tokens");
    }

    #[test]
    fn responses_request_drops_reasoning_items() {
        // Reasoning items are replayed back to the model on later turns. Chat has
        // nowhere to put them and providers reject unknown roles.
        let body = json!({
            "input": [
                { "type": "reasoning", "id": "rs_1", "summary": [] },
                { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "go" }] },
            ],
        });
        let messages = responses_request_to_openai(&body, "m");
        let messages = messages["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"], "go");
    }

    /// Parse emitted SSE frames into (event name, payload) pairs.
    fn parse_frames(frames: &[String]) -> Vec<(String, Value)> {
        frames
            .iter()
            .map(|frame| {
                let mut name = String::new();
                let mut data = String::new();
                for line in frame.lines() {
                    if let Some(rest) = line.strip_prefix("event: ") {
                        name = rest.to_string();
                    } else if let Some(rest) = line.strip_prefix("data: ") {
                        data = rest.to_string();
                    }
                }
                (name, serde_json::from_str(&data).unwrap_or(Value::Null))
            })
            .collect()
    }

    #[test]
    fn responses_stream_opens_and_closes_every_item_it_announces() {
        // 🔴 The Responses stream is an ITEM protocol: the client assembles items
        // rather than concatenating text, so an `output_item.added` with no
        // matching `.done` leaves it waiting forever — a hang, not an error.
        let mut translator = OpenaiToResponses::new("gemma4:12b");
        let mut frames: Vec<String> = Vec::new();
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "content": "he" } }] })));
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "content": "llo" } }] })));
        frames.extend(translator.feed(&json!({
            "choices": [{ "delta": {}, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 11, "completion_tokens": 2 }
        })));
        frames.extend(translator.finish());
        let events = parse_frames(&frames);
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.content_part.added",
                "response.output_text.delta",
                "response.output_text.delta",
                "response.output_text.done",
                "response.content_part.done",
                "response.output_item.done",
                "response.completed",
            ],
        );
        // Every event carries a monotonic sequence_number, and its own type.
        for (index, (name, payload)) in events.iter().enumerate() {
            assert_eq!(payload["sequence_number"], json!(index as u64 + 1), "sequence_number is monotonic from 1");
            assert_eq!(payload["type"], name.as_str(), "the payload restates its own event type");
        }
        // The deltas are the raw text, and the finished item carries the whole of it.
        assert_eq!(events[4].1["delta"], "he");
        assert_eq!(events[5].1["delta"], "llo");
        assert_eq!(events[6].1["text"], "hello");
        let completed = &events[9].1["response"];
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["output"][0]["content"][0]["text"], "hello");
        assert_eq!(completed["usage"]["input_tokens"], 11);
        assert_eq!(completed["usage"]["output_tokens"], 2);
    }

    #[test]
    fn responses_stream_that_breaks_ends_in_response_failed_never_completed() {
        // 🔴 Item 1: a stream the upstream broke off mid-answer used to end in
        // response.completed, and Codex took the fragment as its whole turn.
        // response.failed is what makes codex 0.153.4 reconnect and retry
        // (verified in isolation against a capture server).
        let mut translator = OpenaiToResponses::new("m");
        let mut frames = translator.start();
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "content": "half" } }] })));
        frames.extend(translator.fail(&StreamFailure::transport("connection reset by peer")));
        let events = parse_frames(&frames);
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.content_part.added",
                "response.output_text.delta",
                "response.failed",
            ],
            "no .done for an item that never finished, and no response.completed"
        );
        for (index, (name, payload)) in events.iter().enumerate() {
            assert_eq!(payload["sequence_number"], json!(index as u64 + 1), "sequence_number stays monotonic");
            assert_eq!(payload["type"], name.as_str());
        }
        let failed = &events[5].1["response"];
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["error"]["code"], "server_error");
        assert!(failed["error"]["message"].as_str().unwrap().contains("connection reset by peer"), "{failed}");
        assert_eq!(failed["output"][0]["status"], "incomplete", "a half-written item is not `completed`");

        // A failure before any content still announces the response first, and
        // the provider's own error code survives.
        let mut early = OpenaiToResponses::new("m");
        let events = parse_frames(&early.fail(&StreamFailure { message: "slow down".into(), code: Some("rate_limit_exceeded".into()) }));
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["response.created", "response.in_progress", "response.failed"]);
        assert_eq!(events[2].1["response"]["error"]["code"], "rate_limit_exceeded");
    }

    #[test]
    fn responses_start_announces_the_response_before_the_first_delta() {
        // 🔴 Item 4: response.created used to wait for the first CONTENT delta,
        // and reasoning deltas are dropped — so while a thinking model reasoned,
        // Codex received nothing at all. The serve loop now calls start() the
        // moment the upstream answers 200; nothing after it changes.
        let mut translator = OpenaiToResponses::new("m");
        let head = parse_frames(&translator.start());
        let names: Vec<&str> = head.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["response.created", "response.in_progress"]);
        assert_eq!(head[0].1["response"]["status"], "in_progress");
        assert!(translator.start().is_empty(), "start() is idempotent");
        let mut frames = translator.feed(&json!({ "choices": [{ "delta": { "reasoning_content": "thinking…" } }] }));
        assert!(frames.is_empty(), "reasoning is still dropped, never invented into an event");
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "content": "hi" } }] })));
        frames.extend(translator.finish());
        let events = parse_frames(&frames);
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "response.output_item.added",
                "response.content_part.added",
                "response.output_text.delta",
                "response.output_text.done",
                "response.content_part.done",
                "response.output_item.done",
                "response.completed",
            ],
            "the response is never announced twice"
        );
        assert_eq!(events[0].1["sequence_number"], json!(3), "numbering continues after the early announcement");
    }

    #[test]
    fn responses_stream_turns_tool_calls_into_function_call_items() {
        let mut translator = OpenaiToResponses::new("m");
        let mut frames: Vec<String> = Vec::new();
        // The name and id arrive first, then the arguments in fragments — the
        // shape every OpenAI-wire provider streams tool calls in.
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "tool_calls": [
            { "index": 0, "id": "call_9", "type": "function", "function": { "name": "shell", "arguments": "" } }
        ] } }] })));
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "tool_calls": [
            { "index": 0, "function": { "arguments": "{\"cmd\":" } }
        ] } }] })));
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "tool_calls": [
            { "index": 0, "function": { "arguments": "[\"ls\"]}" } }
        ] } }] })));
        frames.extend(translator.finish());
        let events = parse_frames(&frames);
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.function_call_arguments.delta",
                "response.function_call_arguments.delta",
                "response.function_call_arguments.done",
                "response.output_item.done",
                "response.completed",
            ],
        );
        assert_eq!(events[2].1["item"]["type"], "function_call");
        assert_eq!(events[2].1["item"]["name"], "shell");
        assert_eq!(events[2].1["item"]["call_id"], "call_9", "the call_id is what the tool result refers back to");
        assert_eq!(events[5].1["arguments"], "{\"cmd\":[\"ls\"]}", "argument fragments are accumulated");
        assert_eq!(events[6].1["item"]["status"], "completed");
        assert_eq!(events[7].1["response"]["output"][0]["type"], "function_call");
    }

    #[test]
    fn responses_stream_gives_text_and_a_tool_call_separate_output_indices() {
        let mut translator = OpenaiToResponses::new("m");
        let mut frames: Vec<String> = Vec::new();
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "content": "checking" } }] })));
        frames.extend(translator.feed(&json!({ "choices": [{ "delta": { "tool_calls": [
            { "index": 0, "id": "call_1", "function": { "name": "shell", "arguments": "{}" } }
        ] } }] })));
        frames.extend(translator.finish());
        let events = parse_frames(&frames);
        let added: Vec<&Value> = events
            .iter()
            .filter(|(n, _)| n == "response.output_item.added")
            .map(|(_, p)| p)
            .collect();
        assert_eq!(added.len(), 2, "text and a tool call are separate output items");
        assert_eq!(added[0]["output_index"], 0);
        assert_eq!(added[1]["output_index"], 1);
        // Every announced item is closed, and the final response lists both in order.
        let done: Vec<&Value> = events
            .iter()
            .filter(|(n, _)| n == "response.output_item.done")
            .map(|(_, p)| p)
            .collect();
        assert_eq!(done.len(), 2, "every item announced is also completed");
        let output = events.last().unwrap().1["response"]["output"].as_array().unwrap();
        assert_eq!(output[0]["type"], "message");
        assert_eq!(output[1]["type"], "function_call");
    }

    #[test]
    fn responses_stream_still_completes_when_the_model_said_nothing() {
        // An upstream that yields no deltas at all (a filtered or empty
        // completion) must still produce a well-formed, terminated stream.
        let mut translator = OpenaiToResponses::new("m");
        let events = parse_frames(&translator.finish());
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["response.created", "response.in_progress", "response.completed"]);
        assert_eq!(events[2].1["response"]["status"], "completed");
        assert!(events[2].1["response"]["output"].as_array().unwrap().is_empty());
    }

    #[test]
    fn responses_non_streaming_completion_is_a_whole_response_object() {
        let mut translator = OpenaiToResponses::new("m");
        translator.feed(&json!({ "choices": [{ "delta": { "content": "done" } }] }));
        let whole = translator.completion();
        assert_eq!(whole["object"], "response");
        assert_eq!(whole["status"], "completed");
        assert_eq!(whole["output"][0]["content"][0]["text"], "done");
    }

    #[test]
    fn responses_usage_carries_input_tokens_and_real_cached_tokens() {
        let mut translator = OpenaiToResponses::new("m");
        translator.feed(&json!({ "choices": [{ "delta": { "content": "done" } }] }));
        translator.feed(&json!({
            "choices": [{ "delta": {}, "finish_reason": "stop" }],
            "usage": {
                "prompt_tokens": 5000,
                "completion_tokens": 7,
                "prompt_tokens_details": { "cached_tokens": 4096 },
            },
        }));
        let whole = translator.completion();
        assert_eq!(whole["usage"]["input_tokens"], 5000, "got: {whole}");
        assert_eq!(whole["usage"]["output_tokens"], 7, "got: {whole}");
        assert_eq!(
            whole["usage"]["input_tokens_details"]["cached_tokens"], 4096,
            "a real cached_tokens count from upstream must not be discarded: {whole}"
        );
    }

    #[test]
    fn responses_usage_cached_tokens_defaults_to_zero_when_upstream_never_reports_it() {
        // 🔴 Unlike the Anthropic wire's cache_read_input_tokens (omitted when
        // unknown), the Responses schema documents input_tokens_details as
        // ALWAYS present with an integer cached_tokens — so this one field
        // cannot simply be dropped. 0 stays the fallback; it is a pre-existing,
        // schema-required default, not a NEW invented claim.
        let mut translator = OpenaiToResponses::new("m");
        translator.feed(&json!({ "choices": [{ "delta": { "content": "done" } }] }));
        translator.feed(&json!({
            "choices": [{ "delta": {}, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 10, "completion_tokens": 2 },
        }));
        let whole = translator.completion();
        assert_eq!(whole["usage"]["input_tokens_details"]["cached_tokens"], 0, "got: {whole}");
    }

}