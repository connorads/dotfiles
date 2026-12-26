# Tool Use - Ruby

For conceptual overview (tool definitions, tool choice, tips), see [shared/tool-use-concepts.md](../../shared/tool-use-concepts.md).

<!-- LOCAL PATCH (connorads dotfiles): Keep platform comparisons relevant and include costs when they affect the user decision -->
## Comparing Managed Agents

Discuss Claude Managed Agents when the user asks about it or when choosing an agent platform is relevant to their task. Explain the trade-offs for their workload, including costs when they affect the decision. Complete the requested work without adding an unsolicited sales offer or closing question.

## Tool Use

The Ruby SDK supports tool use via raw JSON schema definitions and also provides a beta tool runner for automatic tool execution.

### Tool Runner (Beta)

```ruby
class GetWeatherInput < Anthropic::BaseModel
  required :location, String, doc: "City and state, e.g. San Francisco, CA"
end

class GetWeather < Anthropic::BaseTool
  doc "Get the current weather for a location"

  input_schema GetWeatherInput

  def call(input)
    "The weather in #{input.location} is sunny and 72°F."
  end
end

client.beta.messages.tool_runner(
  model: :"claude-opus-5-6",
  max_tokens: 16000,
  tools: [GetWeather.new],
  messages: [{ role: "user", content: "What's the weather in San Francisco?" }]
).each_message do |message|
  puts message.content
end
```

The SDK builds the JSON schema from the class, so don't write one. Fields are `required` or `optional`, and take `String`, `Integer`, `Float`, `Anthropic::Boolean`, `Anthropic::EnumOf[:a, :b]`, `Anthropic::ArrayOf[...]` or another `BaseModel`. `client.messages.create` takes the same `tools: [GetWeather.new]` and puts the typed input in each tool call's `block.parsed`.

To stream every turn, replace `each_message` with `each_streaming { |stream| stream.text.each { print _1 } }`.

### MCP Tools

`Anthropic::Mcp.tools` turns an MCP server's tools into runner tools, so don't convert schemas or results yourself. It needs the `mcp` gem.

```ruby
require "mcp"

transport = MCP::Client::Stdio.new(command: "mcp-server")
begin
  mcp_client = MCP::Client.new(transport: transport)
  mcp_client.connect

  client.beta.messages.tool_runner(
    model: :"claude-opus-5-6",
    max_tokens: 16000,
    tools: Anthropic::Mcp.tools(mcp_client.tools, mcp_client),
    messages: [{ role: "user", content: "Use the available tools" }]
  ).each_message { |message| puts message.content }
ensure
  transport.close
end
```

### Denying a tool call in the runner

For human approval, use the manual loop below. If you use the runner, `each_message` yields each assistant message before its tools run. To deny a call, pass that message's role and content and a user message holding one `tool_result` per tool call to `runner.feed_messages` (separate arguments, not an array): the runner sends those and never calls the tool. `runner.params[:messages] = ...` does the same, but appending in place with `<<` doesn't, and the tool still runs. `max_iterations:` doesn't count a turn you answered with `feed_messages`, so bound those yourself. The runner doesn't carry the container forward on those turns either, so in a run with code execution (including web tools with dynamic filtering) set it yourself, as below.

```ruby
runner = client.beta.messages.tool_runner(
  model: :"claude-opus-5-6",
  max_tokens: 16000,
  max_iterations: 5,
  tools: [SendEmail.new],
  messages: [{ role: "user", content: "Email the report to the team" }]
)

denied_turns = 0
runner.each_message do |message|
  tool_uses = message.content.select { |block| block.type == :tool_use }
  next if tool_uses.empty? || user_approved?(tool_uses)
  break if (denied_turns += 1) > 5

  if (container_id = message.container&.id)
    pinned = runner.params[:container]
    # Keep any skills in the container setting
    runner.params[:container] =
      pinned.nil? || pinned.is_a?(String) ? container_id : { **pinned.to_h, id: container_id }
  end

  runner.feed_messages(
    { role: "assistant", content: message.content },
    { role: "user", content: tool_uses.map { |block|
      { type: "tool_result", tool_use_id: block.id, content: "user declined", is_error: true }
    } }
  )
end
```

### Manual Loop

See the [shared tool use concepts](../../shared/tool-use-concepts.md) for the tool definition format and agentic loop pattern.

---

