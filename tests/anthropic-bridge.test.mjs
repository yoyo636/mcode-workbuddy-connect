import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AnthropicStream, toAnthropicMessage, toOpenAiBody } from '../lib/anthropic-bridge.mjs'

describe('the Anthropic request bridge', () => {
  it('turns the system prompt into a message', () => {
    const body = toOpenAiBody({
      model: 'glm-5.4',
      system: '你是助手',
      messages: [{ role: 'user', content: '你好' }],
    })
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages[0].content, '你是助手')
    assert.equal(body.messages[1].role, 'user')
    assert.equal(body.messages[1].content, '你好')
    assert.equal(body.stream, true)
  })

  it('joins text blocks of one message', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: '一' }, { type: 'text', text: '二' }] }],
    })
    assert.equal(body.messages[0].content, '一二')
  })

  it('maps an image block to the OpenAI shape', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
      }],
    })
    const parts = body.messages[0].content
    assert.equal(parts[0].type, 'image_url')
    assert.equal(parts[0].image_url.url, 'data:image/png;base64,AAAA')
  })

  it('maps a tool result to its own tool message', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '结果' }] }],
      }],
    })
    assert.equal(body.messages[0].role, 'tool')
    assert.equal(body.messages[0].tool_call_id, 't1')
    assert.equal(body.messages[0].content, '结果')
  })

  it('maps tools and the tool choice', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      tools: [{ name: 'read', description: 'd', input_schema: { type: 'object' } }],
      tool_choice: [{ type: 'tool', name: 'read' }],
    })
    assert.equal(body.tools[0].type, 'function')
    assert.equal(body.tools[0].function.name, 'read')
    assert.deepEqual(body.tools[0].function.parameters, { type: 'object' })
    assert.equal(body.tool_choice, 'read')
  })

  it('turns enabled thinking into an effort level', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
    })
    assert.equal(body.reasoning_effort, 'high')
  })
})

describe('the Anthropic event bridge', () => {
  it('opens the message and streams the answer', () => {
    const bridge = new AnthropicStream('glm-5.4')
    const opened = bridge.push('data: {"id":"1","model":"glm-5.4","choices":[{"delta":{"content":"你好"}}]}\n\n')
    assert.match(opened, /event: message_start/)
    assert.match(opened, /event: content_block_start/)
    assert.match(opened, /"text":"你好"/)

    const closed = bridge.end()
    assert.match(closed, /event: content_block_stop/)
    assert.match(closed, /event: message_delta/)
    assert.match(closed, /event: message_stop/)
  })

  it('carries the reasoning as thinking deltas', () => {
    const bridge = new AnthropicStream('m')
    const events = bridge.push('data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n')
    assert.match(events, /"type":"thinking_delta"/)
  })

  it('ignores frames it cannot read', () => {
    const bridge = new AnthropicStream('m')
    assert.equal(bridge.push(': ping\n\n'), '')
    assert.equal(bridge.push('data: not json\n\n'), '')
  })

  it('assembles a whole message for a non-streaming answer', () => {
    const message = toAnthropicMessage({
      id: 'x',
      model: 'm',
      choices: [{ message: { content: '答案' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 34 },
    }, 'm')
    assert.equal(message.content[0].text, '答案')
    assert.equal(message.stop_reason, 'end_turn')
    assert.equal(message.usage.input_tokens, 12)
    assert.equal(message.usage.output_tokens, 34)
  })
})

describe('tool calls', () => {
  it('turns an assistant tool use back into an OpenAI tool call', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_goal', input: { a: 1 } }],
      }],
    })
    assert.equal(body.messages[0].role, 'assistant')
    assert.equal(body.messages[0].tool_calls[0].id, 'toolu_1')
    assert.equal(body.messages[0].tool_calls[0].function.name, 'get_goal')
    assert.equal(body.messages[0].tool_calls[0].function.arguments, '{"a":1}')
  })

  it('keeps the text of an assistant message that also called a tool', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{
        role: 'assistant',
        content: [
          { type: 'text', text: '我看一下' },
          { type: 'tool_use', id: 'toolu_2', name: 'get_goal', input: {} },
        ],
      }],
    })
    assert.equal(body.messages[0].content, '我看一下')
    assert.equal(body.messages[0].tool_calls[0].function.name, 'get_goal')
  })

  it('turns the upstream tool call into Anthropic tool use blocks', () => {
    const bridge = new AnthropicStream('m')
    const events = bridge.push('data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_goal","arguments":"{}"},"index":0}]}}]}\n\n')
    assert.match(events, /"type":"tool_use"/)
    assert.match(events, /"name":"get_goal"/)
    assert.match(events, /input_json_delta/)
    const closed = bridge.end()
    assert.match(closed, /event: content_block_stop/)
    assert.match(closed, /"stop_reason":"tool_use"/)
  })

  it('joins the arguments of a tool call that arrives in pieces', () => {
    const bridge = new AnthropicStream('m')
    bridge.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","type":"function","function":{"name":"f","arguments":"{\\"a\\":"}}]}}]}\n\n')
    const events = bridge.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}\n\n')
    assert.match(events, /input_json_delta/)
    assert.match(events, /1\}/)
  })

  it('carries tool calls into a whole message', () => {
    const message = toAnthropicMessage({
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'get_goal', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }],
    }, 'm')
    assert.equal(message.content[0].type, 'tool_use')
    assert.equal(message.content[0].name, 'get_goal')
    assert.deepEqual(message.content[0].input, { a: 1 })
    assert.equal(message.stop_reason, 'tool_use')
  })
})

describe('the effort the host asks for', () => {
  it('reads the adaptive effort the host sends', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    })
    assert.equal(body.reasoning_effort, 'xhigh')
  })

  it('turns the host default into the model default', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'default' },
    }, { defaultEffort: 'high' })
    assert.equal(body.reasoning_effort, 'high')
  })

  it('leaves the request alone when thinking is off', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'disabled' },
      output_config: { effort: 'high' },
    })
    assert.equal('reasoning_effort' in body, false)
  })

  it('falls back to the model default when the host names no level', () => {
    const body = toOpenAiBody({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, { defaultEffort: 'high' })
    assert.equal(body.reasoning_effort, 'high')
  })

  it('falls back to the model default for an unknown level', () => {
    const body = toOpenAiBody({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      output_config: { effort: 'turbo' },
    }, { defaultEffort: 'medium' })
    assert.equal(body.reasoning_effort, 'medium')
  })
})
