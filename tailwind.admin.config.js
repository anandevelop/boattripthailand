/** Admin UI design tokens (Clean SaaS look, public/admin-app/pro.css) — `npm run build:admin` → public/admin-app/tw.css */
module.exports = {
  content: ['./site/admin-shell.html', './public/admin-app/app.js', './src/app/(admin)/**/*.tsx', './src/components/admin/*.tsx'],
  theme: { extend: {
    colors: {
      // Clean SaaS (Dec 2026): neutral greys; maroon only for the primary action, the active item and brand marks
      ink: '#18181b', muted: '#63636b', line: '#e4e4e7',
      maroon: { DEFAULT: '#70000e', 50: '#f9f1f2', 100: '#f2e2e4', 600: '#5e000c', 800: '#4f000a', 900: '#3a0007' },
      sand: { DEFAULT: '#f4f4f5', 100: '#ececee', 200: '#d9d9de' },
    },
    fontFamily: { sans: ['Inter', '"IBM Plex Sans Thai"', 'system-ui', 'sans-serif'] },
  } },
};
