import React from 'react'
import ReactDOM from 'react-dom/client'
import { ThemeProvider } from './lib/ThemeContext'
import App from './App'
import { retirerServiceWorker } from './utils/serviceWorker'
import { horsLigne, rechargerUneFois, saisieEnCours } from './utils/chargementPage'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </React.StrictMode>,
)

// Plus de service worker (lot 29-A) : on retire celui qu'un navigateur aurait
// gardé d'une version précédente, avec son cache.
void retirerServiceWorker()

// Lot 29-C : après un déploiement, les morceaux de l'ancienne version
// n'existent plus. On recharge une fois pour prendre la nouvelle — sauf hors
// ligne ou pendant une saisie en cours (panier de la vente comptoir) : l'écran
// d'erreur (ErrorBoundary) le dit alors et propose de recharger.
window.addEventListener('vite:preloadError', (event) => {
  if (horsLigne() || saisieEnCours()) return
  if (rechargerUneFois()) event.preventDefault()
})
