import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' so the build works from any subfolder (e.g. GitHub Pages under /client/lp/threeTest-r3f/dist/)
export default defineConfig( { base: './', plugins: [ react() ] } );
