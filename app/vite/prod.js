const { baseConfig } = require('./config/vite.base');
const prodConfig = require('./config/vite.prod');

module.exports = async () => {
  const vite = await import('vite');
  const config = vite.mergeConfig(baseConfig, prodConfig);
  const result = await vite.build(config);

  const { gzipSync } = require('node:zlib');
  for (const { output } of [result].flat()) {
    const chunks = new Map(output.filter(item => item.type === 'chunk')
      .map(chunk => [chunk.fileName, chunk]));
    for (const entry of chunks.values()) {
      if (!entry.isEntry) continue;
      const files = new Set([entry.fileName]);
      let bytes = 0;
      for (const name of files) {
        const chunk = chunks.get(name);
        if (!chunk) continue;
        bytes += gzipSync(chunk.code).length;
        chunk.imports.forEach(dep => files.add(dep));
      }
      console.log(`[static JS] ${entry.name}: ${bytes} bytes gzip`);
    }
  }

  return result;
};
