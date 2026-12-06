import { buildServer } from '../server.mjs';
import { createZhihuProvider } from '../src/zhihu.mjs';

const modelScope = process.argv.includes('--modelscope');
const aiWorks = !modelScope && (process.env.HOST === '0.0.0.0' || process.argv.includes('--aiworks'));
const port = Number(process.env.PORT || (modelScope ? 7860 : aiWorks ? 9000 : 4318));
const host = modelScope || aiWorks ? '0.0.0.0' : '127.0.0.1';
const shutdown = new AbortController();
const server = buildServer(createZhihuProvider({ signal: shutdown.signal }), { aiWorks, modelScope });

function stop() {
  shutdown.abort();
  server.close();
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。` : '服务启动失败。');
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`知乎搜索 + 知乎直答  http://${host}:${server.address().port}/`);
});
