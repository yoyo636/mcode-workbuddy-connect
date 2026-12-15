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
