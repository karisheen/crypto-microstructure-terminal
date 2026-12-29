import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

function preserveLucideClientDirective(): Plugin {
  return {
    name: 'preserve-lucide-client-directive',
    apply: (config, { command }) => command === 'build' && !config.build?.ssr,
    enforce: 'pre',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').includes('/node_modules/lucide-react/dist/esm/')
        || !code.includes('use client')) return null;
      let transformed = code;
      let hasClientDirective = false;
      for (const statement of this.parse(code).body) {
        if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'Literal'
          || typeof statement.expression.value !== 'string') break;
        if (statement.expression.value !== 'use client') continue;
        // Hoist only actual prologue directives; preserve all source offsets.
        transformed = transformed.slice(0, statement.start)
          + transformed.slice(statement.start, statement.end).replace(/[^\r\n]/g, ' ')
          + transformed.slice(statement.end);
        hasClientDirective = true;
      }
      return hasClientDirective
        ? { code: transformed, map: null, meta: { lucideClientDirective: true } }
        : null;
    },
    banner(chunk) {
      // Rollup cannot retain module directives itself. Restore them at the
      // emitting chunk's boundary, before imports and executable statements.
      return Object.keys(chunk.modules).some(id => this.getModuleInfo(id)?.meta.lucideClientDirective === true)
        ? "'use client';"
        : '';
    },
  };
}

export default defineConfig({
  plugins: [preserveLucideClientDirective()],
  resolve: { alias: { '@': new URL('./src/orderflow', import.meta.url).pathname } },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8000', ws: true },
      '/health': { target: 'http://127.0.0.1:8000' },
    },
  },
  build: { target: 'es2022', sourcemap: false },
});
