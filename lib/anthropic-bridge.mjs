/**
 * The Anthropic Messages dialect, on top of WorkBuddy's OpenAI dialect.
 *
 * MiniMax Code calls a provider in the dialect its `api` field names. The
 * managed MiniMax provider speaks the Anthropic dialect, so a provider that
 * does not name one is called that way too — and an endpoint that only speaks
 * OpenAI answers 404.
 *
 * This module translates in both directions: an Anthropic request becomes the
 * OpenAI body the upstream understands, and the upstream's stream becomes the
 * Anthropic event stream the host expects.
 */

/** The text of one Anthropic content block list. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => typeof block === 'object' && block !== null && block.type === 'text')
    .map(block => block.text ?? '')
    .join('')
}

/** One Anthropic content block, as an OpenAI content part. */
function toOpenAiPart(block) {
  if (typeof block === 'string') return { type: 'text', text: block }
  if (typeof block !== 'object' || block === null) return { type: 'text', text: '' }
  if (block.type === 'text') return { type: 'text', text: block.text ?? '' }
  if (block.type === 'image' && typeof block.source === 'object' && block.source !== null) {
    const source = block.source
    if (source.type === 'base64') {
      return {
        type: 'image_url',
        image_url: { url: `data:${source.media_type ?? 'image/png'};base64,${source.data ?? ''}` },
      }
    }
    if (source.type === 'url') return { type: 'image_url', image_url: { url: source.url ?? '' } }
  }
  if (block.type === 'tool_use') {
    return { type: 'text', text: JSON.stringify(block.input ?? {}) }
  }
  if (block.type === 'tool_result') {
    return { type: 'text', text: textOf(block.content) }
  }
  return { type: 'text', text: '' }
}

/**
 * An Anthropic request, as the OpenAI body the upstream reads.
 *
 * The pieces the two dialects spell differently: the system prompt is its own
 * field in Anthropic and a message in OpenAI; tools carry their schema in
 * `input_schema` versus `parameters`; thinking becomes `reasoning_effort`.
 */
export function toOpenAiBody(body, options = {}) {
  const messages = []
  const system = typeof body.system === 'string'
    ? body.system
    : Array.isArray(body.system)
      ? textOf(body.system)
      : ''
  if (system !== '') messages.push({ role: 'system', content: system })

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof message !== 'object' || message === null) continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (typeof content === 'string') {
      messages.push({ role, content })
      continue
    }
    if (!Array.isArray(content)) {
      messages.push({ role, content: '' })
      continue
    }
    // Tool results are their own OpenAI messages.
    const toolResults = content.filter(block => typeof block === 'object' && block !== null && block.type === 'tool_result')
    // A tool use is the assistant's own call: OpenAI spells it `tool_calls`.
    const toolUses = content.filter(block => typeof block === 'object' && block !== null && block.type === 'tool_use')
    const rest = content.filter(block =>
      !(typeof block === 'object' && block !== null && (block.type === 'tool_result' || block.type === 'tool_use')))
    if (rest.length > 0) {
      // Text is joined into one string: the upstream reads plain text more
      // reliably than a list of text parts.
      const parts = rest.map(toOpenAiPart).filter(part => part.type === 'text' ? part.text !== '' : true)
      const text = parts.filter(part => part.type === 'text').map(part => part.text).join('')
      const images = parts.filter(part => part.type === 'image_url')
      if (images.length === 0) {
        messages.push({ role, content: text })
      } else {
        messages.push({ role, content: [...(text === '' ? [] : [{ type: 'text', text }]), ...images] })
      }
    } else if (role === 'assistant' && toolUses.length > 0) {
      messages.push({ role, content: '' })
    }
    if (toolUses.length > 0) {
      const last = messages[messages.length - 1]
      last.tool_calls = toolUses.map(block => ({
        id: block.id ?? '',
        type: 'function',
        function: {
          name: block.name ?? '',
          arguments: JSON.stringify(block.input ?? {}),
        },
      }))
    }
    for (const result of toolResults) {
      messages.push({
        role: 'tool',
        tool_call_id: result.tool_use_id ?? '',
        content: textOf(result.content),
      })
    }
  }

  const payload = {
    model: body.model,
    messages,
    stream: true,
  }
  if (typeof body.max_tokens === 'number' && body.max_tokens > 0) payload.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') payload.temperature = body.temperature
  if (typeof body.top_p === 'number') payload.top_p = body.top_p
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    payload.tools = body.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.input_schema ?? { type: 'object', properties: {} },
      },
    }))
  }
  if (Array.isArray(body.tool_choice) && body.tool_choice.length > 0) {
    const choice = body.tool_choice[0]
    if (choice?.type === 'auto') payload.tool_choice = 'auto'
    else if (choice?.type === 'any') payload.tool_choice = 'required'
    else if (choice?.type === 'tool') payload.tool_choice = choice.name
  }
  // Thinking becomes an effort level; the upstream validates that field.
  const effort = effortOf(body, options.defaultEffort)
  if (effort !== undefined) payload.reasoning_effort = effort
  return payload
}

