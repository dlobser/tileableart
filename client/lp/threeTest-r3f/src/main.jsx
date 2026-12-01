import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import './ui/styles.css';

// No <StrictMode>: its double-mounted effects would start the multi-second lighting bake twice.
createRoot( document.getElementById( 'root' ) ).render( <App /> );
