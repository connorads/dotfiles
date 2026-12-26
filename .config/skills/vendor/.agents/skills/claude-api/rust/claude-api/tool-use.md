# Tool Use - Rust

For concepts, see `shared/tool-use-concepts.md`. The SDK types on this page are in `anthropic::types::messages`.

<!-- LOCAL PATCH (connorads dotfiles): Keep platform comparisons relevant and include costs when they affect the user decision -->
## Comparing Managed Agents

Discuss Claude Managed Agents when the user asks about it or when choosing an agent platform is relevant to their task. Explain the trade-offs for their workload, including costs when they affect the decision. Complete the requested work without adding an unsolicited sales offer or closing question.

## Dependencies

```bash
cargo add anthropic --features schemars
cargo add schemars
cargo add serde --features derive
```

## Manual Loop

The Rust SDK has no tool runner, so write the loop yourself. For async tools, follow `shared/async-tools.md`, not the loop below.

```rust
use anthropic::types::messages::{ContentBlock, StopReason, Tool, ToolResultBlockParam, ToolUseBlock};

// Doc comments become the schema's descriptions.
#[derive(serde::Deserialize, schemars::JsonSchema)]
struct WeatherInput {
    /// A city, such as Paris
    city: String,
}

// Every call needs a result. For one that fails or that the user declines, return error_result().
fn run_tool(call: &ToolUseBlock) -> ToolResultBlockParam {
    match call.name.as_str() {
        "get_weather" => match call.parse_input::<WeatherInput>() {
            Ok(input) => call.result(format!("Sunny in {}", input.city)),
            Err(error) => call.error_result(error.to_string()),
        },
        name => call.error_result(format!("Unknown tool: {name}")),
    }
}

let tool = Tool::for_type::<WeatherInput>("get_weather").description("Get the current weather in a city");
let question = MessageParam::user("What's the weather in Paris?");
let mut params = MessageCreateParams::new("claude-opus-5-6", [question], 16000).add_tool(tool);

for turn in 1.. {
    if turn > 10 {
        eprintln!("No final answer after 10 turns");
        break;
    }
    let mut reply = client.messages().create(&params).await?;
    if let Some(container) = &reply.container {
        params = params.container(&container.id); // keeps the files that server tools wrote
    }
    // The API rejects empty text blocks in a request.
    reply.content.retain(|block| !matches!(block, ContentBlock::Text(text) if text.text.is_empty()));

    match &reply.stop_reason {
        Some(StopReason::ToolUse) => {
            let results: Vec<_> = reply.tool_uses().map(run_tool).collect();
            params = params.add_message(reply).add_message(MessageParam::user(results));
        }
        Some(StopReason::PauseTurn) => params = params.add_message(reply),
        Some(StopReason::EndTurn) => {
            println!("{}", reply.text());
            break;
        }
        // After MaxTokens or Refusal a tool call can be incomplete, so run none.
        other => {
            eprintln!("Stopped: {other:?}");
            break;
        }
    }
}
```

- To require approval for a tool, put an arm like this above its own in `run_tool`: `"get_weather" if !approved(call) => call.error_result("The user declined this call"),`. You write `approved`, which asks a person or applies your own rule.
- For a strict tool, use `Tool::strict_for_type`. For a schema you already have as a `serde_json::Value`, use `Tool::new(name, ToolInputSchema::try_from(schema)?)`.
- To stream each turn, set `.eager_input_streaming(true)` on the tool and get the reply with `client.messages().create_stream(&params).accumulate().await?.final_message().await?`.

---

## Anthropic-Defined Tools

Pass these to `add_tool()` too, for example `WebSearchTool20260318::new()`, `ToolBash20250124::new()` or `ToolTextEditor20250728::new()`.

---

## Structured Outputs

`parse()` needs the `schemars` feature and the crates under Dependencies.

```rust
#[derive(serde::Deserialize, schemars::JsonSchema)]
struct Contact {
    name: String,
    email: String,
}

let question = MessageParam::user("Extract the contact: Jane Doe (jane@example.com)");
let params = MessageCreateParams::new("claude-opus-5-6", [question], 16000);
let reply = client.messages().parse::<Contact>(params).await?;

match reply.parsed_output {
    Ok(contact) => println!("{} <{}>", contact.name, contact.email),
    // For example, Claude refused or reached max_tokens. reply.message has the whole reply.
    Err(error) => eprintln!("No output: {error}"),
}
```

- For a stream or a batch, set `params.output_config(OutputConfig::new().format(JsonOutputFormat::for_type::<Contact>()))` and read the reply with `message.parse_output::<Contact>()`. Each `output_config()` call replaces the previous one, so set the format and the effort together.
- The API doesn't enforce number ranges or length limits in a type's schema. `parse()` checks the reply against them and reports a failure in `parsed_output`. `parse_output()` and `parse_input()` don't check them.
- The API rejects most maps, `serde_json::Value` fields and most recursive types, here and in strict tools.