/** The effort spellings the upstream accepts. */
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none']

/**
 * The effort the upstream should receive, from the host's Anthropic request.
 *
 * The host spells the chosen level in `output_config.effort` (adaptive
 * thinking) or in `thinking.effort`; `default` means "the model's own default",
 * which only the catalog knows. Without this the upstream falls back to its own
 * default and the user's choice never reaches the model.
 */
export function effortOf(body, defaultEffort) {
  const thinking = typeof body.thinking === 'object' && body.thinking !== null ? body.thinking : undefined
  if (thinking?.type === 'disabled') return undefined
  const fallback = typeof defaultEffort === 'string' && EFFORTS.includes(defaultEffort) ? defaultEffort : 'high'
  const requested = body.output_config?.effort ?? thinking?.effort
  if (typeof requested !== 'string') {
    // The host named no level. The upstream always reasons — it accepts even
    // 'none' and keeps reasoning — so the model's own default is the closest
    // thing to the user's intent, and it keeps the effort deterministic
    // instead of leaving it to the upstream.
    return fallback
  }
  if (requested === 'default') return fallback
  return EFFORTS.includes(requested) ? requested : fallback
}

/** One Anthropic SSE event. */
function event(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
}

/**
 * Turn the upstream's OpenAI stream into the Anthropic event stream.
 *
 * The upstream's frames are read as text; the answer is emitted as
 * `content_block_delta` events, and the closing frames carry the stop reason
 * and the usage.
 */
export class AnthropicStream {
  constructor(model) {
    this.model = model
    this.buffer = ''
    this.started = false
    this.textOpen = false
    this.thinkingOpen = false
    /** The content-block index each open block occupies. */
    this.nextBlockIndex = 0
    this.textIndex = 0
    /** The tool calls seen so far, keyed by their index in the upstream. */
    this.toolBlocks = new Map()
    this.stopReason = 'end_turn'
    this.usage = { input_tokens: 0, output_tokens: 0 }
  }

  /** The events for one chunk of the upstream's stream. */
  push(chunk) {
    this.buffer += chunk
    const frames = []
    let index
    while ((index = this.buffer.indexOf('\n\n')) >= 0) {
      const raw = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      frames.push(...this.frame(raw))
    }
    return frames.join('')
  }

