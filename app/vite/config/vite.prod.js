const path = require('path');

module.exports = {
  base: '/dist/prod/',
  build: {
    outDir: path.resolve(process.cwd(), 'app/public/dist/prod'),
    rollupOptions: {
      output: {
        entryFileNames: 'js/[name]-[hash].js',
        chunkFileNames: 'js/[name]-[hash].js',
        assetFileNames(assetInfo) {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) {
            return 'css/[name]-[hash][extname]';
          }

          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
  esbuild: {
    drop: ['console', 'debugger'],
  },
};
