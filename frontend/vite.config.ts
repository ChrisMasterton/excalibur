import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5200,
  },
  optimizeDeps: {
    // These are only reached through dynamic imports (the assistant's layout and
    // provider adapter), which the dev server's start-up scan does not follow.
    // Met later, each one makes Vite re-optimise and reload the page mid-session.
    include: ['@dagrejs/dagre', 'openai'],
  },
})