  /** The events for one upstream frame. */
  frame(raw) {
    const line = raw.split('\n').find(entry => entry.startsWith('data: '))
    if (line === undefined) return []
    const data = line.slice(6).trim()
    if (data === '' || data === '[DONE]') return []
    let payload
    try {
      payload = JSON.parse(data)
    } catch {
      return []
    }
    const events = []
    if (!this.started) {
      this.started = true
      events.push(event('message_start', {
        message: {
          id: payload.id ?? 'msg_workbuddy',
          type: 'message',
          role: 'assistant',
          content: [],
          model: payload.model ?? this.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }))
    }
    const choice = payload.choices?.[0]
    const delta = choice?.delta ?? {}

    // Tool calls are the answer the host acts on: they must survive the
    // translation, or the model can only narrate a call it never made.
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (typeof call !== 'object' || call === null) continue
      const key = call.index ?? 0
      let block = this.toolBlocks.get(key)
      if (block === undefined) {
        block = {
          index: this.nextBlockIndex,
          id: call.id ?? `toolu_workbuddy_${key}`,
          name: call.function?.name ?? '',
        }
        this.nextBlockIndex += 1
        this.toolBlocks.set(key, block)
        events.push(event('content_block_start', {
          index: block.index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        }))
      }
      const arguments_ = call.function?.arguments
      if (typeof arguments_ === 'string' && arguments_ !== '') {
        events.push(event('content_block_delta', {
          index: block.index,
          delta: { type: 'input_json_delta', partial_json: arguments_ },
        }))
      }
    }

    const reasoning = delta.reasoning_content
    if (typeof reasoning === 'string' && reasoning !== '') {
      if (!this.thinkingOpen) {
        this.thinkingOpen = true
        this.thinkingIndex = this.nextBlockIndex
        this.nextBlockIndex += 1
        events.push(event('content_block_start', {
          index: this.thinkingIndex,
          content_block: { type: 'thinking', thinking: '' },
        }))
      }
      events.push(event('content_block_delta', {
        index: this.thinkingIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }))
    }
    const content = delta.content
    if (typeof content === 'string' && content !== '') {
      if (!this.textOpen) {
        this.textOpen = true
        this.textIndex = this.nextBlockIndex
        this.nextBlockIndex += 1
        events.push(event('content_block_start', { index: this.textIndex, content_block: { type: 'text', text: '' } }))
      }
      events.push(event('content_block_delta', { index: this.textIndex, delta: { type: 'text_delta', text: content } }))
    }
    if (choice?.finish_reason) {
      this.stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use' : choice.finish_reason
    }
    if (payload.usage) {
      this.usage = {
        input_tokens: payload.usage.prompt_tokens ?? this.usage.input_tokens,
        output_tokens: payload.usage.completion_tokens ?? this.usage.output_tokens,
      }
    }
    return events
  }

  /** The closing events. */
  end() {
    if (!this.started) {
      this.started = true
      return event('message_start', {
        message: {
          id: 'msg_workbuddy',
          type: 'message',
          role: 'assistant',
          content: [],
          model: this.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })
    }
    const events = []
    if (this.thinkingOpen) events.push(event('content_block_stop', { index: this.thinkingIndex }))
    if (this.textOpen) events.push(event('content_block_stop', { index: this.textIndex }))
    for (const block of this.toolBlocks.values()) {
      events.push(event('content_block_stop', { index: block.index }))
    }
    events.push(event('message_delta', {
      delta: {
        stop_reason: this.toolBlocks.size > 0 ? 'tool_use' : this.stopReason,
        stop_sequence: null,
      },
      usage: { output_tokens: this.usage.output_tokens },
    }))
    events.push(event('message_stop', {}))
    return events.join('')
  }
}

/**
 * The Anthropic stop reason for an OpenAI finish reason.
 *
 * Anthropic spells the end of a normal answer `end_turn`; OpenAI says
 * `stop`, which is not a valid Anthropic stop reason.
 */
export function stopReasonOf(finishReason) {
  if (finishReason === 'tool_calls') return 'tool_use'
  if (finishReason === 'length') return 'max_tokens'
  if (finishReason === 'stop' || finishReason === undefined || finishReason === null) return 'end_turn'
  return 'end_turn'
}

/** A whole (non-streaming) Anthropic answer, from the upstream's JSON body. */
export function toAnthropicMessage(body, model) {
  const choice = body?.choices?.[0]
  const content = choice?.message?.content ?? ''
  const usage = body?.usage ?? {}
  const blocks = []
  if (typeof content === 'string' && content !== '') blocks.push({ type: 'text', text: content })
  for (const call of choice?.message?.tool_calls ?? []) {
    let input = {}
    try {
      input = JSON.parse(call.function?.arguments ?? '{}')
    } catch {
      input = {}
    }
    blocks.push({
      type: 'tool_use',
      id: call.id ?? '',
      name: call.function?.name ?? '',
      input,
    })
  }
  return {
    id: body?.id ?? 'msg_workbuddy',
    type: 'message',
    role: 'assistant',
    model: body?.model ?? model,
    content: blocks,
    stop_reason: blocks.some(block => block.type === 'tool_use') ? 'tool_use' : stopReasonOf(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  }
}
