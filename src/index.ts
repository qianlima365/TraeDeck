#!/usr/bin/env node
import { startApp } from './app.js';
import { stateDir } from './config.js';

async function main(): Promise<void> {
  console.log(`令牌文件：${stateDir()}/token（请勿泄露）`);

  const app = await startApp();

  console.log(`TraeDeck 正在监听：${app.server.url}`);
  console.log('请运行 `traedeck pair` 获取配对二维码，再用手机完成配对。');

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`\n收到 ${signal}，正在停止 TraeDeck...`);
    try {
      await app.stop();
      process.exit(0);
    } catch (error) {
      console.error(`停止失败：${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error: unknown) => {
  console.error(`TraeDeck 启动失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
