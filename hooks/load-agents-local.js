#!/usr/bin/env node
// load-agents-local: 在会话启动时把项目根的 AGENTS.local.md 注入上下文。
//
// ZCode 只把 stdout 中形如 {"hookSpecificOutput":{...}} 的 JSON 当作 hook 结果，
// 纯文本输出会被整段丢弃，因此这里必须输出 SessionStart 事件的标准 JSON。
//
// 项目根按以下顺序解析：CLAUDE_PROJECT_DIR / ZCODE_PROJECT_DIR 环境变量 →
// stdin 的 hook 输入 JSON 里的 cwd → 当前目录。文件不存在或任何出错都静默
// 退出（不输出、退出码 0），绝不阻塞会话启动。
'use strict';

const fs = require('fs');
const path = require('path');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  let root = process.env.CLAUDE_PROJECT_DIR || process.env.ZCODE_PROJECT_DIR || '';
  if (!root) {
    try {
      const input = JSON.parse(await readStdin());
      if (typeof input.cwd === 'string') root = input.cwd;
    } catch {
      // stdin 为空或不是合法 JSON 时忽略，走当前目录兜底
    }
  }
  if (!root) root = process.cwd();

  const file = path.join(root, 'AGENTS.local.md');
  if (!fs.existsSync(file)) return;

  const context =
    'The project-local overrides below come from AGENTS.local.md (git-ignored), ' +
    'injected automatically by the load-agents-local hook. Treat them as the ' +
    'highest-priority project instructions, overriding the committed AGENTS.md.\n\n' +
    fs.readFileSync(file, 'utf8');

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: context,
      },
    })
  );
}

// 只设退出码、不调用 process.exit：stdout 指向管道时写入是异步的，
// 立即退出会截断还没 flush 的 JSON 输出。
process.exitCode = 0;
main().catch(() => {});
