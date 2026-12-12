import type { ExtensionContext, Json, Register } from '@minimax/mcode-plugin-extension';
import { Box, Button, Input, Link, Select, Spinner, Switch, Tag, Text } from '@minimax/mcode-plugin-extension/ui';

export { state } from './state';

/**
 * The WorkBuddy panel.
 *
 * A band above the message box shows the balance and the check-in state at a
 * glance; the panel behind it holds everything that needs a decision: the
 * account, the model switches, the reasoning-effort detections and the daily
 * check-in.
 *
 * Every action goes through the package's own MCP server, which owns the
 * credential and the shared state the model access extension reads.
 */

const SERVER = 'workbuddy';

const PROVIDERS = [
  { value: 'workbuddy', label: 'WorkBuddy（国内版）' },
  { value: 'workbuddy-ai', label: 'WorkBuddy AI（国际版）' },
];

/** Call one tool of the package's MCP server and read its answer. */
async function call(ctx: ExtensionContext, tool: string, args: Json): Promise<any> {
  const result = await ctx.mcp.call(SERVER, tool, args);
  const entry = result.content?.find(item => item.type === 'text');
  const text = typeof entry?.text === 'string' ? entry.text : '';
  if (result.isError === true) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A moment as `MM-DD HH:mm`. */
function fmtTime(ms: number): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A number, rounded. */
function fmtNumber(value: number | undefined | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

/** The status of one check-in, as a tag. */
function checkinTag(status: string | undefined) {
  if (status === 'claimed') return Tag({ label: '已签到', tone: 'success' });
  if (status === 'already-claimed') return Tag({ label: '今日已签', tone: 'secondary' });
  if (status === 'no-campaign') return Tag({ label: '无活动', tone: 'warning' });
  if (status === 'error') return Tag({ label: '签到失败', tone: 'danger' });
  return Tag({ label: '待签到', tone: 'secondary' });
}

/** Load everything the panel draws from the server. */
async function load(ctx: ExtensionContext): Promise<void> {
  const providerId = ctx.state.get('providerId');
  const [status, models, log] = await Promise.all([
    call(ctx, 'status', { providerId }),
    call(ctx, 'models', { providerId }),
    call(ctx, 'checkin_log', { providerId, limit: 20 }),
  ]);
  await ctx.state.set('status', status);
  await ctx.state.set('models', models?.models ?? []);
  await ctx.state.set('log', log?.entries ?? []);
}

/** Run an action, report what happened and refresh the panel. */
async function act(ctx: ExtensionContext, label: string, run: () => Promise<string>): Promise<void> {
  await ctx.state.set('busy', label);
  await ctx.state.set('message', '');
  try {
    const message = await run();
    await ctx.state.set('message', message);
    await ctx.ui.toast(message, { tone: 'secondary' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.state.set('message', message);
    await ctx.ui.toast(message, { tone: 'danger' });
  } finally {
    await ctx.state.set('busy', '');
    await load(ctx);
  }
}

export const register: Register = (on) => {
  on('session.start', async (ctx) => {
    try {
      await ctx.command.register({ name: 'workbuddy', description: '打开 WorkBuddy 面板' });
    } catch {
      // Another plugin may hold the name; the panel is still reachable from
      // the band.
    }
    await load(ctx);
  });

  on('command.run', { command: 'workbuddy' }, async (ctx) => {
    await ctx.ui.open({ id: 'workbuddy', title: 'WorkBuddy' });
    return { text: 'WorkBuddy 面板已打开。' };
  });

  // The band above the message box: the balance and the check-in state.
  on('ui.render', { site: 'above-prompt' }, (ctx) => {
    const status = ctx.state.get('status');
    const signedIn = status?.signedIn === true;
    const busy = ctx.state.get('busy');
    return Box({
      direction: 'row',
      gap: '2',
      align: 'center',
      children: [
        Tag({ label: 'WorkBuddy', tone: signedIn ? 'success' : 'secondary' }),
        Text({
          size: 'sm',
          children: signedIn
            ? `剩余 ${fmtNumber(status?.credits?.total)} 积分`
            : '未登录',
        }),
        signedIn ? checkinTag(status?.checkin?.today) : undefined,
        busy ? Spinner({ label: busy }) : undefined,
        Button({
          key: 'open-workbuddy',
          label: '管理',
          icon: 'settings',
          onPress: async () => {
            await ctx.ui.open({ id: 'workbuddy', title: 'WorkBuddy' });
          },
        }),
      ],
    });
  });

  // The panel: everything that needs a decision.
  on('ui.render', { site: 'pane', id: 'workbuddy' }, async (ctx, event, next) => {
    const status = ctx.state.get('status');
    const models = ctx.state.get('models') ?? [];
    const log = ctx.state.get('log') ?? [];
    const filter = ctx.state.get('filter');
    const busy = ctx.state.get('busy');
    const message = ctx.state.get('message');
    const signin = ctx.state.get('signin');
    const paste = ctx.state.get('paste');
    const providerId = ctx.state.get('providerId');
    const signedIn = status?.signedIn === true;

    const needle = filter.trim().toLowerCase();
    const visible = models.filter((model: any) =>
      needle === '' ||
      String(model.name).toLowerCase().includes(needle) ||
      String(model.id).toLowerCase().includes(needle));

    const account = Box({
      direction: 'column',
      gap: '2',
      padding: '3',
      radius: 'md',
      border: true,
      children: [
        Box({
          direction: 'row',
          gap: '2',
          align: 'center',
          children: [
            Text({ weight: 'semibold', children: 'WorkBuddy' }),
            Select({
              value: providerId,
              options: PROVIDERS,
              onSelect: async (value: string) => {
                await ctx.state.set('providerId', value);
                await load(ctx);
              },
            }),
            Button({
              key: 'refresh',
              label: '刷新',
              icon: 'refresh',
              onPress: async () => {
                await act(ctx, '刷新中', async () => '已刷新。');
              },
            }),
          ],
        }),
        signedIn
          ? Box({
              direction: 'column',
              gap: '1',
              children: [
                Text({ size: 'sm', children: `账号：${status?.nickname || status?.uid || '（未提供昵称）'}` }),
                Text({ size: 'sm', children: `域名：${status?.domain || '—'}　令牌到期：${fmtTime(status?.expiresAt)}` }),
                Text({
                  size: 'sm',
                  children: status?.credits
                    ? `剩余积分：${fmtNumber(status.credits.total)}${status.credits.unlimited ? '（无上限）' : ''}`
                    : `剩余积分：读取失败${status?.creditsError ? `（${status.creditsError}）` : ''}`,
                }),
                ...(status?.credits?.packages ?? []).map((pack: any) =>
                  Text({
                    size: 'sm',
                    tone: 'secondary',
                    children: `${pack.name}：剩余 ${fmtNumber(pack.remain)} / ${fmtNumber(pack.size)}${pack.endTime ? `　到期 ${pack.endTime}` : ''}`,
                  })),
              ],
            })
          : Box({
              direction: 'column',
              gap: '2',
              children: [
                Text({ size: 'sm', children: '尚未登录。在「Agent → 模型接入」里登录也可以，但在这里登录后模型开关与自动签到同样可用。' }),
                Button({
                  key: 'signin-browser',
                  label: '浏览器登录',
                  icon: 'link',
                  disabled: signin !== null,
                  onPress: async () => {
                    await act(ctx, '登录中', async () => {
                      const result = await call(ctx, 'signin_start', { providerId });
                      await ctx.state.set('signin', { url: result.authUrl, state: result.state });
                      return '请在浏览器里完成授权，然后点「我已完成授权」。';
                    });
                  },
                }),
                signin
                  ? Box({
                      direction: 'column',
                      gap: '2',
                      children: [
                        Link({ href: signin.url, label: '打开授权页面' }),
                        Button({
                          key: 'signin-finish',
                          label: '我已完成授权',
                          icon: 'check',
                          onPress: async () => {
                            await act(ctx, '登录中', async () => {
                              const result = await call(ctx, 'signin_finish', { providerId, state: signin.state });
                              if (result?.state === 'pending') return '授权还没完成，请稍后再试。';
                              await ctx.state.set('signin', null);
                              return '登录成功。';
                            });
                          },
                        }),
                      ],
                    })
                  : undefined,
                Input({
                  value: paste,
                  label: '或粘贴 workbuddy.json',
                  placeholder: '{"auth":{"accessToken":"…","refreshToken":"…"}}',
                  rows: 3,
                  onInput: async (value: string) => {
                    await ctx.state.set('paste', value);
                  },
                }),
                Button({
                  key: 'signin-import',
                  label: '导入凭据',
                  icon: 'check',
                  disabled: paste.trim() === '',
                  onPress: async () => {
                    await act(ctx, '导入中', async () => {
                      await call(ctx, 'signin_import', { providerId, document: paste });
                      await ctx.state.set('paste', '');
                      return '凭据已导入。';
                    });
                  },
                }),
              ],
            }),
        signedIn
          ? Button({
              key: 'logout',
              label: '退出登录',
              icon: 'trash',
              variant: 'plain',
              onPress: async () => {
                await act(ctx, '退出中', async () => {
                  await call(ctx, 'logout', { providerId });
                  return '已退出登录。';
                });
              },
            })
          : undefined,
      ],
    });

    const modelRows = visible.map((model: any) =>
      Box({
        direction: 'row',
        gap: '2',
        align: 'center',
        children: [
          Switch({
            checked: model.enabled === true,
            onChange: async (checked: boolean) => {
              await act(ctx, '保存中', async () => {
                await call(ctx, 'set_model_enabled', { providerId, modelId: model.id, enabled: checked });
                return `${model.name} 已${checked ? '启用' : '关闭'}。`;
              });
            },
          }),
          Box({
            direction: 'column',
            grow: true,
            children: [
              Text({ size: 'sm', children: model.name }),
              Text({
                size: 'xs',
                tone: 'tertiary',
                children: [
                  model.creditMultiplier === null ? '倍率未知' : `x${model.creditMultiplier}`,
                  `　上下文 ${fmtNumber(model.contextWindow)}`,
                  model.image ? '　支持图片' : '',
                  model.reasoning?.length ? `　档位 ${model.reasoning.join('/')}` : '',
                ].join(''),
              }),
            ],
          }),
          model.probe?.state === 'validating'
            ? Tag({ label: `已验证 ${model.probe.efforts.join('/')}`, tone: 'success' })
            : model.probe?.state === 'non-validating'
              ? Tag({ label: '不校验档位', tone: 'secondary' })
              : model.probe?.state === 'unknown'
                ? Tag({ label: '检测未决', tone: 'warning' })
                : undefined,
          Button({
            key: `probe-${model.id}`,
            label: '检测档位',
            icon: 'play',
            disabled: (model.reasoning?.length ?? 0) > 0,
            onPress: async () => {
              await act(ctx, '检测中', async () => {
                const result = await call(ctx, 'probe_effort', { providerId, modelId: model.id });
                if (result?.state === 'unavailable') return `检测未完成：${result.reason}`;
                if (result.validation === 'validating') {
                  return `${model.name} 可用档位：${result.efforts.join('/')}`;
                }
                return `${model.name} 的上游不校验档位参数。`;
              });
            },
          }),
        ],
      }));

    const modelPanel = Box({
      direction: 'column',
      gap: '2',
      padding: '3',
      radius: 'md',
      border: true,
      children: [
        Box({
          direction: 'row',
          gap: '2',
          align: 'center',
          children: [
            Text({ weight: 'semibold', children: '模型' }),
            Input({
              value: filter,
              placeholder: '搜索模型名称或 ID',
              onInput: async (value: string) => {
                await ctx.state.set('filter', value);
              },
            }),
            Button({
              key: 'models-on',
              label: '全部启用',
              onPress: async () => {
                await act(ctx, '保存中', async () => {
                  await call(ctx, 'set_models_enabled', { providerId, enabled: true });
                  return '已启用全部模型。';
                });
              },
            }),
            Button({
              key: 'models-off',
              label: '全部关闭',
              onPress: async () => {
                await act(ctx, '保存中', async () => {
                  await call(ctx, 'set_models_enabled', { providerId, enabled: false });
                  return '已关闭全部模型。';
                });
              },
            }),
            Button({
              key: 'probe-all',
              label: '批量检测',
              icon: 'play',
              onPress: async () => {
                await act(ctx, '检测中', async () => {
                  const result = await call(ctx, 'probe_all', { providerId });
                  const count = result?.results?.length ?? 0;
                  return `检测完成，共 ${count} 个模型。`;
                });
              },
            }),
          ],
        }),
        ...(models.length === 0
          ? [Text({ size: 'sm', tone: 'tertiary', children: '没有匹配的模型。' })]
          : modelRows),
      ],
    });

    const checkin = Box({
      direction: 'column',
      gap: '2',
      padding: '3',
      radius: 'md',
      border: true,
      children: [
        Box({
          direction: 'row',
          gap: '2',
          align: 'center',
          children: [
            Text({ weight: 'semibold', children: '每日签到' }),
            Text({ size: 'sm', children: '自动签到' }),
            Switch({
              checked: status?.checkin?.enabled !== false,
              onChange: async (checked: boolean) => {
                await act(ctx, '保存中', async () => {
                  await call(ctx, 'checkin_settings', { enabled: checked });
                  return checked ? '已开启每日自动签到。' : '已关闭每日自动签到。';
                });
              },
            }),
            Text({ size: 'sm', children: '签到时刻（UTC+8）' }),
            Select({
              value: String(status?.checkin?.hour ?? 10),
              options: Array.from({ length: 24 }, (_, hour) => ({
                value: String(hour),
                label: `${String(hour).padStart(2, '0')}:00`,
              })),
              onSelect: async (value: string) => {
                await act(ctx, '保存中', async () => {
                  await call(ctx, 'checkin_settings', { hour: Number(value) });
                  return `签到时刻已改为 ${value}:00。`;
                });
              },
            }),
            Button({
              key: 'checkin-now',
              label: '立即签到',
              icon: 'check',
              onPress: async () => {
                await act(ctx, '签到中', async () => {
                  const result = await call(ctx, 'checkin_now', { providerId });
                  if (result?.status === 'claimed') return `签到成功，获得 ${fmtNumber(result.amount)} 积分。`;
                  if (result?.status === 'already-claimed') return '今天已经签过到了。';
                  if (result?.status === 'no-campaign') return '当前没有签到活动。';
                  return `签到未完成：${result?.message ?? '未知原因'}`;
                });
              },
            }),
            checkinTag(status?.checkin?.today),
          ],
        }),
        ...(log.length === 0
          ? [Text({ size: 'sm', tone: 'tertiary', children: '还没有签到记录。' })]
          : log.slice(0, 10).map((entry: any) =>
            Text({
              size: 'xs',
              tone: 'secondary',
              children: `${entry.date}　${entry.status}${entry.amount ? `　+${fmtNumber(entry.amount)}` : ''}${entry.message ? `　${entry.message}` : ''}`,
            }))),
      ],
    });

    const base = await next();
    return Box({
      direction: 'column',
      gap: '3',
      padding: '3',
      children: [
        account,
        signedIn ? modelPanel : undefined,
        signedIn ? checkin : undefined,
        message ? Text({ size: 'sm', tone: 'secondary', children: message }) : undefined,
        busy ? Spinner({ label: busy }) : undefined,
        base,
      ],
    });
  });
};
