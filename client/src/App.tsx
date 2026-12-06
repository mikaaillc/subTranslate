import React from 'react'
import { AudioOnlyPage } from './pages/AudioOnlyPage'
import { CompanionPage } from './pages/CompanionPage'
import { OverlayPage } from './pages/OverlayPage'
import { StudioPage } from './pages/StudioPage'

export const App: React.FC = () => {
  const path = window.location.pathname
  if (path.startsWith('/audio')) {
    return <AudioOnlyPage />
  }
  if (path.startsWith('/companion')) {
    return <CompanionPage />
  }
  if (path.startsWith('/overlay')) {
    return <OverlayPage />
  }
  return <StudioPage />
}
