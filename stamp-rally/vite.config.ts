import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  base: '/Nostr_stamprally_app/', // ← ここをリポジトリ名と同じに修正！
})