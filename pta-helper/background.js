/* PTA 刷题助手 - background (MV3 service worker)
 * 职责：
 *   1) 点扩展图标 / 快捷键 -> 通知当前页切换面板
 *   2) 代理 DeepSeek 请求（放后台发可以避开页面 CSP 与跨域限制）
 */
'use strict';

const DEFAULT_BASE = 'https://api.deepseek.com';

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' });
  } catch (e) {
    // 当前页不是 pintia.cn，content script 没注入
  }
});

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (cmd) => {
    if (cmd !== 'toggle-panel') return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }).catch(() => {});
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'DEEPSEEK') return;
  callDeepSeek(msg).then(
    (data) => sendResponse({ data }),
    (err) => sendResponse({ error: (err && err.message) || String(err) })
  );
  return true; // 异步
});

function buildMessages(kind, payload) {
  if (kind === 'choice') {
    return [
      {
        role: 'system',
        content:
          '你是《C 语言程序设计》课程的答题助手。阅读题干与选项，判断唯一正确选项。' +
          '只输出一行严格 JSON：{"answer":"A","reason":"不超过40字"}，不要 markdown 代码块，不要多余文字。answer 必须是单个大写字母。'
      },
      { role: 'user', content: String(payload) }
    ];
  }
  return [
    {
      role: 'system',
      content:
        '你是《C 语言程序设计》课程的编程助手。根据题目要求写出完整、可直接编译运行的 C 代码。' +
        '只输出代码本身，不要 markdown 代码块标记，不要任何解释文字。注意边界情况与输入输出格式严格一致。'
    },
    { role: 'user', content: String(payload) }
  ];
}

async function callDeepSeek(msg) {
  const cfg = await chrome.storage.local.get({
    apiKey: '',
    model: 'deepseek-chat',
    baseUrl: DEFAULT_BASE
  });

  if (!cfg.apiKey) {
    throw new Error('还没填写 DeepSeek API Key（面板 → 设置）');
  }

  const base = (cfg.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  let res;
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model || 'deepseek-chat',
        messages: buildMessages(msg.kind, msg.payload),
        temperature: msg.kind === 'choice' ? 0 : 0.2,
        max_tokens: 2000,
        stream: false
      })
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? '请求超时（60s）' : '网络错误：' + e.message);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch (_) {}
    if (res.status === 401) throw new Error('API Key 无效（401）');
    if (res.status === 402) throw new Error('账户余额不足（402）');
    if (res.status === 429) throw new Error('请求过于频繁（429），稍等再试');
    throw new Error('DeepSeek ' + res.status + '：' + body.slice(0, 160));
  }

  const json = await res.json();
  const content = json && json.choices && json.choices[0] && json.choices[0].message
    ? json.choices[0].message.content
    : '';
  if (!content) throw new Error('DeepSeek 返回内容为空');
  return content.trim();
}
