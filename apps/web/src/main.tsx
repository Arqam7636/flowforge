import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { Providers } from './app/providers';
import { router } from './app/router';
import { initTheme } from './lib/theme';
import './styles/globals.css';

// Applied before the first render, from an external module rather than an inline <script>, so
// the CSP can forbid inline scripts.
initTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Providers>
      <RouterProvider router={router} />
    </Providers>
  </StrictMode>,
);
