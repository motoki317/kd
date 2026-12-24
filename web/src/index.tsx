/* @refresh reload */
import { render } from '@solidjs/web'
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import './index.css'
import App from './App.tsx'
import ErrorPage from './components/ErrorPage.tsx'
import { initTheme } from './theme.ts'

// Before the first paint, to avoid a flash of the wrong theme.
initTheme()

const root = document.getElementById('root')

render(() => <ErrorPage><App /></ErrorPage>, root!)
