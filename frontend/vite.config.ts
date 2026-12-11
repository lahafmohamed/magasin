import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        // Quatre paquets nommés ; le reste des dépendances suit les pages qui les
        // importent (Rollup les range lui-même). L'ancien « vendor » fourre-tout
        // était chargé avant toute route : xlsx, graphiques et calendrier compris.
        // `node scripts/mesure-bundle.mjs` après le build donne le poids du
        // premier affichage.
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          const chemin = id.replace(/\\/g, '/');

          // Socle : chargé par toutes les pages (clsx et tailwind-merge : `cn()`).
          // clsx est aussi une dépendance de recharts : laissé libre, il partait dans
          // « charts » et traînait les graphiques dans le premier chargement.
          if (/\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|@remix-run\/router|clsx|tailwind-merge)\//.test(chemin)) {
            return 'socle';
          }
          // Graphiques : Accueil, Rapports, Trésorerie, Valorisation, Analyse clients.
          if (/\/node_modules\/(recharts|d3-[^/]+|victory-vendor|internmap|decimal\.js-light|@reduxjs|redux|redux-thunk|reselect|immer|react-redux|es-toolkit|eventemitter3|tiny-invariant)\//.test(chemin)) {
            return 'charts';
          }
          // Export Excel : importé à la demande (hooks/useExportExcel).
          if (chemin.includes('/node_modules/xlsx/')) {
            return 'xlsx';
          }
          // Dates : sélecteurs de date et calendrier.
          if (/\/node_modules\/(date-fns|react-day-picker)\//.test(chemin)) {
            return 'dates';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 6001,
    proxy: {
      '/api': {
        target: 'http://localhost:6000',
        changeOrigin: true
      }
    }
  }
})
